import { readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { hostOf, isBaiduSource } from './baidu-images.mjs';

const CWD = process.cwd();

/**
 * 统一加载两个贴吧数据源：
 *   - 汇总帖 102535402：public/data/tieba/102535402/part-*.json（按 meta.parts 列举）
 *   - 精编版 126143363：src/data/tieba_archive.json
 * 返回带引用的记录，修改 record.image.local 即修改内存中的源对象；
 * 调用 markDirty() + saveSources() 原子写回，不触碰未改动的分片与已本地化图片。
 */

// 已知 DNS 死亡 / 确认失效的域名，标记 dead 后不再逐条低成本试探。
const DEAD_HOST_RE = [
  /(^|\.)zhaowo\.com$/i,
  /(^|\.)freep\.(cn|net)$/i,
  /(^|\.)yupoo\.com$/i,
];

export function categorize(host) {
  if (!host) return { domain: '(empty)', dead: false };
  if (isBaiduSource(`http://${host}`) || /(^|\.)baidu\.com$/i.test(host)) {
    return { domain: 'baidu', dead: true };
  }
  if (DEAD_HOST_RE.some((re) => re.test(host))) {
    const m = host.match(/(zhaowo|freep|yupoo)/i);
    return { domain: (m?.[1] || host).toLowerCase(), dead: true };
  }
  if (/sinaimg\.cn$/i.test(host) || /sina\.com\.cn$/i.test(host)) return { domain: 'sina', dead: false };
  if (/blogcn\.com$/i.test(host)) return { domain: 'blogcn', dead: false };
  if (/hifly/i.test(host)) return { domain: 'hifly', dead: false };
  if (/163\.com$/i.test(host)) return { domain: '163', dead: false };
  if (/qq\.com$/i.test(host)) return { domain: 'qq', dead: false };
  if (/rednet(\.com\.cn|\.cn)$/i.test(host)) return { domain: 'rednet', dead: false };
  return { domain: host, dead: false };
}

export function reasonFor(record) {
  const { image } = record;
  const cat = categorize(hostOf(image.sourceUrl || ''));
  if (cat.dead && cat.domain === 'baidu') return '百度图床失效（4KB 占位 / 格式损坏）';
  if (cat.dead) return '源站 DNS 已死亡';
  if (image.archiveUrl) return '已有 archive.org 快照记录，待下载';
  if (cat.domain === 'sina') return '新浪图床，待变体试探';
  if (cat.domain === 'blogcn') return 'blogcn，待变体试探';
  return '源站失效，待 wayback CDX 查询';
}

export async function loadSources() {
  const sources = new Map(); // key -> { label, kind, path, data, dirty }

  // 102535402 分片
  const partDir = join(CWD, 'public/data/tieba/102535402');
  const meta = JSON.parse(await readFile(join(partDir, 'meta.json'), 'utf8'));
  for (const p of meta.parts) {
    const path = join(partDir, p.file);
    sources.set(`102535402:${p.file}`, {
      label: `102535402:${p.file}`,
      kind: 'part',
      threadId: '102535402',
      path,
      data: JSON.parse(await readFile(path, 'utf8')),
      dirty: false,
    });
  }

  // 126143363 精编版
  const archPath = join(CWD, 'src/data/tieba_archive.json');
  sources.set('126143363:tieba_archive.json', {
    label: '126143363:tieba_archive.json',
    kind: 'archive',
    threadId: '126143363',
    path: archPath,
    data: JSON.parse(await readFile(archPath, 'utf8')),
    dirty: false,
  });

  const records = [];
  for (const source of sources.values()) {
    const posts = source.data.posts ?? [];
    for (const post of posts) {
      (post.images || []).forEach((image, index) => {
        records.push({
          threadId: source.threadId,
          postId: String(post.id),
          floor: post.floor,
          imageIndex: index + 1,
          image,
          sourceFile: source.label,
          markDirty: () => {
            source.dirty = true;
          },
        });
      });
    }
  }

  return { sources, records };
}

export async function saveSources(sources) {
  const written = [];
  for (const source of sources.values()) {
    if (!source.dirty) continue;
    const tmp = `${source.path}.tmp`;
    await writeFile(tmp, `${JSON.stringify(source.data, null, 2)}\n`);
    await rename(tmp, source.path);
    source.dirty = false;
    written.push(source.label);
  }
  return written;
}

// 从内存源重建占位清单（local 为空的图片），供各脚本共用。
export function buildPlaceholderList(records) {
  const items = [];
  const byThread = {};
  const byDomain = {};
  const byReason = {};
  let deadCount = 0;
  let withArchive = 0;

  for (const record of records) {
    if (record.image.local) continue;
    const host = hostOf(record.image.sourceUrl || '');
    const cat = categorize(host);
    const reason = reasonFor(record);
    if (cat.dead) deadCount += 1;
    if (record.image.archiveUrl) withArchive += 1;
    byThread[record.threadId] = (byThread[record.threadId] || 0) + 1;
    byDomain[cat.domain] = (byDomain[cat.domain] || 0) + 1;
    byReason[reason] = (byReason[reason] || 0) + 1;
    items.push({
      threadId: record.threadId,
      postId: record.postId,
      floor: record.floor,
      imageIndex: record.imageIndex,
      sourceUrl: record.image.sourceUrl || null,
      archiveUrl: record.image.archiveUrl || null,
      local: record.image.local || null,
      host,
      domain: cat.domain,
      reason,
      dead: cat.dead,
      sourceFile: record.sourceFile,
    });
  }

  const summary = {
    total: items.length,
    dead: deadCount,
    withArchiveUrl: withArchive,
    byThread,
    byDomain: Object.fromEntries(Object.entries(byDomain).sort((a, b) => b[1] - a[1])),
    byReason: Object.fromEntries(Object.entries(byReason).sort((a, b) => b[1] - a[1])),
  };
  return { items, summary };
}
