import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { loadSources, saveSources } from './lib/tieba-data.mjs';
import { fetchImageBytes, indexExisting, storeBuffer } from './lib/image-store.mjs';
import { refreshPlaceholderList } from './scan-image-placeholders.mjs';

/**
 * 与同好备份站 gia729/feixue-archive 做一次性图片比对。
 * 默认 dry-run；只有 APPLY=1 才保存图片、回填 local 与更新统计。
 *
 * 本地克隆（优先）：
 *   GIA729_REPO=/tmp/gia729-repo node scripts/compare-gia729.mjs
 *   GIA729_REPO=/tmp/gia729-repo APPLY=1 node scripts/compare-gia729.mjs
 * 仓库不可用时直接读 GitHub Pages：
 *   node scripts/compare-gia729.mjs
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const CWD = process.cwd();
const APPLY = process.env.APPLY === '1';
const REPO = process.env.GIA729_REPO ? resolve(process.env.GIA729_REPO) : null;
const BASE_URL = (process.env.GIA729_BASE_URL || 'https://gia729.github.io/feixue-archive').replace(/\/$/, '');
const REPORT_PATH = join(HERE, 'gia729-compare-report.json');
const MIN_BYTES = 6000;
const THREADS = [
  { referenceKey: 'qian', threadId: '126143363' },
  { referenceKey: 'wan', threadId: '102535402' },
];
const MEDIA = {
  '126143363': { dir: join(CWD, 'public/images/tieba/126143363'), prefix: '/images/tieba/126143363/' },
  '102535402': { dir: join(CWD, 'public/images/tieba/102535402'), prefix: '/images/tieba/102535402/' },
};

function normalizeUrl(value) {
  if (!value) return '';
  try {
    const url = new URL(value);
    url.hash = '';
    return url.toString();
  } catch {
    return String(value).trim();
  }
}

async function readReferenceJson(path) {
  if (REPO) return JSON.parse(await readFile(join(REPO, path), 'utf8'));
  const response = await fetch(`${BASE_URL}/${path}`, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`参考站 ${path} HTTP ${response.status}`);
  return response.json();
}

function referenceFilePath(localPath) {
  if (!REPO) return null;
  const root = resolve(REPO);
  const path = resolve(root, localPath);
  if (path !== root && !path.startsWith(`${root}${sep}`)) throw new Error(`非法参考图片路径：${localPath}`);
  return path;
}

async function loadReference() {
  const allImages = [];
  const threads = {};
  for (const { referenceKey, threadId } of THREADS) {
    const manifest = await readReferenceJson(`data/${referenceKey}/manifest.json`);
    let recovered = 0;
    const paths = new Set();
    for (const chunk of manifest.chunks) {
      const posts = await readReferenceJson(`data/${referenceKey}/${chunk.file}`);
      for (const post of posts) {
        (post.i || []).forEach((image, index) => {
          if (!image[5]) return;
          const localPath = image[3] || image[0];
          if (!localPath) return;
          const filename = localPath.split('/').pop() || '';
          const item = {
            threadId,
            referenceKey,
            floor: Number(post.f),
            imageIndex: index + 1,
            sourceUrl: image[4] || null,
            localPath,
            referenceHash: /^[a-f0-9]{64}\./i.test(filename) ? filename.slice(0, 64) : null,
          };
          allImages.push(item);
          paths.add(localPath);
          recovered += 1;
        });
      }
    }
    threads[threadId] = {
      referenceKey,
      posts: manifest.stats?.posts ?? null,
      imageReferences: manifest.stats?.images ?? null,
      recoveredReferences: recovered,
      uniquePaths: paths.size,
    };
  }
  return { allImages, threads };
}

async function readCandidate(reference) {
  let buffer;
  if (REPO) {
    buffer = await readFile(referenceFilePath(reference.localPath));
    if (buffer.length < MIN_BYTES) throw new Error(`疑似占位图（${buffer.length}B）`);
    if (/^\s*(?:<!doctype\s+html|<html)/i.test(buffer.subarray(0, 256).toString('utf8'))) {
      throw new Error('返回 HTML');
    }
  } else {
    buffer = await fetchImageBytes(`${BASE_URL}/${reference.localPath.replace(/^\//, '')}`, {
      minBytes: MIN_BYTES,
      timeout: 30000,
    });
  }

  try {
    await sharp(buffer, { animated: false }).metadata();
    return buffer;
  } catch (error) {
    // 对方的少量历史原图是 BMP；sharp/libvips 不支持 BMP，先转成 PNG 再统一处理。
    if (buffer[0] !== 0x42 || buffer[1] !== 0x4d) throw error;
    const converted = spawnSync('convert', ['bmp:-', 'png:-'], {
      input: buffer,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (converted.status !== 0 || !converted.stdout?.length) {
      throw new Error(`BMP 转换失败：${converted.stderr?.toString().trim() || converted.error?.message || 'unknown'}`);
    }
    return converted.stdout;
  }
}

async function validateCandidate(reference, cache) {
  if (cache.has(reference.localPath)) return cache.get(reference.localPath);
  let result;
  try {
    const buffer = await readCandidate(reference);
    const metadata = await sharp(buffer, { animated: false }).metadata();
    if (!metadata.width || !metadata.height) throw new Error('无法读取图片尺寸');
    result = {
      ok: true,
      bytes: buffer.length,
      width: metadata.width,
      height: metadata.height,
      validatedSha256: createHash('sha256').update(buffer).digest('hex'),
    };
  } catch (error) {
    result = { ok: false, reason: error?.message || String(error) };
  }
  cache.set(reference.localPath, result);
  return result;
}

function imageStats(records) {
  const localized = records.filter((record) => record.image.local);
  return {
    imageReferences: records.length,
    recoveredUrls: new Set(localized.map((record) => record.image.sourceUrl || record.image.local)).size,
    recoveredImages: new Set(localized.map((record) => record.image.local)).size,
    placeholderImages: records.length - localized.length,
  };
}

async function updateMetadata(sources, records) {
  const byThread = {};
  for (const threadId of Object.keys(MEDIA)) {
    byThread[threadId] = imageStats(records.filter((record) => record.threadId === threadId));
  }

  for (const source of sources.values()) {
    if (source.kind !== 'archive') continue;
    Object.assign(source.data.thread, byThread[source.threadId]);
    source.dirty = true;
  }

  const metaPath = join(CWD, 'public/data/tieba/102535402/meta.json');
  const meta = JSON.parse(await readFile(metaPath, 'utf8'));
  Object.assign(meta.thread, byThread['102535402']);
  meta.updatedAt = new Date().toISOString();
  await writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`);
  return byThread;
}

const { sources, records } = await loadSources();
const placeholders = records.filter((record) => !record.image.local);
const { allImages: referenceImages, threads: referenceThreads } = await loadReference();
const referenceFiles = new Set(referenceImages.map((image) => image.localPath));

const byPosition = new Map();
const bySource = new Map();
for (const reference of referenceImages) {
  byPosition.set(`${reference.threadId}:${reference.floor}:${reference.imageIndex}`, reference);
  if (!reference.sourceUrl) continue;
  const key = normalizeUrl(reference.sourceUrl);
  if (!bySource.has(key)) bySource.set(key, []);
  bySource.get(key).push(reference);
}

const matches = [];
const unmatched = [];
for (const record of placeholders) {
  const positionKey = `${record.threadId}:${record.floor}:${record.imageIndex}`;
  const sourceKey = normalizeUrl(record.image.sourceUrl);
  let reference = byPosition.get(positionKey);
  let matchType = 'position';
  if (!reference && record.image.sourceUrl) {
    const sourceMatches = bySource.get(sourceKey) || [];
    reference = sourceMatches.find((item) => item.threadId === record.threadId) || sourceMatches[0];
    if (reference) matchType = reference.threadId === record.threadId ? 'sourceUrl' : 'sourceUrlCrossThread';
  }
  if (!reference) {
    unmatched.push({
      threadId: record.threadId,
      postId: record.postId,
      floor: record.floor,
      imageIndex: record.imageIndex,
      sourceUrl: record.image.sourceUrl || null,
    });
    continue;
  }
  matches.push({
    record,
    reference,
    matchType,
    sourceConsistent:
      !record.image.sourceUrl || !reference.sourceUrl ||
      normalizeUrl(record.image.sourceUrl) === normalizeUrl(reference.sourceUrl),
  });
}

console.log(`[比对] 我方占位 ${placeholders.length} 条｜对方已恢复 ${referenceImages.length} 条引用 / ${referenceFiles.size} 个路径`);
console.log(`[匹配] ${matches.length} 条（位置 ${matches.filter((m) => m.matchType === 'position').length}，同帖 sourceUrl ${matches.filter((m) => m.matchType === 'sourceUrl').length}，跨帖 sourceUrl ${matches.filter((m) => m.matchType === 'sourceUrlCrossThread').length}）`);
console.log(`[一致性] 位置匹配但 sourceUrl 不同 ${matches.filter((m) => m.matchType === 'position' && !m.sourceConsistent).length} 条`);

const validationCache = new Map();
const candidates = [];
const invalid = [];
for (const match of matches) {
  const validation = await validateCandidate(match.reference, validationCache);
  if (validation.ok) candidates.push({ ...match, validation });
  else invalid.push({ ...match, reason: validation.reason });
}

const report = {
  generatedAt: new Date().toISOString(),
  mode: APPLY ? 'apply' : 'dry-run',
  source: {
    repository: 'https://github.com/gia729/feixue-archive',
    site: BASE_URL,
    input: REPO || BASE_URL,
    threads: referenceThreads,
    recoveredReferences: referenceImages.length,
    uniquePaths: referenceFiles.size,
  },
  before: {
    placeholders: placeholders.length,
    byThread: Object.fromEntries(Object.keys(MEDIA).map((threadId) => [
      threadId,
      placeholders.filter((record) => record.threadId === threadId).length,
    ])),
  },
  comparison: {
    matched: matches.length,
    byPosition: matches.filter((match) => match.matchType === 'position').length,
    bySourceUrl: matches.filter((match) => match.matchType === 'sourceUrl').length,
    bySourceUrlCrossThread: matches.filter((match) => match.matchType === 'sourceUrlCrossThread').length,
    positionSourceMismatch: matches.filter((match) => match.matchType === 'position' && !match.sourceConsistent).length,
    validCandidates: candidates.length,
    invalidCandidates: invalid.length,
    referenceAlsoMissing: unmatched.length,
  },
  recovery: null,
  candidates: candidates.map(({ record, reference, matchType, sourceConsistent, validation }) => ({
    threadId: record.threadId,
    postId: record.postId,
    floor: record.floor,
    imageIndex: record.imageIndex,
    sourceUrl: record.image.sourceUrl || null,
    referenceSourceUrl: reference.sourceUrl,
    referencePath: reference.localPath,
    referenceHash: reference.referenceHash,
    validatedSha256: validation.validatedSha256,
    matchType,
    sourceConsistent,
  })),
  invalid: invalid.map(({ record, reference, matchType, reason }) => ({
    threadId: record.threadId,
    floor: record.floor,
    imageIndex: record.imageIndex,
    sourceUrl: record.image.sourceUrl || null,
    referencePath: reference.localPath,
    matchType,
    reason,
  })),
};

console.log(`[可补回] ${candidates.length} 条｜无效文件 ${invalid.length} 条｜对方也没有 ${unmatched.length} 条`);

if (APPLY && candidates.length) {
  const hashIndexes = {};
  for (const [threadId, media] of Object.entries(MEDIA)) {
    hashIndexes[threadId] = await indexExisting(media.dir, media.prefix);
  }
  const storedByReference = new Map();
  const recovered = [];
  const failed = [];
  let newFiles = 0;
  let reusedReferences = 0;
  let addedBytes = 0;

  for (const candidate of candidates) {
    const { record, reference } = candidate;
    if (record.image.local) continue;
    const cacheKey = `${record.threadId}:${reference.localPath}`;
    try {
      const cached = storedByReference.get(cacheKey);
      let stored = cached;
      if (!stored) {
        const raw = await readCandidate(reference);
        stored = await storeBuffer(raw, {
          floor: record.floor,
          index: record.imageIndex,
          mediaDir: MEDIA[record.threadId].dir,
          prefix: MEDIA[record.threadId].prefix,
          hashIndex: hashIndexes[record.threadId],
          quality: 80,
        });
        storedByReference.set(cacheKey, stored);
      }
      record.image.local = stored.path;
      record.markDirty();
      recovered.push({
        threadId: record.threadId,
        postId: record.postId,
        floor: record.floor,
        imageIndex: record.imageIndex,
        sourceUrl: record.image.sourceUrl || null,
        referencePath: reference.localPath,
        matchType: candidate.matchType,
        local: stored.path,
      });
      if (cached || stored.reused) reusedReferences += 1;
      else {
        newFiles += 1;
        addedBytes += stored.bytes;
      }
      console.log(`[补回] ${record.threadId} 第 ${record.floor} 楼图 ${record.imageIndex} → ${stored.path}`);
    } catch (error) {
      failed.push({
        threadId: record.threadId,
        floor: record.floor,
        imageIndex: record.imageIndex,
        referencePath: reference.localPath,
        reason: error?.message || String(error),
      });
    }
  }

  const metadata = await updateMetadata(sources, records);
  const written = await saveSources(sources);
  const refreshed = await refreshPlaceholderList();
  report.recovery = {
    recoveredReferences: recovered.length,
    newFiles,
    reusedReferences,
    addedBytes,
    failed: failed.length,
    remainingPlaceholders: refreshed.summary.total,
    metadata,
    writtenSources: written,
    recovered,
    failures: failed,
  };
  console.log(`[写入] 补回 ${recovered.length} 条｜新文件 ${newFiles} 个｜复用 ${reusedReferences} 条｜剩余占位 ${refreshed.summary.total}`);
} else if (APPLY) {
  report.recovery = { recoveredReferences: 0, remainingPlaceholders: placeholders.length };
}

await writeFile(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`);
console.log(`[报告] ${REPORT_PATH}（临时文件，不提交）`);
