import { readFile, rename, writeFile } from 'node:fs/promises';

const THREAD_ID = process.env.TIEBA_THREAD || '126143363';
const PAGE_URL = `https://www.mangou.dev/tieba/${THREAD_ID}`;
const API_URL = `https://www.mangou.dev/api/tieba/${THREAD_ID}`;
const DATA_URL = new URL('../src/data/tieba_archive.json', import.meta.url);
const TEMP_DATA_URL = new URL('../src/data/tieba_archive.json.tmp', import.meta.url);
const PROGRESS_URL = new URL('./tieba-progress.json', import.meta.url);
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// TIEBA_LIMIT 只取前 N 楼（样本模式）；TIEBA_OP=1 只抓楼主楼层。
const LIMIT = Number(process.env.TIEBA_LIMIT) || 0;
const OP_ONLY = process.env.TIEBA_OP === '1';
const MAX_PAGES = Number(process.env.TIEBA_MAX_PAGES) || 200;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// 请求间隔 1.5~3 秒，失败时指数退避。
const pageDelay = () => sleep(1500 + Math.floor(Math.random() * 1501));
const backoffDelay = (attempt) =>
  sleep(Math.min(20000, 2000 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 500));

const errorText = (error) => {
  const parts = [error?.name, error?.message].filter(Boolean);
  if (error?.status) parts.push(`HTTP ${error.status}`);
  return parts.join(' | ') || String(error);
};

async function retry(label, task, attempts = 3) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await task();
    } catch (error) {
      lastError = error;
      console.warn(`[重试 ${attempt}/${attempts}] ${label}: ${errorText(error)}`);
      if (attempt < attempts) await backoffDelay(attempt);
    }
  }
  throw lastError;
}

