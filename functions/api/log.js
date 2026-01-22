export async function onRequestPost(context) {
  const { request } = context;

  try {
    const logData = await request.json();
    const { type, message, data, url, timestamp } = logData;
    const time = timestamp ? new Date(timestamp).toLocaleTimeString() : new Date().toLocaleTimeString();

    console.log(`[CLIENT ${type.toUpperCase()}] ${time}: ${message}`);
    if (data) console.log(`    Data: ${JSON.stringify(data)}`);
    if (url) console.log(`    URL: ${url}`);

    return new Response('OK', {
      status: 200,
      headers: { 'Access-Control-Allow-Origin': '*' }
    });
  } catch (error) {
    return new Response('Error', { status: 500 });
  }
}
