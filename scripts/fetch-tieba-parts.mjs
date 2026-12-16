import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import sharp from 'sharp';
import { fetchBaiduBytes, isBaiduSource, variantsFor } from './lib/baidu-images.mjs';

const THREAD_ID = process.env.TIEBA_THREAD || '102535402';
const API_URL = `https://www.mangou.dev/api/tieba/${THREAD_ID}`;
const PAGE_URL = `https://www.mangou.dev/tieba/${THREAD_ID}`;
const PART_DIR = new URL(`../public/data/tieba/${THREAD_ID}/`, import.meta.url);
const MEDIA_DIR = new URL(`../public/images/tieba/${THREAD_ID}/`, import.meta.url);
const MEDIA_PREFIX = `/images/tieba/${THREAD_ID}/`;
const PROGRESS_URL = new URL(`./tieba-${THREAD_ID}-progress.json`, import.meta.url);
const FAIL_URL = new URL(`./tieba-${THREAD_ID}-image-failures.json`, import.meta.url);

// 每批最多抓多少楼；只看楼主模式下按楼主楼层计数。
const BATCH = Number(process.env.TIEBA_BATCH) || 1800;
let OP_ONLY = process.env.TIEBA_OP !== '0';
const DOWNLOAD = process.env.TIEBA_DOWNLOAD === '1';
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pageDelay = () => sleep(1500 + Math.floor(Math.random() * 1501));
const backoffDelay = (attempt) => sleep(Math.min(20000, 2000 * 2 ** (attempt - 1)));
const errorText = (error) => [error?.name, error?.message].filter(Boolean).join(' | ') || String(error);

async function readJson(url, fallback) {
  try {
    return JSON.parse(await readFile(url, 'utf8'));
  } catch {
    return fallback;
  }
}

async function retry(label, task, attempts = 3) {
  let last;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await task();
    } catch (error) {
      last = error;
      console.warn(`[重试 ${attempt}/${attempts}] ${label}: ${errorText(error)}`);
      if (attempt < attempts) await backoffDelay(attempt);
    }
  }
  throw last;
}

