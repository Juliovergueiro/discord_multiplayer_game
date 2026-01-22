export async function onRequestGet(context) {
  const { env } = context;
  
  const config = {
    SUPABASE_URL: env.VITE_SUPABASE_URL || '',
    SUPABASE_ANON_KEY: env.VITE_SUPABASE_ANON_KEY || '',
    DISCORD_CLIENT_ID: env.VITE_DISCORD_CLIENT_ID || ''
  };

  return new Response(JSON.stringify(config), {
    headers: { 
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*'
    }
  });
}
