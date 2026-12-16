import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';

/**
 * 图片本地化公共逻辑：
 *   - 启动时把目标目录已有图片按内容 hash 建索引，避免重复下载；
 *   - 下载后旋转、压缩宽 ≤1280、JPEG 质量 80，再按输出 hash 去重；
 *   - 命中已有文件只回填路径，不重复落盘。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** 下载并校验为有效图片（过滤 HTML 与 <minBytes 的占位图）。 */
export async function fetchImageBytes(url, { minBytes = 6000, timeout = 20000, headers = {} } = {}) {
  const response = await fetch(url, {
    headers: { 'user-agent': UA, accept: 'image/*,*/*;q=0.8', ...headers },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) {
    let detail = '';
    try {
      detail = (await response.text()).replace(/\s+/g, ' ').trim().slice(0, 160);
    } catch {
      detail = '';
    }
    const error = new Error(`HTTP ${response.status}${detail ? ` ${detail}` : ''}`);
    error.status = response.status;
    const retryAfter = Number(response.headers.get('retry-after'));
    if (Number.isFinite(retryAfter) && retryAfter > 0) error.retryAfterMs = retryAfter * 1000;
    if (response.status === 429) {
      error.rateLimited = true;
      console.warn(`  [429 详情] retry-after=${response.headers.get('retry-after') ?? '(无)'} body=${detail || '(空)'}`);
    }
    throw error;
  }
  const type = response.headers.get('content-type') || '';
  if (type.includes('text/html')) throw new Error('返回 HTML');
  if (type && !type.startsWith('image/')) throw new Error(`非图片类型 ${type}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length < minBytes) throw new Error(`疑似占位图（${buffer.length}B）`);
  return buffer;
}

export async function indexExisting(mediaDir, prefix) {
  const map = new Map();
  let entries = [];
  try {
    entries = await readdir(mediaDir, { withFileTypes: true });
  } catch {
    return map;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !/\.jpe?g$/i.test(entry.name)) continue;
    const bytes = await readFile(join(mediaDir, entry.name));
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (!map.has(hash)) map.set(hash, `${prefix}${entry.name}`);
  }
  return map;
}

export async function convertToJpeg(input, { width = 1280, quality = 80 } = {}) {
  return sharp(input, { animated: false })
    .rotate()
    .resize({ width, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality, mozjpeg: true })
    .toBuffer();
}

export async function storeBuffer(buffer, { floor, index, mediaDir, prefix, hashIndex, quality = 80 } = {}) {
  const output = await convertToJpeg(buffer, { quality });
  const hash = createHash('sha256').update(output).digest('hex');
  const duplicate = hashIndex.get(hash);
  if (duplicate) return { path: duplicate, reused: true, bytes: 0 };
  const filename = `${floor}-${index}-${hash.slice(0, 12)}.jpg`;
  const publicPath = `${prefix}${filename}`;
  await writeFile(join(mediaDir, filename), output);
  hashIndex.set(hash, publicPath);
  return { path: publicPath, reused: false, bytes: output.length };
}