async function fetchPage(cursor) {
  const params = new URLSearchParams({ v: '2' });
  if (cursor !== null) params.set('cursor', String(cursor));
  if (OP_ONLY) params.set('op', '1');
  return retry(`游标 ${cursor ?? 0}`, async () => {
    const response = await fetch(`${API_URL}?${params}`, {
      headers: { 'user-agent': UA, referer: PAGE_URL, accept: 'application/json' },
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) {
      const error = new Error(`HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return response.json();
  });
}

function extractThreadMeta(html) {
  const marker = html.indexOf('\\"thread\\":{');
  if (marker === -1) return null;
  const start = html.indexOf('{', marker + 10);
  let depth = 0;
  let end = -1;
  for (let index = start; index < html.length; index += 1) {
    const char = html[index];
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (!depth) {
        end = index;
        break;
      }
    }
  }
  if (end === -1) return null;
  try {
    return JSON.parse(html.slice(start, end + 1).replace(/\\"/g, '"').replace(/\\\\/g, '\\'));
  } catch {
    return null;
  }
}

async function fetchThreadMeta() {
  return retry('帖子元数据', async () => {
    const response = await fetch(PAGE_URL, {
      headers: { 'user-agent': UA, referer: 'https://www.mangou.dev/tieba' },
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const meta = extractThreadMeta(await response.text());
    if (!meta) throw new Error('未能解析 thread 元数据');
    return meta;
  });
}

function normalizeImages(images) {
  return (images || []).map((image) => ({
    sourceUrl: image.sourceUrl ?? null,
    archiveUrl: image.archiveUrl ?? null,
    recovered: Boolean(image.recovered),
    local: null,
    url: image.url ?? null,
    thumbnail: image.thumbnail ?? null,
  }));
}

function normalizePost(raw) {
  return {
    id: String(raw.id),
    floor: raw.floor,
    author: raw.author,
    isAuthor: Boolean(raw.isOp),
    time: raw.publishedAt ?? '',
    content: raw.text ?? '',
    images: normalizeImages(raw.images),
    sourceUrl: raw.sourceUrl ?? `https://tieba.baidu.com/p/${THREAD_ID}`,
  };
}

const partFileName = (index) => `part-${String(index).padStart(3, '0')}.json`;

async function listParts() {
  try {
    const entries = await readdir(PART_DIR);
    return entries.filter((name) => /^part-\d{3}\.json$/.test(name)).sort();
  } catch {
    return [];
  }
}

async function downloadImages(posts) {
  await mkdir(MEDIA_DIR, { recursive: true });
  const hashIndex = new Map();
  for (const file of await readdir(MEDIA_DIR).catch(() => [])) {
    if (!/\.jpe?g$/i.test(file)) continue;
    const bytes = await readFile(new URL(file, MEDIA_DIR));
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (!hashIndex.has(hash)) hashIndex.set(hash, `${MEDIA_PREFIX}${file}`);
  }

  // 压缩 + 内容 hash 去重，命中已有文件时只回填路径。
  async function store(raw, post, index) {
    const output = await sharp(raw, { animated: false })
      .rotate()
      .resize({ width: 1280, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 82, mozjpeg: true })
      .toBuffer();
    const hash = createHash('sha256').update(output).digest('hex');
    const duplicate = hashIndex.get(hash);
    if (duplicate) return { path: duplicate, reused: true };
    const filename = `${post.floor}-${index + 1}-${hash.slice(0, 12)}.jpg`;
    const publicPath = `${MEDIA_PREFIX}${filename}`;
    await writeFile(new URL(filename, MEDIA_DIR), output);
    hashIndex.set(hash, publicPath);
    return { path: publicPath, reused: false };
  }

  const failures = [];
  let saved = 0;
  let reused = 0;
  let baiduSaved = 0;
  for (const post of posts) {
    for (let index = 0; index < post.images.length; index += 1) {
      const image = post.images[index];
      if (image.local) continue;
      const attempts = [];
      let stored = null;
      let fromBaidu = false;

      // 优先下载 mangou 已恢复的成品图。
      if (image.url) {
        try {
          const response = await fetch(image.url, {
            headers: { 'user-agent': UA, referer: 'https://www.mangou.dev/' },
            signal: AbortSignal.timeout(20000),
          });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          stored = await store(Buffer.from(await response.arrayBuffer()), post, index);
        } catch (error) {
          attempts.push(`mangou: ${errorText(error)}`);
        }
      }

      // mangou 未恢复时，对百度系原链兜底（早期相册原图多数仍在线）。
      if (!stored && isBaiduSource(image.sourceUrl)) {
        for (const url of variantsFor(image.sourceUrl)) {
          try {
            stored = await store(await fetchBaiduBytes(url), post, index);
            fromBaidu = true;
            break;
          } catch (error) {
            attempts.push(`${url}: ${errorText(error)}`);
          }
        }
      }

      if (stored) {
        image.local = stored.path;
        if (stored.reused) reused += 1;
        else {
          saved += 1;
          if (fromBaidu) baiduSaved += 1;
        }
      } else if (attempts.length) {
        failures.push({
          floor: post.floor,
          index: index + 1,
          url: image.url,
          sourceUrl: image.sourceUrl,
          reason: attempts.slice(0, 3).join(' / '),
          triedAt: new Date().toISOString(),
        });
      }
      await sleep(300 + Math.floor(Math.random() * 300));
    }
  }
  await writeFile(FAIL_URL, `${JSON.stringify(failures, null, 2)}\n`);
  console.log(
    `[图片] 新下载 ${saved} 张（其中百度原链 ${baiduSaved} 张）｜去重 ${reused} 张｜失败 ${failures.length} 张`
  );
}

function summarize(posts) {
  const floors = posts.map((post) => post.floor);
  const times = posts.map((post) => post.time).filter(Boolean).sort();
  return {
    count: posts.length,
    floorFrom: Math.min(...floors),
    floorTo: Math.max(...floors),
    timeFrom: times[0] ?? '',
    timeTo: times[times.length - 1] ?? '',
  };
}

async function main() {
  await mkdir(PART_DIR, { recursive: true });
  const thread = await fetchThreadMeta();
  const parts = await listParts();
  const meta = await readJson(new URL('meta.json', PART_DIR), null);
  const progress = await readJson(PROGRESS_URL, {});

  // 只补图片时用 TIEBA_DOWNLOAD_ONLY=1，避免重写已有批次文件。
  if (DOWNLOAD && parts.length && process.env.TIEBA_DOWNLOAD_ONLY === '1') {
    const target = parts[parts.length - 1];
    const part = await readJson(new URL(target, PART_DIR), null);
    await downloadImages(part.posts);
    await writeFile(new URL(target, PART_DIR), `${JSON.stringify(part, null, 2)}\n`);
    return;
  }

  // 补漏模式 TIEBA_RECONCILE=1：扫描全帖，只回收已有分片缺失的楼层。
  // - 不覆盖 part-001～012 与精编版；不重抓已入库楼层；不重复下载已本地化图片。
  // - 按楼层号去重：API 返回但本地不存在的楼层即为缺失，回收后写入新分片。
  // - 图片沿用既有逻辑：mangou 已恢复图优先，百度原链兜底，其余占位；压缩宽≤1280、hash 去重。
  if (process.env.TIEBA_RECONCILE === '1') {
    OP_ONLY = false; // 强制全量模式
    const seenIds = new Set();
    const existingFloors = new Set();
    for (const name of parts) {
      const part = await readJson(new URL(name, PART_DIR), null);
      for (const post of part?.posts ?? []) {
        seenIds.add(post.id);
        existingFloors.add(post.floor);
      }
    }
    const startCount = seenIds.size;
    const maxFloor = thread?.maxFloor ?? meta?.thread?.maxFloor ?? 0;
    console.log(
      `[补漏] 已有 ${startCount} 楼｜目标 ${thread.posts} 楼｜最大楼层 ${maxFloor}｜扫描缺失楼层中（仅回收不在库的楼层）`
    );

    const collected = [];
    let cursor = null;
    let pages = 0;
    let stoppedReason = null;
    while (pages < 3000) {
      pages += 1;
      let data;
      try {
        data = await fetchPage(cursor);
      } catch (error) {
        stoppedReason = `接口失败：${errorText(error)}`;
        break;
      }
      const batch = data.posts ?? [];
      if (!batch.length) {
        stoppedReason = '返回空页';
        break;
      }
      let newThisPage = 0;
      for (const raw of batch) {
        const post = normalizePost(raw);
        if (existingFloors.has(post.floor) || seenIds.has(post.id)) continue;
        existingFloors.add(post.floor);
        seenIds.add(post.id);
        collected.push(post);
        newThisPage += 1;
      }
      const lastFloor = batch[batch.length - 1]?.floor ?? 0;
      const next = data.nextCursor ?? null;
      console.log(
        `[补漏 第 ${pages} 页] 游标 ${cursor ?? '首页'}｜本页 ${batch.length}｜新增 ${newThisPage}｜累计 ${collected.length}｜当前楼层 ~${lastFloor}`
      );
      if (maxFloor && lastFloor >= maxFloor) {
        stoppedReason = `已扫描到最大楼层 ${maxFloor}`;
        cursor = null;
        break;
      }
      if (next === null || next === cursor) {
        stoppedReason = '已到末页';
        cursor = null;
        break;
      }
      cursor = next;
      await sleep(700 + Math.floor(Math.random() * 700));
    }

    if (!collected.length) {
      console.log(`[补漏结束] 未发现缺失楼层（${stoppedReason ?? '无数据'}）`);
      return;
    }

    collected.sort((a, b) => a.floor - b.floor);
    const fetchedAt = new Date().toISOString();
    const chunkSize = 2000;
    const newParts = [];
    for (let i = 0; i < collected.length; i += chunkSize) {
      const slice = collected.slice(i, i + chunkSize);
      const partIndex = parts.length + newParts.length + 1;
      const file = partFileName(partIndex);
      const summary = summarize(slice);
      newParts.push({ partIndex, file, summary, slice });
    }

    // 先写入新分片（图片尚未本地化）
    for (const np of newParts) {
      const part = {
        threadId: THREAD_ID,
        part: np.partIndex,
        mode: 'full',
        ...np.summary,
        fetchedAt,
        posts: np.slice,
      };
      await writeFile(new URL(np.file, PART_DIR), `${JSON.stringify(part, null, 2)}\n`);
      console.log(`[写入] ${np.file}｜${np.summary.count} 楼｜${np.summary.floorFrom}~${np.summary.floorTo} 楼`);
    }

    if (DOWNLOAD) {
      await downloadImages(collected);
      // 图片本地化后回填路径，再落盘一次新分片
      for (const np of newParts) {
        const part = {
          threadId: THREAD_ID,
          part: np.partIndex,
          mode: 'full',
          ...np.summary,
          fetchedAt,
          posts: np.slice,
        };
        await writeFile(new URL(np.file, PART_DIR), `${JSON.stringify(part, null, 2)}\n`);
      }
    }

    const nextMeta = {
      thread,
      mode: 'full',
      parts: [
        ...(meta?.parts ?? []),
        ...newParts.map((np) => ({ index: np.partIndex, file: np.file, ...np.summary, fetchedAt })),
      ],
      count: startCount + collected.length,
      updatedAt: new Date().toISOString(),
    };
    await writeFile(new URL('meta.json', PART_DIR), `${JSON.stringify(nextMeta, null, 2)}\n`);
    await writeFile(
      PROGRESS_URL,
      `${JSON.stringify({ mode: 'full', cursor: null, done: true, stoppedReason, reconcile: true, updatedAt: new Date().toISOString() }, null, 2)}\n`
    );
    console.log(
      `[补漏结束] ${stoppedReason ?? '完成'}｜补回 ${collected.length} 楼｜累计 ${nextMeta.count} 楼｜目标 ${thread.posts} 楼`
    );
    return;
  }

  // 载入所有已有批次，按 post id 去重，避免与 part-001 等重叠楼层重复入库。
  const seenIds = new Set();
  for (const name of parts) {
    const part = await readJson(new URL(name, PART_DIR), null);
    for (const post of part?.posts ?? []) seenIds.add(post.id);
  }
  const startCount = seenIds.size;
  const sameMode = progress.mode === (OP_ONLY ? 'op' : 'full');
  let cursor = sameMode ? progress.cursor ?? null : null;
  if (sameMode && progress.done) {
    console.log('[完成] 上次已抓完，无需继续');
    return;
  }

  console.log(
    `[开始] ${thread.title}｜总楼层 ${thread.posts}｜楼主 ${thread.opPosts}｜模式 ${OP_ONLY ? '只看楼主' : '全量'}｜已有 ${startCount} 楼`
  );

  const collected = [];
  let stoppedReason = null;
  let pages = 0;

  while (collected.length < BATCH && pages < 200) {
    pages += 1;
    let data;
    try {
      data = await fetchPage(cursor);
    } catch (error) {
      stoppedReason = `接口失败：${errorText(error)}`;
      break;
    }
    const batch = data.posts ?? [];
    if (!batch.length) {
      stoppedReason = '返回空页';
      break;
    }
    for (const raw of batch) {
      const post = normalizePost(raw);
      if (seenIds.has(post.id)) continue;
      seenIds.add(post.id);
      collected.push(post);
      if (collected.length >= BATCH) break;
    }
    const next = data.nextCursor ?? null;
    console.log(`[第 ${pages} 页] 游标 ${cursor ?? '首页'}｜本页 ${batch.length}｜累计 ${collected.length}`);
    if (next === null || next === cursor) {
      stoppedReason = '已到末页';
      cursor = null;
      break;
    }
    cursor = next;
    await pageDelay();
  }

  if (!collected.length) {
    console.log(`[结束] 未抓到新楼层（${stoppedReason ?? '无数据'}）`);
    return;
  }

  const partIndex = parts.length + 1;
  const file = partFileName(partIndex);
  const summary = summarize(collected);
  const part = {
    threadId: THREAD_ID,
    part: partIndex,
    mode: OP_ONLY ? 'op' : 'full',
    ...summary,
    fetchedAt: new Date().toISOString(),
    posts: collected,
  };
  await writeFile(new URL(file, PART_DIR), `${JSON.stringify(part, null, 2)}\n`);
  console.log(`[写入] ${file}｜${summary.count} 楼｜${summary.floorFrom}~${summary.floorTo} 楼`);

  const nextMeta = {
    thread,
    mode: OP_ONLY ? 'op' : 'full',
    parts: [
      ...(meta?.parts ?? []),
      { index: partIndex, file, ...summary, fetchedAt: part.fetchedAt },
    ],
    count: startCount + summary.count,
    updatedAt: new Date().toISOString(),
  };
  await writeFile(new URL('meta.json', PART_DIR), `${JSON.stringify(nextMeta, null, 2)}\n`);
  await writeFile(
    PROGRESS_URL,
    `${JSON.stringify({ mode: OP_ONLY ? 'op' : 'full', cursor, done: cursor === null, stoppedReason, updatedAt: new Date().toISOString() }, null, 2)}\n`
  );

  if (DOWNLOAD) {
    await downloadImages(collected);
    // 图片本地化后再落盘一次，确保 local 路径进入 part 文件。
    await writeFile(new URL(file, PART_DIR), `${JSON.stringify(part, null, 2)}\n`);
  }
  console.log(`[结束] ${stoppedReason ?? '达到本批上限'}｜本批 ${summary.count} 楼｜累计 ${nextMeta.count} 楼`);
}

main().catch((error) => {
  console.error(`[失败] ${errorText(error)}`);
  process.exitCode = 1;
});
