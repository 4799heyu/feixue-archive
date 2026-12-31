/**
 * 飞雪档案 · 在线看板数据端点（Cloudflare Worker + KV）
 *
 * 路由：
 *   GET  /online  公开只读，返回最近一次 dashboard JSON，强制 no-store
 *   POST /push    写入端，必须带 Authorization: Bearer <PUSH_SECRET>
 *   OPTIONS *     预检
 *
 * 设计约束：
 *   - 写入端密钥只存在于 Worker Secret（PUSH_SECRET）与服务器 /etc/feixue/env
 *   - 读接口绝不回显密钥、Cookie、服务器地址等敏感信息，只返回 KV 里的 dashboard
 *   - KV 免费额度写 1000 次/天，服务器按“状态切换立即推 + 3~5 分钟心跳”控制写入频次
 */

const KV_KEY = 'dashboard';
const MAX_BODY = 262144; // 256 KiB，dashboard 实测约 1~40 KB，留足余量

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type',
  'access-control-max-age': '86400',
};

const READ_HEADERS = {
  ...CORS,
  'content-type': 'application/json; charset=utf-8',
  // 前端每 15s 轮询，必须在浏览器与 CDN 两侧都禁止缓存
  'cache-control': 'no-store, no-cache, must-revalidate, max-age=0',
  'cdn-cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

function json(body, status = 200, headers = READ_HEADERS) {
  return new Response(JSON.stringify(body), { status, headers });
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function handleRead(env) {
  const raw = await env.ONLINE_KV.get(KV_KEY);
  if (!raw) {
    return json({ ok: false, error: 'no_data', message: '云端还没有收到数据' }, 200);
  }
  // 原样返回，绝不拼接任何服务器信息
  return new Response(raw, { status: 200, headers: READ_HEADERS });
}

async function handlePush(request, env) {
  const auth = request.headers.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const secret = (env.PUSH_SECRET || '').trim();
  if (!secret) {
    return json({ ok: false, error: 'server_not_configured' }, 503);
  }
  if (!token || !safeEqual(token, secret)) {
    return json({ ok: false, error: 'unauthorized' }, 401);
  }

  const body = await request.text();
  if (!body) return json({ ok: false, error: 'empty_body' }, 400);
  if (body.length > MAX_BODY) return json({ ok: false, error: 'too_large' }, 413);

  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return json({ ok: false, error: 'invalid_json' }, 400);
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.users)) {
    return json({ ok: false, error: 'invalid_dashboard' }, 400);
  }

  await env.ONLINE_KV.put(KV_KEY, body);
  return json({ ok: true, bytes: body.length, savedAt: new Date().toISOString() });
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }
    if (pathname === '/online' && request.method === 'GET') {
      return handleRead(env);
    }
    if (pathname === '/push' && request.method === 'POST') {
      return handlePush(request, env);
    }
    if (pathname === '/' || pathname === '') {
      return json({ ok: true, endpoints: ['GET /online', 'POST /push'] }, 200);
    }
    return json({ ok: false, error: 'not_found' }, 404);
  },
};
