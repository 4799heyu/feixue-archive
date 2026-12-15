import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { lookup } from 'node:dns/promises';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import sharp from 'sharp';

const THREAD_ID = process.env.TIEBA_THREAD || '126143363';
const DATA_URL = new URL('../src/data/tieba_archive.json', import.meta.url);
const TEMP_DATA_URL = new URL('../src/data/tieba_archive.json.tmp', import.meta.url);
const OUT_DIR_URL = new URL(`../public/images/tieba/${THREAD_ID}/`, import.meta.url);
const PUBLIC_PREFIX = `/images/tieba/${THREAD_ID}/`;
const FAIL_URL = new URL('./tieba-image-failures.json', import.meta.url);
const PROGRESS_URL = new URL('./tieba-image-progress.json', import.meta.url);

// 本次最多下载多少张（分批用），0 表示不限。
const MAX_DOWNLOADS = Number(process.env.TIEBA_IMG_LIMIT) || 0;
// 专项重抓用的策略开关。
const DNS_GATE = process.env.TIEBA_DNS_GATE === '1';
const MAX_PER_HOST = Number(process.env.TIEBA_MAX_PER_HOST) || 0;
const HOST_FAIL_LIMIT = Number(process.env.TIEBA_HOST_FAIL_LIMIT) || 3;
const URL_ATTEMPTS = Number(process.env.TIEBA_URL_ATTEMPTS) || 1;
const TIMEOUT_MS = Number(process.env.TIEBA_TIMEOUT) || 10000;
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// 图片之间 1~2 秒随机间隔，Wayback 失败时再单独退避。
const imageDelay = () => sleep(1000 + Math.floor(Math.random() * 1001));
const backoffDelay = (attempt) => sleep(Math.min(15000, 2000 * 2 ** (attempt - 1)));

const errorText = (error) => {
  const parts = [error?.name, error?.message].filter(Boolean);
  if (error?.status) parts.push(`HTTP ${error.status}`);
  return parts.join(' | ') || String(error);
};

const hostOf = (value) => {
  try {
    return new URL(value).hostname;
  } catch {
    return '';
  }
};

async function readJson(url, fallback) {
  try {
    return JSON.parse(await readFile(url, 'utf8'));
  } catch {
    return fallback;
  }
}

// 候选顺序：mangou 已恢复成品 → 缩略图 → 原始图床（http/https）→ Wayback 快照。
function candidatesFor(image) {
  const list = [];
  if (image.url) list.push({ kind: 'mangou', url: image.url, referer: 'https://www.mangou.dev/' });
  if (image.thumbnail) {
    list.push({ kind: 'mangou-thumb', url: image.thumbnail, referer: 'https://www.mangou.dev/' });
  }
  if (image.sourceUrl) {
    const origin = `http://${hostOf(image.sourceUrl)}/`;
    list.push({ kind: 'source', url: image.sourceUrl, referer: origin });
    const httpsUrl = image.sourceUrl.replace(/^http:/, 'https:');
    if (httpsUrl !== image.sourceUrl) {
      list.push({ kind: 'source-https', url: httpsUrl, referer: `https://${hostOf(image.sourceUrl)}/` });
    }
  }
  if (image.archiveUrl) {
    list.push({ kind: 'wayback', url: image.archiveUrl, referer: 'https://web.archive.org/' });
  }
  return list;
}