async function readJson(url, fallback) {
  try {
    return JSON.parse(await readFile(url, 'utf8'));
  } catch {
    return fallback;
  }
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
      if (depth === 0) {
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
  try {
    const response = await fetch(PAGE_URL, {
      headers: { 'user-agent': UA, referer: 'https://www.mangou.dev/tieba' },
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const meta = extractThreadMeta(await response.text());
    if (meta) console.log(`[帖子信息] ${meta.title}｜${meta.posts} 楼｜楼主 ${meta.author}`);
    return meta;
  } catch (error) {
    console.warn(`[帖子信息] 获取失败：${errorText(error)}`);
    return null;
  }
}

async function fetchPage(cursor) {
  const params = new URLSearchParams({ v: '2' });
  if (cursor !== null) params.set('cursor', String(cursor));
  if (OP_ONLY) params.set('op', '1');
  return retry(`第 ${cursor ?? 0} 游标`, async () => {
    const response = await fetch(`${API_URL}?${params}`, {
      headers: {
        'user-agent': UA,
        referer: PAGE_URL,
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) {
      const error = new Error(`接口返回 ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return response.json();
  });
}

function normalizeImages(images, localBySource) {
  return (images || []).map((image) => {
    const sourceUrl = image.sourceUrl ?? null;
    return {
      // url/thumbnail 是 mangou.dev 已恢复的成品图，优先用于本地化下载。
      sourceUrl,
      archiveUrl: image.archiveUrl ?? null,
      recovered: Boolean(image.recovered),
      // 已下载到本地的路径必须保留，避免重抓时被清空。
      local: (sourceUrl && localBySource?.get(sourceUrl)) || null,
      url: image.url ?? null,
      thumbnail: image.thumbnail ?? null,
      sha256: image.sha256 ?? null,
      width: image.width ?? null,
      height: image.height ?? null,
    };
  });
}

function normalizePost(post, localBySource) {
  return {
    id: String(post.id),
    floor: post.floor,
    author: post.author,
    isAuthor: Boolean(post.isOp ?? post.isAuthor),
    time: post.publishedAt ?? post.time ?? '',
    content: post.text ?? post.content ?? '',
    images: normalizeImages(post.images, localBySource),
    sourceUrl: post.sourceUrl ?? `https://tieba.baidu.com/p/${THREAD_ID}`,
  };
}

function fingerprint(post) {
  return `${post.id}|${post.floor}`;
}

async function writeArchive(payload) {
  await writeFile(TEMP_DATA_URL, `${JSON.stringify(payload, null, 2)}\n`);
  await rename(TEMP_DATA_URL, DATA_URL);
}

async function main() {
  const existing = await readJson(DATA_URL, null);
  const progress = await readJson(PROGRESS_URL, {});
  const posts = new Map();
  for (const post of existing?.posts ?? []) posts.set(fingerprint(post), post);
  const startCount = posts.size;

  // 已本地化的图片按 sourceUrl 记住，重抓时继续沿用。
  const localBySource = new Map();
  for (const post of existing?.posts ?? []) {
    for (const image of post.images ?? []) {
      if (image.local && image.sourceUrl) localBySource.set(image.sourceUrl, image.local);
    }
  }

  const threadMeta = existing?.thread ?? (await fetchThreadMeta());
  const thread = threadMeta ?? { id: THREAD_ID };

  // 断点续抓：只有同一种抓取模式才沿用游标，避免全量/只看楼主混用。
  const sameMode = existing?.mode === (OP_ONLY ? 'op' : 'full');
  let cursor = sameMode && !LIMIT ? (progress?.[THREAD_ID]?.nextCursor ?? existing?.nextCursor ?? null) : null;
  if (sameMode && !LIMIT && progress?.[THREAD_ID]?.nextCursor === null) {
    console.log('[断点续抓] 上次已抓完，重新从第一页核对增量');
    cursor = null;
  }
  console.log(
    `[开始] 模式 ${OP_ONLY ? '只看楼主' : '全量'}｜已有 ${startCount} 楼｜起始游标 ${cursor ?? '首页'}`
  );

  let total = existing?.total ?? 0;
  let page = 0;
  let stoppedReason = null;
  let added = 0;

  while (page < MAX_PAGES) {
    page += 1;
    let data;
    try {
      data = await fetchPage(cursor);
    } catch (error) {
      stoppedReason = `接口失败：${errorText(error)}`;
      console.warn(`[停止] ${stoppedReason}`);
      break;
    }

    total = data.total ?? total;
    const batch = data.posts ?? [];
    if (!batch.length) {
      stoppedReason = '返回空页';
      break;
    }

    let fresh = 0;
    for (const raw of batch) {
      const post = normalizePost(raw, localBySource);
      const key = fingerprint(post);
      const known = posts.get(key);
      if (known) {
        // 已有楼层只刷新图片元数据（补充 mangou 恢复地址），正文与本地路径保持不动。
        known.images = post.images;
        continue;
      }
      posts.set(key, post);
      fresh += 1;
      if (LIMIT && posts.size >= LIMIT) break;
    }
    added += fresh;
    console.log(`[第 ${page} 页] 游标 ${cursor ?? '首页'}｜返回 ${batch.length} 楼｜新增 ${fresh} 楼｜累计 ${posts.size}`);

    if (LIMIT && posts.size >= LIMIT) {
      stoppedReason = `达到样本上限 ${LIMIT} 楼`;
      break;
    }

    const nextCursor = data.nextCursor ?? null;
    if (nextCursor === null || nextCursor === cursor) {
      stoppedReason = `已到末页（游标 ${nextCursor ?? 'null'}）`;
      cursor = nextCursor;
      break;
    }
    cursor = nextCursor;

    // 每页落盘一次，进程中断也不丢进度。
    await writeArchive({
      thread,
      mode: OP_ONLY ? 'op' : 'full',
      total,
      count: posts.size,
      complete: false,
      nextCursor: cursor,
      posts: [...posts.values()],
      fetchedAt: new Date().toISOString(),
    });
    await writeFile(
      PROGRESS_URL,
      `${JSON.stringify({ [THREAD_ID]: { nextCursor: cursor, count: posts.size, updatedAt: new Date().toISOString() } }, null, 2)}\n`
    );

    await pageDelay();
  }

  const sorted = [...posts.values()].sort((a, b) => a.floor - b.floor);
  const payload = {
    thread,
    mode: OP_ONLY ? 'op' : 'full',
    total,
    count: sorted.length,
    complete: Boolean(stoppedReason?.startsWith('已到末页')),
    nextCursor: cursor,
    stoppedReason: stoppedReason ?? '未知',
    fetchedAt: new Date().toISOString(),
    posts: sorted,
  };
  await writeArchive(payload);
  await writeFile(
    PROGRESS_URL,
    `${JSON.stringify({ [THREAD_ID]: { nextCursor: payload.complete ? null : cursor, count: sorted.length, updatedAt: new Date().toISOString() } }, null, 2)}\n`
  );

  const withImages = sorted.filter((post) => post.images.length > 0).length;
  const imageCount = sorted.reduce((sum, post) => sum + post.images.length, 0);
  const authors = [...new Set(sorted.map((post) => post.author))];
  console.log('\n[完成]');
  console.log(`  楼层：${sorted.length} / 接口 total ${total}｜本次新增 ${added}`);
  console.log(`  楼层范围：${sorted[0]?.floor ?? '-'} ~ ${sorted.at(-1)?.floor ?? '-'}｜楼层号最大 ${thread.maxFloor ?? '-'}`);
  console.log(`  时间范围：${sorted[0]?.time ?? '-'} ~ ${sorted.at(-1)?.time ?? '-'}`);
  console.log(`  含图楼层：${withImages}｜图片引用：${imageCount}｜作者数：${authors.length}`);
  console.log(`  停止原因：${payload.stoppedReason}`);
}

main().catch((error) => {
  console.error(`[失败] ${errorText(error)}`);
  process.exitCode = 1;
});
