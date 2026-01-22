export async function onRequestGet(context) {
  return new Response(JSON.stringify({
    status: 'ok',
    server: 'cloudflare-pages-function',
    time: new Date().toISOString()
  }), {
    headers: { 'Content-Type': 'application/json' }
  });
}
