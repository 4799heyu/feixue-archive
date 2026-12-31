/**
 * POST /api/push —— 写入端，必须带 Authorization: Bearer <PUSH_SECRET>
 * 只接受 dashboard JSON；不做任何回显式日志，避免泄露密钥。
 */
const KEY = 'dashboard';
const MAX_BODY = 262144;

const HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store, no-cache, must-revalidate, max-age=0',
  'cdn-cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'access-control-allow-origin': '*',
};

const fail = (error, status) => new Response(JSON.stringify({ ok: false, error }), { status, headers: HEADERS });

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function onRequestPost({ request, env }) {
  const auth = request.headers.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const secret = (env.PUSH_SECRET || '').trim();
  if (!secret) return fail('server_not_configured', 503);
  if (!token || !safeEqual(token, secret)) return fail('unauthorized', 401);
  if (!env.ONLINE_KV) return fail('kv_not_bound', 503);

  const text = await request.text();
  if (!text) return fail('empty_body', 400);
  if (text.length > MAX_BODY) return fail('too_large', 413);
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    return fail('invalid_json', 400);
  }
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.users)) {
    return fail('invalid_dashboard', 400);
  }

  await env.ONLINE_KV.put(KEY, text);
  return new Response(JSON.stringify({ ok: true, bytes: text.length, savedAt: new Date().toISOString() }), {
    status: 200,
    headers: HEADERS,
  });
}
