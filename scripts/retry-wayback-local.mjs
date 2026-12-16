import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadSources, saveSources } from './lib/tieba-data.mjs';
import { indexExisting, storeBuffer, fetchImageBytes } from './lib/image-store.mjs';
import { PLACEHOLDER_LIST_PATH, refreshPlaceholderList } from './scan-image-placeholders.mjs';

/**
 * 本地 Wayback 补抓脚本（覆盖 102535402 汇总帖 + 126143363 精编版）。
 *
 * 与 scripts/retry-tieba-wayback.mjs 的区别：
 *   - 覆盖两个线程，从 scripts/all-image-placeholders.json 读占位清单；
 *   - 用 CDX API 查快照（而不是 availability 接口），拿最早的 200 快照；
 *   - 支持断点续跑（progress）、限流退避、失败记录（failures）；
 *   - 命中后走公共的 image-store：过滤 HTML / <6KB 占位、压缩宽≤1280 质量80、hash 去重、回填 local。
 *
 * 用法：
 *   npm run rescue:wayback
 *   WAYBACK_LIMIT=50 npm run rescue:wayback
 *   WAYBACK_LIMIT=50 WAYBACK_OFFSET=50 npm run rescue:wayback   # 跳过前 50 条，测下一批
 *   WAYBACK_RETRY_FAILED=1 npm run rescue:wayback   # 重跑此前失败/无快照的 URL（已恢复的仍跳过）
 *
 * 注意：archive.org 在部分云端环境被出口代理拦截；若本机直连 archive.org 正常即可在本机执行。
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const CWD = process.cwd();
const PROGRESS_PATH = join(HERE, 'tieba-wayback-local-progress.json');
const FAILURES_PATH = join(HERE, 'tieba-wayback-local-failures.json');

const LIMIT = Number(process.env.WAYBACK_LIMIT) || 0;
// 跳过前 N 条待处理候选，便于分批测试不同切片（每轮都从同一条开始会一直撞同样的无快照项）。
const OFFSET = Number(process.env.WAYBACK_OFFSET) || 0;
const RETRY_FAILED = process.env.WAYBACK_RETRY_FAILED === '1';
const CDX_LIMIT = Number(process.env.WAYBACK_CDX_LIMIT) || 10;

const MEDIA = {
  '102535402': { dir: join(CWD, 'public/images/tieba/102535402'), prefix: '/images/tieba/102535402/' },
  '126143363': { dir: join(CWD, 'public/images/tieba/126143363'), prefix: '/images/tieba/126143363/' },
};

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 尊重 Wayback 限流：请求之间 2~3 秒随机间隔，遇 429 冷却 10 秒。
const requestDelay = () => sleep(2000 + Math.floor(Math.random() * 1000));
const errorText = (e) => [e?.name, e?.message].filter(Boolean).join(' | ') || String(e);
const isNetError = (e) =>
  /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH|getaddrinfo|TimeoutError|timed out|UND_ERR|ECONNRESET|ECONNABORTED|SSL/i.test(
    `${e?.cause?.code || e?.code || ''} ${e?.name || ''} ${e?.message || ''}`
  );

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return fallback;
  }
}
async function writeJson(path, data) {
  await writeFile(path, `${JSON.stringify(data, null, 2)}\n`);
}

/**
 * 查 CDX：返回最早一条可用快照 { timestamp, original }，无则 null。
 * 不写死 filter=statuscode:200：Wayback 的重复抓取记录 statuscode 为 "-"，
 * 这类快照同样能用 id_ 取回原始字节，过滤掉会漏掉大量命中。
 */
async function findSnapshotCdx(sourceUrl) {
  const api =
    `https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(sourceUrl)}` +
    `&output=json&fl=timestamp,original,statuscode&limit=${CDX_LIMIT}`;
  let resp;
  try {
    resp = await fetch(api, {
      headers: { 'user-agent': UA, accept: 'application/json' },
      signal: AbortSignal.timeout(25000),
    });
  } catch (e) {
    const err = new Error(`CDX 网络错误：${errorText(e)}`);
    err.net = isNetError(e);
    throw err;
  }
  if (resp.status === 429) {
    const err = new Error('CDX 限流 429');
    err.status = 429;
    throw err;
  }
  if (!resp.ok) throw new Error(`CDX HTTP ${resp.status}`);
  const text = await resp.text();
  let rows;
  try {
    rows = JSON.parse(text);
  } catch {
    throw new Error('CDX 返回非 JSON');
  }
  if (!Array.isArray(rows) || rows.length < 2) return null; // 首行是表头，无数据行即无快照

  // 跳过表头，取第一条正常抓取（200）或重复抓取（-）的记录。
  for (const row of rows.slice(1)) {
    const [timestamp, original, status] = row;
    if (!timestamp || !original) continue;
    if (status !== '200' && status !== '-') continue;
    return { timestamp, original };
  }
  return null;
}

