import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { PLACEHOLDER_LIST_PATH } from './scan-image-placeholders.mjs';

/**
 * Wayback CDX 只读盘点：只查「有没有快照、最早/最近快照时间、可用 replay URL」，
 * 不下载图片、不修改 src/data 与 public/data（local 字段一律不碰）。
 *
 * 用法：
 *   npm run audit:wayback
 *   AUDIT_LIMIT=200 npm run audit:wayback            # 先查 200 条
 *   AUDIT_LIMIT=200 AUDIT_OFFSET=200 npm run audit:wayback
 *   AUDIT_DELAY_MS=1200 npm run audit:wayback        # 调整请求间隔（默认 1000ms）
 *
 * 断点续跑：进度写入 scripts/tieba-wayback-cdx-progress.json（已 gitignore），
 * 重跑会跳过已盘点过的 URL。
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const PROGRESS_PATH = join(HERE, 'tieba-wayback-cdx-progress.json');
const AUDIT_PATH = join(HERE, 'wayback-cdx-audit.json');
const SUMMARY_PATH = join(HERE, 'wayback-cdx-audit-summary.json');

const LIMIT = Number(process.env.AUDIT_LIMIT) || 0;
const OFFSET = Number(process.env.AUDIT_OFFSET) || 0;
const DELAY_MS = Number(process.env.AUDIT_DELAY_MS) || 1000;

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errorText = (e) => [e?.name, e?.message].filter(Boolean).join(' | ') || String(e);

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return fallback;
  }
}

/** 查询 CDX；429 冷却 10~30 秒重试，其余错误短退避重试。 */
async function fetchCdxRows(sourceUrl, { limit = 10, last = false } = {}) {
  const api =
    `https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(sourceUrl)}` +
    `&output=json&fl=timestamp,original,statuscode&limit=${last ? -1 : limit}`;

  for (let attempt = 1; ; attempt += 1) {
    try {
      const resp = await fetch(api, {
        headers: { 'user-agent': UA, accept: 'application/json' },
        signal: AbortSignal.timeout(30000),
      });
      if (resp.status === 429) {
        const e = new Error('CDX 429 Too Many Requests');
        e.status = 429;
        throw e;
      }
      if (!resp.ok) {
        const e = new Error(`CDX HTTP ${resp.status}`);
        e.status = resp.status;
        throw e;
      }
      const text = await resp.text();
      return JSON.parse(text);
    } catch (e) {
      if (attempt > 5) throw e;
      const wait = e?.status === 429 ? 10000 + Math.floor(Math.random() * 20000) : 2000 * attempt;
      console.warn(`  [重试] ${errorText(e)}｜等待 ${Math.round(wait / 1000)}s（${attempt}/5）`);
      await sleep(wait);
    }
  }
}

/** 盘点单条：命中返回最早可用快照 + 最近时间戳与 replay URL。 */
async function auditOne(item) {
  const rows = await fetchCdxRows(item.sourceUrl, { limit: 10 });
  if (!Array.isArray(rows) || rows.length < 2) return { status: 'miss' };

  const data = rows.slice(1);
  const usable = data.find((row) => row[2] === '200' || row[2] === '-');
  if (!usable) {
    const codes = [...new Set(data.map((row) => row[2]))].join(',');
    return { status: 'miss', note: `仅有非 2xx 记录（${codes}）` };
  }

  const [earliest, original] = usable;
  let latest = earliest;
  try {
    const lastRows = await fetchCdxRows(item.sourceUrl, { last: true });
    if (Array.isArray(lastRows) && lastRows.length >= 2 && lastRows[1][0]) latest = lastRows[1][0];
  } catch (e) {
    // 最近时间拿不到不影响 hit 判定，退回最早时间
    console.warn(`  [提示] 最近快照时间获取失败：${errorText(e)}`);
  }

  return {
    status: 'hit',
    earliest,
    latest,
    original,
    replayUrl: `https://web.archive.org/web/${earliest}id_/${original}`,
  };
}

function formatTs(ts) {
  if (!ts || ts.length < 8) return ts;
  return `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}`;
}

function topEntries(map, n = 10) {
  return Object.fromEntries(Object.entries(map).sort((a, b) => b[1] - a[1]).slice(0, n));
}

