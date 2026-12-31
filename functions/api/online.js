/**
 * GET /api/online —— 公开只读，返回 KV 中的 dashboard，强制 no-store。
 * 同域部署：服务器与读者都不依赖被 DNS 污染的 *.workers.dev。
 */
const KEY = 'dashboard';

const HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store, no-cache, must-revalidate, max-age=0',
  'cdn-cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'access-control-allow-origin': '*',
};

export async function onRequestGet({ env }) {
  const raw = env.ONLINE_KV ? await env.ONLINE_KV.get(KEY) : null;
  if (!raw) {
    return new Response(JSON.stringify({ ok: false, error: 'no_data', message: '云端还没有收到数据' }), {
      status: 200,
      headers: HEADERS,
    });
  }
  return new Response(raw, { status: 200, headers: HEADERS });
}
