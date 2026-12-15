import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import sharp from 'sharp';

/**
 * 本地运行的 Wayback 补抓脚本（云端环境连不上 archive.org，需在本机执行）。
 *
 * 用法：
 *   node scripts/retry-tieba-wayback.mjs
 *   TIEBA_WAYBACK_LIMIT=50 node scripts/retry-tieba-wayback.mjs
 *   TIEBA_WAYBACK_TIMESTAMP=2008 node scripts/retry-tieba-wayback.mjs
 *
 * 逻辑：
 *   1. 读取 src/data/tieba_archive.json 中 local 为空的图片；
 *   2. 逐条查询 archive.org 的 availability 接口，拿到最接近的快照；
 *   3. 通过 id_ 形式下载原始字节，压缩为宽 ≤1280、质量 82 的 JPEG；
 *   4. 保存到 public/images/tieba/126143363/，按内容 hash 去重；
 *   5. 回写 local 字段，失败写入 scripts/tieba-wayback-failures.json。
 */

const THREAD_ID = process.env.TIEBA_THREAD || '126143363';
const DATA_URL = new URL('../src/data/tieba_archive.json', import.meta.url);
const TEMP_DATA_URL = new URL('../src/data/tieba_archive.json.tmp', import.meta.url);
const OUT_DIR_URL = new URL(`../public/images/tieba/${THREAD_ID}/`, import.meta.url);
const PUBLIC_PREFIX = `/images/tieba/${THREAD_ID}/`;
const FAIL_URL = new URL('./tieba-wayback-failures.json', import.meta.url);

const LIMIT = Number(process.env.TIEBA_WAYBACK_LIMIT) || 0;
const TIMESTAMP = process.env.TIEBA_WAYBACK_TIMESTAMP || '2008';
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// 尊重 Wayback 限流：请求之间至少 1.5 秒，遇到 429 冷却 10 秒再试一次。
const requestDelay = () => sleep(1500 + Math.floor(Math.random() * 1000));

const errorText = (error) => [error?.name, error?.message].filter(Boolean).join(' | ') || String(error);

async function readJson(url, fallback) {
  try {
    return JSON.parse(await readFile(url, 'utf8'));
  } catch {
    return fallback;
  }
}

