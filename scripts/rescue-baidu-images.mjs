import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';

/**
 * 百度贴吧图床专项抢救：
 * 汇总帖历史图片大量来自 imgsa/imgsrc/hiphotos.baidu.com 的早期相册，
 * 之前只下载了 mangou 已恢复的图，导致这些仍可访问的原链被标成占位。
 *
 * 用法：
 *   node scripts/rescue-baidu-images.mjs                 # 全量
 *   TIEBA_BAIDU_LIMIT=20 node scripts/rescue-baidu-images.mjs   # 抽样
 */

const THREAD_ID = process.env.TIEBA_THREAD || '102535402';
const PART_DIR = join(process.cwd(), 'public/data/tieba', THREAD_ID);
const META_PATH = join(PART_DIR, 'meta.json');
const MEDIA_DIR = join(process.cwd(), 'public/images/tieba', THREAD_ID);
const MEDIA_PREFIX = `/images/tieba/${THREAD_ID}/`;
const FAIL_URL = new URL(`./tieba-${THREAD_ID}-image-failures.json`, import.meta.url);
const PROGRESS_URL = new URL(`./tieba-${THREAD_ID}-rescue-progress.json`, import.meta.url);

const LIMIT = Number(process.env.TIEBA_BAIDU_LIMIT) || 0;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// 只处理百度系图床；tiebapic 返回的多是 4KB 占位图，放在最后且要求体积达标。
const HOSTS = ['imgsa.baidu.com', 'imgsrc.baidu.com', 'hiphotos.baidu.com'];
const BAIDU_HOST = /(^|\.)(imgsa|imgsrc|hiphotos|tiebapic|himg|t[0-9])\.baidu\.com$/i;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const delay = () => sleep(400 + Math.floor(Math.random() * 500));
const errorText = (error) => [error?.name, error?.message].filter(Boolean).join(' | ') || String(error);

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function variantsFor(sourceUrl) {
  const list = [sourceUrl];
  const path = sourceUrl.replace(/^https?:\/\/[^/]+/, '');
  for (const host of HOSTS) {
    for (const proto of ['https', 'http']) {
      list.push(`${proto}://${host}${path}`);
    }
  }
  // 早期相册有 pic / abpic 两种目录，互为兜底。
  if (path.includes('/pic/')) list.push(`https://imgsa.baidu.com${path.replace('/pic/', '/abpic/')}`);
  if (path.includes('/abpic/')) list.push(`https://imgsa.baidu.com${path.replace('/abpic/', '/pic/')}`);
  return [...new Set(list)];
}

async function fetchBytes(url) {
  const response = await fetch(url, {
    headers: {
      'user-agent': UA,
      referer: 'https://tieba.baidu.com/',
      accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    const error = new Error(`HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  const type = response.headers.get('content-type') || '';
  if (!type.startsWith('image/')) throw new Error(`非图片类型 ${type || 'unknown'}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  // 百度失败时会回 4KB 左右的占位 JPEG，按体积过滤。
  if (buffer.length < 6000) throw new Error(`疑似占位图（${buffer.length}B）`);
  return buffer;
}

async function main() {
  const meta = JSON.parse(await readFile(META_PATH, 'utf8'));
  const files = meta.parts.map((part) => part.file);
  const parts = new Map();
  for (const file of files) {
    parts.set(file, JSON.parse(await readFile(join(PART_DIR, file), 'utf8')));
  }

  const targets = [];
  for (const [file, part] of parts) {
    part.posts.forEach((post) => {
      post.images.forEach((image, index) => {
        if (image.local || !image.sourceUrl) return;
        if (!BAIDU_HOST.test(hostOf(image.sourceUrl))) return;
        if (/freep\./i.test(image.sourceUrl)) return;
        targets.push({ file, post, image, index });
      });
    });
  }
  console.log(`[开始] 百度系待抢救 ${targets.length} 条｜本轮上限 ${LIMIT || '不限'}`);

  const hashIndex = new Map();
  for (const name of await readdir(MEDIA_DIR).catch(() => [])) {
    if (!/\.jpe?g$/i.test(name)) continue;
    const bytes = await readFile(join(MEDIA_DIR, name));
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (!hashIndex.has(hash)) hashIndex.set(hash, `${MEDIA_PREFIX}${name}`);
  }

  const failures = [];
  const stats = { success: 0, reused: 0, failed: 0, bytes: 0 };
  const touched = new Set();
  let processed = 0;

  for (const target of targets) {
    if (LIMIT && processed >= LIMIT) break;
    processed += 1;
    const { file, post, image, index } = target;
    const label = `第 ${post.floor} 楼图 ${index + 1}`;

    let saved = null;
    const attempts = [];
    for (const url of variantsFor(image.sourceUrl)) {
      try {
        const raw = await fetchBytes(url);
        const output = await sharp(raw, { animated: false })
          .rotate()
          .resize({ width: 1280, fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 82, mozjpeg: true })
          .toBuffer();
        const hash = createHash('sha256').update(output).digest('hex');
        const duplicate = hashIndex.get(hash);
        if (duplicate) {
          saved = { path: duplicate, reused: true };
          break;
        }
        const filename = `${post.floor}-${index + 1}-${hash.slice(0, 12)}.jpg`;
        const publicPath = `${MEDIA_PREFIX}${filename}`;
        await writeFile(join(MEDIA_DIR, filename), output);
        hashIndex.set(hash, publicPath);
        saved = { path: publicPath, reused: false, bytes: output.length };
        break;
      } catch (error) {
        attempts.push(`${errorText(error)}`);
      }
    }

    if (saved) {
      image.local = saved.path;
      touched.add(file);
      if (saved.reused) stats.reused += 1;
      else {
        stats.success += 1;
        stats.bytes += saved.bytes;
      }
      console.log(`[保存] ${label} → ${saved.path}`);
    } else {
      stats.failed += 1;
      failures.push({
        floor: post.floor,
        index: index + 1,
        sourceUrl: image.sourceUrl,
        attempts,
        triedAt: new Date().toISOString(),
      });
      console.log(`[失败] ${label}｜${attempts.slice(0, 3).join(' / ')}`);
    }

    if (processed % 50 === 0) {
      for (const name of touched) {
        await writeFile(join(PART_DIR, name), `${JSON.stringify(parts.get(name), null, 2)}\n`);
      }
      touched.clear();
      await writeFile(FAIL_URL, `${JSON.stringify(failures, null, 2)}\n`);
      await writeFile(
        PROGRESS_URL,
        `${JSON.stringify({ processed, ...stats, updatedAt: new Date().toISOString() }, null, 2)}\n`
      );
      console.log(`[进度] 已处理 ${processed}｜成功 ${stats.success}｜去重 ${stats.reused}｜失败 ${stats.failed}`);
    }
    await delay();
  }

  for (const name of touched) {
    await writeFile(join(PART_DIR, name), `${JSON.stringify(parts.get(name), null, 2)}\n`);
  }
  await writeFile(FAIL_URL, `${JSON.stringify(failures, null, 2)}\n`);

  console.log('\n[完成]');
  console.log(
    `  成功 ${stats.success} 张｜去重 ${stats.reused} 张｜失败 ${stats.failed} 条｜新增 ${(stats.bytes / 1048576).toFixed(2)} MB`
  );
  console.log(`  成功率 ${((stats.success + stats.reused) / Math.max(1, processed) * 100).toFixed(1)}%`);
}

main().catch((error) => {
  console.error(`[失败] ${errorText(error)}`);
  process.exitCode = 1;
});