async function fetchImage(candidate) {
  const response = await fetch(candidate.url, {
    headers: {
      'user-agent': UA,
      referer: candidate.referer,
      accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(TIMEOUT_MS),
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

// 已下载文件按内容 hash 建索引，重复图直接复用，避免仓库膨胀。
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
    const fileUrl = new URL(entry.name, OUT_DIR_URL);
    const hash = createHash('sha256').update(await readFile(fileUrl)).digest('hex');
    if (!map.has(hash)) map.set(hash, `${PUBLIC_PREFIX}${entry.name}`);
  }
  return map;
}

const dnsCache = new Map();

// 域名不存在时直接归类为永久失效，避免反复发起无意义请求。
async function checkHost(host) {
  if (!host) return { ok: true };
  if (dnsCache.has(host)) return dnsCache.get(host);
  try {
    await lookup(host);
    const result = { ok: true };
    dnsCache.set(host, result);
    return result;
  } catch (error) {
    const result = { ok: false, code: error.code || 'DNSERR' };
    dnsCache.set(host, result);
    return result;
  }
}

async function saveCandidate(candidate, post, index, hashIndex, label) {
  const raw = await fetchImage(candidate);
  const output = await convertToJpeg(raw);
  const hash = createHash('sha256').update(output).digest('hex');
  const duplicate = hashIndex.get(hash);
  if (duplicate) {
    console.log(`[去重复用] ${label} → ${duplicate}`);
    return { path: duplicate, reused: true, kind: candidate.kind };
  }
  const filename = `${post.floor}-${index + 1}-${hash.slice(0, 12)}.jpg`;
  const publicPath = `${PUBLIC_PREFIX}${filename}`;
  await writeFile(new URL(filename, OUT_DIR_URL), output);
  hashIndex.set(hash, publicPath);
  console.log(
    `[保存] ${label}｜${candidate.kind}｜${(output.length / 1024).toFixed(1)} KB → ${publicPath}`
  );
  return { path: publicPath, reused: false, bytes: output.length, kind: candidate.kind };
}

async function main() {
  const archive = JSON.parse(await readFile(DATA_URL, 'utf8'));
  const failures = await readJson(FAIL_URL, []);
  await mkdir(OUT_DIR_URL, { recursive: true });

  const hashIndex = await indexExisting();
  // 已经确认失败的引用默认跳过，避免重复撞死链；TIEBA_RETRY_FAILED=1 可强制重试。
  const failedKeys = new Set(
    process.env.TIEBA_RETRY_FAILED === '1' ? [] : failures.map((item) => `${item.floor}|${item.index}`)
  );
  const hostFailures = new Map();
  const hostAttempts = new Map();
  const pending = [];
  for (const post of archive.posts) {
    post.images.forEach((image, index) => {
      if (image.local) return;
      if (!image.sourceUrl && !image.url && !image.archiveUrl) return;
      if (failedKeys.has(`${post.floor}|${index + 1}`)) return;
      pending.push({ post, image, index });
    });
  }
  // 先处理 mangou 已恢复的成品图，成功率高，便于尽早分批提交。
  pending.sort((a, b) => Number(Boolean(b.image.url)) - Number(Boolean(a.image.url)) || a.post.floor - b.post.floor);
  console.log(
    `[开始] 待处理 ${pending.length} 条｜已有本地图 ${hashIndex.size} 张｜本轮上限 ${MAX_DOWNLOADS || '不限'} 条`
  );

  const stats = { success: 0, reused: 0, failed: 0, bytes: 0, skipped: 0 };
  const newFailures = [];
  let processed = 0;

  for (const item of pending) {
    if (MAX_DOWNLOADS && processed >= MAX_DOWNLOADS) break;
    processed += 1;
    const { post, image, index } = item;
    const label = `第 ${post.floor} 楼图 ${index + 1}`;
    const candidates = candidatesFor(image);
    if (!candidates.length) {
      stats.skipped += 1;
      continue;
    }

    const host = hostOf(image.sourceUrl || image.url || '');

    // 先做 DNS 判定：域名已注销的直接归类，不再发请求。
    if (DNS_GATE) {
      const dns = await checkHost(host);
      if (!dns.ok) {
        stats.failed += 1;
        newFailures.push({
          floor: post.floor,
          index: index + 1,
          sourceUrl: image.sourceUrl,
          archiveUrl: image.archiveUrl,
          mangouUrl: image.url,
          attempts: [`dns ${dns.code}: 域名已不存在`],
          triedAt: new Date().toISOString(),
        });
        continue;
      }
    }

    const hostTried = hostAttempts.get(host) ?? 0;
    const hostLimitHit =
      (HOST_FAIL_LIMIT && (hostFailures.get(host) ?? 0) >= HOST_FAIL_LIMIT) ||
      (MAX_PER_HOST && hostTried >= MAX_PER_HOST);
    if (hostLimitHit) {
      stats.failed += 1;
      newFailures.push({
        floor: post.floor,
        index: index + 1,
        sourceUrl: image.sourceUrl,
        archiveUrl: image.archiveUrl,
        mangouUrl: image.url,
        attempts: [`host ${host}: 该域名达到重试上限，跳过`],
        triedAt: new Date().toISOString(),
      });
      continue;
    }
    hostAttempts.set(host, hostTried + 1);

    let saved = null;
    const attempts = [];
    for (const candidate of candidates) {
      for (let attempt = 1; attempt <= URL_ATTEMPTS; attempt += 1) {
        try {
          saved = await saveCandidate(candidate, post, index, hashIndex, label);
          break;
        } catch (error) {
          attempts.push(`${candidate.kind}#${attempt}: ${errorText(error)}`);
          // 只有 5xx / 超时才值得重试，404、域名错误直接换下一个来源。
          const retryable = error?.status >= 500 || error?.name === 'TimeoutError';
          if (!retryable || attempt >= URL_ATTEMPTS) break;
          await backoffDelay(attempt);
        }
      }
      if (saved) break;
    }

    if (saved) {
      image.local = saved.path;
      if (saved.reused) stats.reused += 1;
      else {
        stats.success += 1;
        stats.bytes += saved.bytes;
      }
    } else {
      stats.failed += 1;
      hostFailures.set(host, (hostFailures.get(host) ?? 0) + 1);
      newFailures.push({
        floor: post.floor,
        index: index + 1,
        sourceUrl: image.sourceUrl,
        archiveUrl: image.archiveUrl,
        mangouUrl: image.url,
        attempts,
        triedAt: new Date().toISOString(),
      });
      console.warn(`[失败] ${label}｜${attempts.join(' / ')}`);
    }

    if (processed % 10 === 0) {
      await writeFile(TEMP_DATA_URL, `${JSON.stringify(archive, null, 2)}\n`);
      await rename(TEMP_DATA_URL, DATA_URL);
      await writeFile(FAIL_URL, `${JSON.stringify([...failures, ...newFailures], null, 2)}\n`);
      await writeFile(
        PROGRESS_URL,
        `${JSON.stringify(
          {
            thread: THREAD_ID,
            processed,
            success: stats.success,
            reused: stats.reused,
            failed: stats.failed,
            updatedAt: new Date().toISOString(),
          },
          null,
          2
        )}\n`
      );
    }
    await imageDelay();
  }

  await writeFile(TEMP_DATA_URL, `${JSON.stringify(archive, null, 2)}\n`);
  await rename(TEMP_DATA_URL, DATA_URL);
  await writeFile(FAIL_URL, `${JSON.stringify([...failures, ...newFailures], null, 2)}\n`);

  const remaining = pending.length - processed;
  console.log('\n[完成]');
  console.log(`  成功下载 ${stats.success} 张｜去重复用 ${stats.reused} 张｜失败 ${stats.failed} 张｜跳过 ${stats.skipped} 张`);
  console.log(`  本次新增体积 ${(stats.bytes / 1048576).toFixed(2)} MB｜未处理剩余 ${remaining} 条`);
  console.log(`  失败清单：scripts/tieba-image-failures.json（${newFailures.length} 条新增）`);
}

main().catch((error) => {
  console.error(`[失败] ${errorText(error)}`);
  process.exitCode = 1;
});