async function main() {
  const list = await readJson(PLACEHOLDER_LIST_PATH, null);
  if (!list || !Array.isArray(list.items)) {
    throw new Error(`占位清单缺失：${PLACEHOLDER_LIST_PATH}，请先运行 npm run scan:placeholders`);
  }

  const candidates = list.items.filter((item) => item.sourceUrl && !item.dead);
  const pending = OFFSET > 0 ? candidates.slice(OFFSET) : candidates;

  const progress = await readJson(PROGRESS_PATH, { version: 1, processed: {} });
  if (!progress.processed) progress.processed = {};

  const todo = pending.filter((item) => !progress.processed[item.sourceUrl]);
  const resumed = pending.length - todo.length;

  console.log(
    `[开始] CDX 只读盘点｜非 dead 占位 ${candidates.length} 条｜跳过前 ${OFFSET} 条｜` +
      `已盘点可跳过 ${resumed} 条｜本轮上限 ${LIMIT || '不限'}｜间隔约 ${DELAY_MS}ms`
  );

  const stats = { hit: 0, miss: 0, error: 0 };
  let processed = 0;

  for (const item of todo) {
    if (LIMIT && processed >= LIMIT) break;
    processed += 1;

    try {
      const result = await auditOne(item);
      progress.processed[item.sourceUrl] = { ...result, at: new Date().toISOString() };
      stats[result.status] += 1;
      if (result.status === 'hit') {
        console.log(`[hit ] ${item.domain} 第 ${item.floor} 楼｜${formatTs(result.earliest)} ~ ${formatTs(result.latest)}`);
      }
    } catch (e) {
      stats.error += 1;
      progress.processed[item.sourceUrl] = {
        status: 'error',
        error: errorText(e),
        at: new Date().toISOString(),
      };
      console.warn(`[err ] ${item.domain} 第 ${item.floor} 楼｜${errorText(e)}`);
    }

    if (processed % 20 === 0) {
      await writeFile(PROGRESS_PATH, `${JSON.stringify(progress, null, 2)}\n`);
      console.log(
        `[进度] 已查 ${processed}/${todo.length}｜hit ${stats.hit}｜miss ${stats.miss}｜error ${stats.error}`
      );
    }
    await sleep(DELAY_MS + Math.floor(Math.random() * 200));
  }

  await writeFile(PROGRESS_PATH, `${JSON.stringify(progress, null, 2)}\n`);

  // 汇总全部非 dead 条目（含本轮未查到的 pending）
  const items = candidates.map((item) => {
    const p = progress.processed[item.sourceUrl] || {};
    return {
      threadId: item.threadId,
      postId: item.postId,
      floor: item.floor,
      imageIndex: item.imageIndex,
      sourceUrl: item.sourceUrl,
      domain: item.domain,
      hasSnapshot: p.status === 'hit',
      earliest: p.earliest ?? null,
      latest: p.latest ?? null,
      replayUrl: p.replayUrl ?? null,
      status: p.status ?? 'pending',
      note: p.note ?? null,
    };
  });

  const hitItems = items.filter((item) => item.status === 'hit');
  const counts = {
    total: items.length,
    hit: hitItems.length,
    miss: items.filter((item) => item.status === 'miss').length,
    error: items.filter((item) => item.status === 'error').length,
    pending: items.filter((item) => item.status === 'pending').length,
  };

  const hitByDomain = {};
  const totalByDomain = {};
  for (const item of items) {
    totalByDomain[item.domain] = (totalByDomain[item.domain] || 0) + 1;
    if (item.status === 'hit') hitByDomain[item.domain] = (hitByDomain[item.domain] || 0) + 1;
  }

  // 抽样：优先不同域名，尽量覆盖更多来源
  const samples = [];
  const seenDomain = new Set();
  for (const item of hitItems) {
    if (seenDomain.has(item.domain)) continue;
    seenDomain.add(item.domain);
    samples.push({
      floor: item.floor,
      domain: item.domain,
      sourceUrl: item.sourceUrl,
      earliest: item.earliest,
      latest: item.latest,
      replayUrl: item.replayUrl,
    });
    if (samples.length >= 10) break;
  }
  for (const item of hitItems) {
    if (samples.length >= 10) break;
    if (samples.some((s) => s.sourceUrl === item.sourceUrl)) continue;
    samples.push({
      floor: item.floor,
      domain: item.domain,
      sourceUrl: item.sourceUrl,
      earliest: item.earliest,
      latest: item.latest,
      replayUrl: item.replayUrl,
    });
  }

  const summary = {
    generatedAt: new Date().toISOString(),
    ...counts,
    hitRate: counts.total ? Number(((counts.hit / counts.total) * 100).toFixed(1)) : 0,
    byDomainHitTop10: topEntries(hitByDomain, 10),
    byDomainTotalTop10: topEntries(totalByDomain, 10),
    samples,
  };

  await writeFile(AUDIT_PATH, `${JSON.stringify({ generatedAt: summary.generatedAt, summary, items }, null, 2)}\n`);
  await writeFile(SUMMARY_PATH, `${JSON.stringify(summary, null, 2)}\n`);

  console.log('\n[完成] CDX 只读盘点');
  console.log(
    `  总计 ${counts.total} 条｜有快照 ${counts.hit}｜无快照 ${counts.miss}｜error ${counts.error}｜未查 ${counts.pending}｜命中率 ${summary.hitRate}%`
  );
  console.log(`  按域名命中 Top10：${JSON.stringify(summary.byDomainHitTop10)}`);
  console.log('  抽样 10 条有快照 URL：');
  for (const s of samples) {
    console.log(`    第 ${s.floor} 楼 [${s.domain}] ${s.earliest} → ${s.sourceUrl}`);
  }
  console.log(`  完整结果：scripts/wayback-cdx-audit.json（不入库）｜汇总：scripts/wayback-cdx-audit-summary.json`);
}

main().catch((e) => {
  console.error(`[失败] ${errorText(e)}`);
  process.exitCode = 1;
});
