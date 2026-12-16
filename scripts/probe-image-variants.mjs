import { join } from 'node:path';
import { loadSources, saveSources, categorize } from './lib/tieba-data.mjs';
import { hostOf } from './lib/baidu-images.mjs';
import { indexExisting, storeBuffer, fetchImageBytes } from './lib/image-store.mjs';
import { refreshPlaceholderList } from './scan-image-placeholders.mjs';

/**
 * 低成本变体试探：只对 sina / blogcn 的占位图尝试常见域名/路径/协议变体，
 * 命中即下载、压缩、hash 去重并回填 local。百度 4KB 占位与 zhaowo/freep/yupoo
 * 等 DNS 死亡域名已在清单中标 dead，此处跳过，不再逐条死磕。
 *
 * 用法：
 *   node scripts/probe-image-variants.mjs
 *   PROBE_LIMIT=50 node scripts/probe-image-variants.mjs
 */

const CWD = process.cwd();
const LIMIT = Number(process.env.PROBE_LIMIT) || 0;
const TARGET_DOMAINS = new Set(['sina', 'blogcn']);

const MEDIA = {
  '102535402': { dir: join(CWD, 'public/images/tieba/102535402'), prefix: '/images/tieba/102535402/' },
  '126143363': { dir: join(CWD, 'public/images/tieba/126143363'), prefix: '/images/tieba/126143363/' },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const delay = () => sleep(350 + Math.floor(Math.random() * 350));
const errorText = (e) => [e?.name, e?.message].filter(Boolean).join(' | ') || String(e);

function stripSizeSuffix(pathname) {
  // sina: foo_b.jpg / foo_middle.jpg / foo_thumb.jpg -> foo.jpg
  return pathname.replace(/_(?:b|m|s|mw\d+|middle|thumb|small|large|orj\d+)(?=\.(jpe?g|png|gif|webp)$)/i, '');
}
function swapSizeSegment(pathname) {
  // sina 路径里的尺寸目录：/bmiddle/ /middle/ /thumb150/ /mw690/ -> /large/
  return pathname.replace(/\/(bmiddle|middle|thumb\d*|mw\d+|small|orj\d+)\//i, '/large/');
}

function variantsFor(sourceUrl, domain) {
  let u;
  try {
    u = new URL(sourceUrl);
  } catch {
    return [sourceUrl];
  }
  const path = u.pathname + u.search;
  const out = new Set([sourceUrl]);
  const add = (host, p) => {
    out.add(`https://${host}${p}`);
    out.add(`http://${host}${p}`);
  };
  if (domain === 'sina') {
    const hosts = [
      'www.sinaimg.cn',
      'ww1.sinaimg.cn',
      'ww2.sinaimg.cn',
      'ww3.sinaimg.cn',
      'ww4.sinaimg.cn',
      u.hostname,
    ];
    const paths = [...new Set([path, stripSizeSuffix(path), swapSizeSegment(path)])];
    for (const h of hosts) for (const p of paths) add(h, p);
  } else if (domain === 'blogcn') {
    const hosts = [
      'www.blogcn.com',
      'blogcn.com',
      'images.blogcn.com',
      'photo.blogcn.com',
      'img.blogcn.com',
      'pic.blogcn.com',
      u.hostname,
    ];
    for (const h of hosts) add(h, path);
  }
  // 控制单条试探成本：最多 12 个变体
  return [...out].slice(0, 12);
}

// 判定为网络/DNS 级错误（主机整体不可达），这类主机加入全局死缓存后不再重试。
// AbortSignal.timeout 抛出的 TimeoutError、undici 套接字错误也视为主机不可达。
function isNetError(e) {
  const code = e?.cause?.code || e?.code || '';
  const text = `${code} ${e?.name || ''} ${e?.message || ''}`;
  return /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH|getaddrinfo|TimeoutError|timed out|UND_ERR|ECONNRESET|ECONNABORTED/i.test(text);
}

async function main() {
  const { sources, records } = await loadSources();

  // 每个线程独立建 hash 索引（图片分目录存放）。
  const hashIndexes = {};
  for (const [tid, m] of Object.entries(MEDIA)) {
    hashIndexes[tid] = await indexExisting(m.dir, m.prefix);
  }

  const candidates = records.filter((r) => {
    if (r.image.local || !r.image.sourceUrl) return false;
    const cat = categorize(hostOf(r.image.sourceUrl));
    return TARGET_DOMAINS.has(cat.domain) && !cat.dead;
  });

  console.log(`[开始] 变体试探候选 ${candidates.length} 条（sina + blogcn）｜本轮上限 ${LIMIT || '不限'}`);

  const stats = { success: 0, reused: 0, failed: 0, bytes: 0 };
  const failReasons = {};
  const deadHosts = new Set(); // 网络级失败的主机，命中后整轮不再试探
  let processed = 0;

  for (const r of candidates) {
    if (LIMIT && processed >= LIMIT) break;
    processed += 1;
    const cat = categorize(hostOf(r.image.sourceUrl));
    const variants = variantsFor(r.image.sourceUrl, cat.domain);
    const m = MEDIA[r.threadId];
    const label = `${r.threadId} 第 ${r.floor} 楼图 ${r.imageIndex}`;

    let saved = null;
    let lastErr = '';
    for (const url of variants) {
      const host = hostOf(url);
      if (host && deadHosts.has(host)) continue;
      try {
        const raw = await fetchImageBytes(url, { timeout: 8000 });
        saved = await storeBuffer(raw, {
          floor: r.floor,
          index: r.imageIndex,
          mediaDir: m.dir,
          prefix: m.prefix,
          hashIndex: hashIndexes[r.threadId],
          quality: 80,
        });
        break;
      } catch (e) {
        lastErr = errorText(e);
        if (host && isNetError(e)) deadHosts.add(host);
      }
    }

    if (saved) {
      r.image.local = saved.path;
      r.markDirty();
      if (saved.reused) stats.reused += 1;
      else {
        stats.success += 1;
        stats.bytes += saved.bytes;
      }
      console.log(`[命中] ${label} → ${saved.path}${saved.reused ? '（去重复用）' : ''}`);
    } else {
      stats.failed += 1;
      const key = lastErr.split('：')[0] || 'unknown';
      failReasons[key] = (failReasons[key] || 0) + 1;
    }

    if (processed % 30 === 0) {
      const written = await saveSources(sources);
      console.log(`[进度] 已处理 ${processed}｜成功 ${stats.success}｜去重 ${stats.reused}｜失败 ${stats.failed}｜写回 ${written.length} 个文件`);
    }
    await delay();
  }

  const written = await saveSources(sources);
  await refreshPlaceholderList();

  console.log('\n[完成] 变体试探');
  console.log(`  新下载 ${stats.success} 张｜去重复用 ${stats.reused} 张｜失败 ${stats.failed} 条｜新增 ${(stats.bytes / 1048576).toFixed(2)} MB`);
  console.log(`  写回源文件 ${written.length} 个｜失败原因分布：${JSON.stringify(failReasons)}`);
}

main().catch((e) => {
  console.error(`[失败] ${errorText(e)}`);
  process.exitCode = 1;
});
