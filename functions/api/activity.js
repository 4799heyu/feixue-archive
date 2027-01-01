/**
 * /api/activity —— 「在线足迹」的实时数据通道
 *
 *   GET  公开只读：优先读 KV（服务器每 10 分钟覆盖），回退 GitHub raw
 *   POST 写入端：Authorization: Bearer <PUSH_SECRET>，服务器直接把 status.json 推上来
 *
 * 这样页面数据新鲜度不再依赖「GitHub 推送策略」和「Pages 构建时效」两件事。
 */
// 数据文件放在独立分支 data，main 只保留代码；这样数据提交不会触发 Pages 构建
const RAW = 'https://raw.githubusercontent.com/4799heyu/feixue-archive/data/src/data/status.json';
const KEY = 'activity';
const TZ = 'Asia/Shanghai';

const READ_HEADERS = {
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
  const key = dateKeyOf(person.lastPostAt);
  const todayKey = dateKeyOf(new Date(now).toISOString());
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

function render(status) {
  const now = Date.now();
  const stamps = (status.people || []).map((p) => p.lastCheckedAt).filter(Boolean).sort();
  const lastChecked = stamps.at(-1);
  let lastCheckedText = '暂无';
  if (lastChecked) {
    const p = parts(lastChecked);
    lastCheckedText = `${Number(p.y)}年${Number(p.m)}月${Number(p.d)}日 ${p.H}:${p.M}`;
  }
  return {
    ok: true,
    updatedAt: status.updatedAt || null,
    lastCheckedText,
    people: (status.people || []).map((person) => describe(person, now)),
  };
}

export async function onRequestGet({ env }) {
  let status = null;
  let source = 'kv';
  if (env.ONLINE_KV) {
    const raw = await env.ONLINE_KV.get(KEY);
    if (raw) {
      try {
        status = JSON.parse(raw);
      } catch {
        status = null;
      }
    }
  }
  if (!status) {
    source = 'github-raw';
    try {
      const response = await fetch(RAW, { cf: { cacheTtl: 60, cacheEverything: true } });
      if (!response.ok) throw new Error(`raw ${response.status}`);
      status = await response.json();
    } catch (error) {
      return new Response(JSON.stringify({ ok: false, error: String(error).slice(0, 120) }), {
        status: 502,
        headers: { ...READ_HEADERS, 'cache-control': 'no-store' },
      });
    }
  }
  return new Response(JSON.stringify({ ...render(status), source }), { status: 200, headers: READ_HEADERS });
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function onRequestPost({ request, env }) {
  const auth = request.headers.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const secret = (env.PUSH_SECRET || '').trim();
  if (!secret) return new Response('{"ok":false,"error":"server_not_configured"}', { status: 503 });
  if (!token || !safeEqual(token, secret)) {
    return new Response('{"ok":false,"error":"unauthorized"}', { status: 401 });
  }
  if (!env.ONLINE_KV) return new Response('{"ok":false,"error":"kv_not_bound"}', { status: 503 });

  const text = await request.text();
  if (!text || text.length > 65536) {
    return new Response('{"ok":false,"error":"bad_body"}', { status: 400 });
  }
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    return new Response('{"ok":false,"error":"invalid_json"}', { status: 400 });
  }
  if (!payload || !Array.isArray(payload.people)) {
    return new Response('{"ok":false,"error":"invalid_status"}', { status: 400 });
  }
  await env.ONLINE_KV.put(KEY, text);
  return new Response(JSON.stringify({ ok: true, bytes: text.length }), {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}
