import { Buffer } from 'node:buffer';

/**
 * 百度贴吧图床原链兜底：
 * 汇总帖大量早期图片来自 imgsa / imgsrc / hiphotos 相册，mangou 未恢复，
 * 但原链本身仍可访问。抓取与专项抢救脚本共用这里的探测逻辑。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// 只处理百度系图床；tiebapic 返回的多是 4KB 占位图，靠体积过滤。
const MIRROR_HOSTS = ['imgsa.baidu.com', 'imgsrc.baidu.com', 'hiphotos.baidu.com'];
export const BAIDU_HOST = /(^|\.)(imgsa|imgsrc|hiphotos|tiebapic|himg|t[0-9])\.baidu\.com$/i;

export const errorText = (error) =>
  [error?.name, error?.message].filter(Boolean).join(' | ') || String(error);

export function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

export function isBaiduSource(url) {
  if (!url || /freep\./i.test(url)) return false;
  return BAIDU_HOST.test(hostOf(url));
}

export function variantsFor(sourceUrl) {
  const list = [sourceUrl];
  const path = sourceUrl.replace(/^https?:\/\/[^/]+/, '');
  for (const host of MIRROR_HOSTS) {
    for (const proto of ['https', 'http']) {
      list.push(`${proto}://${host}${path}`);
    }
  }
  // 早期相册有 pic / abpic 两种目录，互为兜底。
  if (path.includes('/pic/')) list.push(`https://imgsa.baidu.com${path.replace('/pic/', '/abpic/')}`);
  if (path.includes('/abpic/')) list.push(`https://imgsa.baidu.com${path.replace('/abpic/', '/pic/')}`);
  return [...new Set(list)];
}

export async function fetchBaiduBytes(url) {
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
