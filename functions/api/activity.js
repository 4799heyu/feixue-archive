/**
 * GET /api/activity —— 运行时返回「在线足迹」的最新动态摘要。
 *
 * 背景：/activity/ 原先在构建时把 src/data/status.json 打包进 HTML，
 * 一旦 Pages 构建排队/卡住，页面就停在旧的「最近观测」。
 * 这里改为运行时从 GitHub raw 取数据并直接给出成品文案，
 * 前端只做 textContent 替换，构建是否及时不再影响数据新鲜度。
 */
const RAW = 'https://raw.githubusercontent.com/4799heyu/feixue-archive/main/src/data/status.json';
const TZ = 'Asia/Shanghai';

const HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'public, max-age=60, stale-while-revalidate=300',
  'access-control-allow-origin': '*',
};

function parts(iso) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(iso));
  const get = (type) => fmt.find((p) => p.type === type)?.value ?? '00';
  return { y: get('year'), m: get('month'), d: get('day'), H: get('hour'), M: get('minute') };
}

const dateKeyOf = (iso) => {
  const p = parts(iso);
  return `${p.y}-${p.m}-${p.d}`;
};

function relative(iso, now) {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60000));
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months} 个月前`;
  return `${Math.floor(months / 12)} 年前`;
}

function describe(person, now) {
  if (!person.lastPostAt) {
    return { id: person.id, primary: '暂无记录', secondary: '还没有抓到发博记录', href: null };
  }
  const nowIso = new Date(now).toISOString();
  const key = dateKeyOf(person.lastPostAt);
  const todayKey = dateKeyOf(nowIso);
  const yesterdayKey = dateKeyOf(new Date(now - 86400000).toISOString());
  const p = parts(person.lastPostAt);
  const day = key === todayKey ? '今天' : key === yesterdayKey ? '昨天' : '';
  const prefix = day || `${Number(p.m)}月${Number(p.d)}日`;
  return {
    id: person.id,
    primary: `${prefix} ${p.H}:${p.M} 发博`,
    secondary: `${relative(person.lastPostAt, now)} · 已存档 ${person.postCount} 条微博`,
    href: person.latestPostUrl || null,
  };
}

export async function onRequestGet({ request }) {
  const cache = caches.default;
  const cacheKey = new Request(new URL(request.url).origin + '/api/activity?v=1');
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  let status;
  try {
    const response = await fetch(RAW, { cf: { cacheTtl: 60, cacheEverything: true } });
    if (!response.ok) throw new Error(`raw ${response.status}`);
    status = await response.json();
  } catch (error) {
    return new Response(JSON.stringify({ ok: false, error: String(error).slice(0, 120) }), {
      status: 502,
      headers: { ...HEADERS, 'cache-control': 'no-store' },
    });
  }

  const now = Date.now();
  const people = (status.people || []).map((person) => describe(person, now));
  const stamps = (status.people || [])
    .map((person) => person.lastCheckedAt)
    .filter(Boolean)
    .sort();
  const lastChecked = stamps.at(-1);
  let lastCheckedText = '暂无';
  if (lastChecked) {
    const p = parts(lastChecked);
    lastCheckedText = `${Number(p.y)}年${Number(p.m)}月${Number(p.d)}日 ${p.H}:${p.M}`;
  }

  const response = new Response(
    JSON.stringify({ ok: true, source: 'github-raw', updatedAt: status.updatedAt || null, lastCheckedText, people }),
    { status: 200, headers: HEADERS },
  );
  await cache.put(cacheKey, response.clone());
  return response;
}