/**
 * 下载快照图片：遇 429 按 Retry-After 或阶梯退避（10s/30s/60s）重试；
 * id_ 模式被限流时改用 im_ 图片模式兜底。GitHub Actions 共享出口 IP 容易出现 429。
 */
async function fetchImageWithRetry(rawUrl) {
  const delays = [10000, 30000, 60000];
  const candidateUrls = [rawUrl, rawUrl.replace('/id_/', '/im_/')];
  let lastError = null;

  for (const url of candidateUrls) {
    for (let attempt = 0; attempt <= delays.length; attempt += 1) {
      try {
        return await fetchImageBytes(url, { timeout: 45000 });
      } catch (e) {
        lastError = e;
        if (e?.status !== 429) break; // 非限流错误，换下一种模式
        if (attempt === delays.length) break;
        const wait = e.retryAfterMs ?? delays[attempt];
        console.warn(`  [限流] 429，等待 ${Math.round(wait / 1000)}s 后重试（第 ${attempt + 1}/${delays.length} 次）`);
        await sleep(wait);
      }
    }
  }
  throw lastError;
}

async function main() {
  const { sources, records } = await loadSources();

  // 用 threadId:postId:imageIndex 把占位清单条目定位回内存中的可变 image 引用。
  const recordMap = new Map();
  for (const r of records) {
    recordMap.set(`${r.threadId}:${r.postId}:${r.imageIndex}`, r);
  }

  // 读占位清单（带 dead 标记），与内存源交叉校验，避免重复处理已被其它脚本回填的图片。
  const list = await readJson(PLACEHOLDER_LIST_PATH, null);
  if (!list || !Array.isArray(list.items)) {
    throw new Error(`占位清单缺失或损坏：${PLACEHOLDER_LIST_PATH}，请先运行 npm run scan:placeholders`);
  }

  // 每个线程独立 hash 索引（图片分目录存放）。
  const hashIndexes = {};
  for (const [tid, m] of Object.entries(MEDIA)) {
    hashIndexes[tid] = await indexExisting(m.dir, m.prefix);
  }

  // 断点续跑：progress 记录已处理过的 sourceUrl 与结果。
  const progress = await readJson(PROGRESS_PATH, { version: 1, processed: {} });
  if (!progress.processed) progress.processed = {};
  const failures = await readJson(FAILURES_PATH, []);
  const failureByUrl = new Map(failures.map((f) => [f.sourceUrl, f]));

  // 本轮已恢复的 sourceUrl → localPath，跨条目复用（同一图出现在多楼）。
  const recoveredThisRun = new Map();

  const candidates = [];
  for (const item of list.items) {
    if (!item.sourceUrl || item.dead) continue;
    const record = recordMap.get(`${item.threadId}:${item.postId}:${item.imageIndex}`);
    if (!record) continue;
    if (record.image.local) continue; // 已被变体试探或上轮回填
    const prev = progress.processed[item.sourceUrl];
    if (prev) {
      if (prev.status === 'recovered' && prev.local) {
        // 之前已恢复：直接复用路径回填本条（可能是多楼重复图）。
        recoveredThisRun.set(item.sourceUrl, prev.local);
      }
      if (!RETRY_FAILED) continue; // 默认跳过已处理
      if (prev.status === 'recovered') continue; // 重跑模式也跳过已恢复
    }
    candidates.push({ item, record });
  }

  const pending = OFFSET > 0 ? candidates.slice(OFFSET) : candidates;

  console.log(
    `[开始] Wayback 补抓候选 ${candidates.length} 条｜跳过前 ${OFFSET} 条｜本轮上限 ${LIMIT || '不限'}｜` +
      `重跑失败=${RETRY_FAILED}｜已恢复可复用 ${recoveredThisRun.size} URL`
  );
  console.log(`  进度文件：${PROGRESS_PATH}｜失败清单：${FAILURES_PATH}`);

  const stats = { success: 0, reused: 0, noSnapshot: 0, failed: 0, netError: 0, bytes: 0 };
  let processed = 0;
  let sinceSave = 0;

  const persist = async (final = false) => {
    const written = await saveSources(sources);
    await writeJson(PROGRESS_PATH, progress);
    await writeJson(FAILURES_PATH, [...failures]);
    if (final) await refreshPlaceholderList();
    return written;
  };

  for (const { item, record } of pending) {
    if (LIMIT && processed >= LIMIT) break;
    processed += 1;
    const m = MEDIA[record.threadId];
    const label = `${record.threadId} 第 ${record.floor} 楼图 ${record.imageIndex}`;
    const url = item.sourceUrl;
    // 本轮失败记录（闭包捕获本条 record/label/url）。
    const recordFailure = (reason) => {
      stats.failed += 1;
      progress.processed[url] = { status: 'failed', reason, at: new Date().toISOString() };
      const fail = {
        threadId: record.threadId,
        postId: record.postId,
        floor: record.floor,
        imageIndex: record.imageIndex,
        sourceUrl: url,
        reason,
        triedAt: new Date().toISOString(),
      };
      const existingIdx = failures.findIndex((f) => f.sourceUrl === url);
      if (existingIdx >= 0) failures[existingIdx] = fail;
      else failures.push(fail);
      console.warn(`[失败] ${label}｜${reason}`);
    };

    // 1) 本轮/历史已恢复过同 URL → 直接复用，不再请求 Wayback。
    const reusedLocal = recoveredThisRun.get(url) || progress.processed[url]?.local;
    if (reusedLocal) {
      record.image.local = reusedLocal;
      record.markDirty();
      stats.reused += 1;
      progress.processed[url] = { status: 'recovered', local: reusedLocal, at: new Date().toISOString() };
      console.log(`[复用] ${label} → ${reusedLocal}`);
      sinceSave += 1;
      if (sinceSave >= 20) {
        await persist();
        sinceSave = 0;
      }
      continue;
    }

    // 2) 查 CDX 快照。
    let snapshot = null;
    try {
      snapshot = await findSnapshotCdx(url);
    } catch (e) {
      if (e?.status === 429) {
        console.warn(`[限流] CDX 429，冷却 10s：${label}`);
        await sleep(10000);
        try {
          snapshot = await findSnapshotCdx(url);
        } catch (e2) {
          recordFailure(`CDX 重试仍失败：${errorText(e2)}`);
        }
      } else {
        if (e?.net) stats.netError += 1;
        recordFailure(`CDX 查询失败：${errorText(e)}`);
      }
      await requestDelay();
      if (sinceSave >= 20) {
        await persist();
        sinceSave = 0;
      }
      continue;
    }
    await requestDelay();

    if (!snapshot) {
      stats.noSnapshot += 1;
      progress.processed[url] = { status: 'no_snapshot', at: new Date().toISOString() };
      console.log(`[无快照] ${label}`);
      sinceSave += 1;
      if (sinceSave >= 20) {
        await persist();
        sinceSave = 0;
      }
      continue;
    }

    // 3) 下载原始字节（id_ 后缀返回原始内容，非 Wayback 框架页），校验并压缩落盘。
    const rawUrl = `https://web.archive.org/web/${snapshot.timestamp}id_/${snapshot.original}`;
    try {
      const raw = await fetchImageWithRetry(rawUrl);
      const saved = await storeBuffer(raw, {
        floor: record.floor,
        index: record.imageIndex,
        mediaDir: m.dir,
        prefix: m.prefix,
        hashIndex: hashIndexes[record.threadId],
        quality: 80,
      });
      record.image.local = saved.path;
      record.markDirty();
      recoveredThisRun.set(url, saved.path);
      progress.processed[url] = { status: 'recovered', local: saved.path, at: new Date().toISOString() };
      failureByUrl.delete(url);
      if (saved.reused) {
        stats.reused += 1;
      } else {
        stats.success += 1;
        stats.bytes += saved.bytes;
      }
      console.log(`[恢复] ${label} → ${saved.path}${saved.reused ? '（去重复用）' : ''}`);
    } catch (e) {
      stats.failed += 1;
      const reason = `下载失败：${errorText(e)}`;
      progress.processed[url] = { status: 'failed', reason, at: new Date().toISOString() };
      const fail = {
        threadId: record.threadId,
        postId: record.postId,
        floor: record.floor,
        imageIndex: record.imageIndex,
        sourceUrl: url,
        snapshot: rawUrl,
        reason,
        triedAt: new Date().toISOString(),
      };
      const existingIdx = failures.findIndex((f) => f.sourceUrl === url);
      if (existingIdx >= 0) failures[existingIdx] = fail;
      else failures.push(fail);
      console.warn(`[失败] ${label}｜${reason}`);
    }

    sinceSave += 1;
    if (sinceSave >= 20) {
      await persist();
      sinceSave = 0;
    }
    await requestDelay();
  }

  const written = await persist(true);

  console.log('\n[完成] Wayback 本地补抓');
  console.log(
    `  新恢复 ${stats.success} 张｜去重复用 ${stats.reused} 张｜无快照 ${stats.noSnapshot} 条｜失败 ${stats.failed} 条（其中网络级 ${stats.netError}）`
  );
  console.log(`  新增体积 ${(stats.bytes / 1048576).toFixed(2)} MB｜写回源文件 ${written.length} 个`);
  console.log(`  剩余未处理 ${Math.max(0, pending.length - processed)} 条`);
  if (stats.netError > 0) {
    console.log('  提示：出现网络级错误通常是当前环境无法直连 archive.org（出口代理拦截），请在能直连 archive.org 的本机运行。');
  }
}

main().catch((e) => {
  console.error(`[失败] ${errorText(e)}`);
  process.exitCode = 1;
});