async function findSnapshot(sourceUrl) {
  const api = `https://archive.org/wayback/available?url=${encodeURIComponent(sourceUrl)}&timestamp=${TIMESTAMP}`;
  const response = await fetch(api, {
    headers: { 'user-agent': UA, accept: 'application/json' },
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`availability HTTP ${response.status}`);
  const data = await response.json();
  const closest = data?.archived_snapshots?.closest;
  if (!closest?.url || closest.status !== '200') return null;
  // id_ 后缀返回快照原始字节，而不是 Wayback 的浏览框架页。
  return closest.url.replace(/\/web\/(\d+)\//, '/web/$1id_/');
}

async function download(url) {
  const response = await fetch(url, {
    headers: { 'user-agent': UA, accept: 'image/*,*/*;q=0.8', referer: 'https://web.archive.org/' },
    redirect: 'follow',
    signal: AbortSignal.timeout(45000),
  });
  if (!response.ok) {
    const error = new Error(`HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  const type = response.headers.get('content-type') || '';
  if (type.includes('text/html')) throw new Error(`返回 HTML（${type}）`);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length) throw new Error('响应为空');
  return buffer;
}

async function convertToJpeg(input) {
  return sharp(input, { animated: false })
    .rotate()
    .resize({ width: 1280, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 82, mozjpeg: true })
    .toBuffer();
}

async function indexExisting() {
  const map = new Map();
  let entries = [];
  try {
    entries = await readdir(OUT_DIR_URL, { withFileTypes: true });
  } catch {
    return map;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !/\.jpe?g$/i.test(entry.name)) continue;
    const bytes = await readFile(new URL(entry.name, OUT_DIR_URL));
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (!map.has(hash)) map.set(hash, `${PUBLIC_PREFIX}${entry.name}`);
  }
  return map;
}

async function main() {
  const archive = JSON.parse(await readFile(DATA_URL, 'utf8'));
  const failures = await readJson(FAIL_URL, []);
  await mkdir(OUT_DIR_URL, { recursive: true });

  const hashIndex = await indexExisting();
  const pending = [];
  for (const post of archive.posts) {
    post.images.forEach((image, index) => {
      if (image.local) return;
      if (!image.sourceUrl) return;
      pending.push({ post, image, index });
    });
  }
  console.log(`[开始] 待补抓 ${pending.length} 条｜已有本地图 ${hashIndex.size} 张｜本次上限 ${LIMIT || '不限'}`);

  const stats = { success: 0, reused: 0, noSnapshot: 0, failed: 0, bytes: 0 };
  const newFailures = [];
  let processed = 0;

  for (const item of pending) {
    if (LIMIT && processed >= LIMIT) break;
    processed += 1;
    const { post, image, index } = item;
    const label = `第 ${post.floor} 楼图 ${index + 1}`;

    try {
      const snapshot = await findSnapshot(image.sourceUrl);
      if (!snapshot) {
        stats.noSnapshot += 1;
        newFailures.push({
          floor: post.floor,
          index: index + 1,
          sourceUrl: image.sourceUrl,
          reason: 'Wayback 无快照',
          triedAt: new Date().toISOString(),
        });
        console.log(`[无快照] ${label}`);
        await requestDelay();
        continue;
      }

      const raw = await download(snapshot);
      const output = await convertToJpeg(raw);
      const hash = createHash('sha256').update(output).digest('hex');
      const duplicate = hashIndex.get(hash);
      if (duplicate) {
        image.local = duplicate;
        stats.reused += 1;
        console.log(`[去重复用] ${label} → ${duplicate}`);
      } else {
        const filename = `${post.floor}-${index + 1}-${hash.slice(0, 12)}.jpg`;
        const publicPath = `${PUBLIC_PREFIX}${filename}`;
        await writeFile(new URL(filename, OUT_DIR_URL), output);
        hashIndex.set(hash, publicPath);
        image.local = publicPath;
        stats.success += 1;
        stats.bytes += output.length;
        console.log(`[保存] ${label}｜${(output.length / 1024).toFixed(1)} KB → ${publicPath}`);
      }
    } catch (error) {
      stats.failed += 1;
      newFailures.push({
        floor: post.floor,
        index: index + 1,
        sourceUrl: image.sourceUrl,
        reason: errorText(error),
        triedAt: new Date().toISOString(),
      });
      console.warn(`[失败] ${label}｜${errorText(error)}`);
      if (error?.status === 429) await sleep(10000);
    }

    if (processed % 10 === 0) {
      await writeFile(TEMP_DATA_URL, `${JSON.stringify(archive, null, 2)}\n`);
      await rename(TEMP_DATA_URL, DATA_URL);
      await writeFile(FAIL_URL, `${JSON.stringify([...failures, ...newFailures], null, 2)}\n`);
    }
    await requestDelay();
  }

  await writeFile(TEMP_DATA_URL, `${JSON.stringify(archive, null, 2)}\n`);
  await rename(TEMP_DATA_URL, DATA_URL);
  await writeFile(FAIL_URL, `${JSON.stringify([...failures, ...newFailures], null, 2)}\n`);

  console.log('\n[完成]');
  console.log(
    `  成功 ${stats.success} 张｜去重复用 ${stats.reused} 张｜无快照 ${stats.noSnapshot} 条｜失败 ${stats.failed} 条`
  );
  console.log(`  新增体积 ${(stats.bytes / 1048576).toFixed(2)} MB｜剩余未处理 ${pending.length - processed} 条`);
  console.log('  失败清单：scripts/tieba-wayback-failures.json');
}

main().catch((error) => {
  console.error(`[失败] ${errorText(error)}`);
  process.exitCode = 1;
});
