/**
 * Cloudflare Worker with Durable Objects for Multiplayer RPG
 */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname, searchParams } = url;

    // 1. Handle WebSocket Upgrade via Durable Object
    if (pathname === '/ws') {
      const roomId = searchParams.get('roomId') || 'global';
      const id = env.ROOM_DO.idFromName(roomId);
      const roomObject = env.ROOM_DO.get(id);
      return roomObject.fetch(request);
    }

    // 2. Health Check & CORS Preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Upgrade',
        }
      });
    }

    if (pathname === '/health' || pathname === '/api/health') {
      return new Response(JSON.stringify({
        status: 'ok',
        server: 'cloudflare-worker-durable-objects',
        time: new Date().toISOString()
      }), {
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
      });
    }

    // 3. Proxy Discord Token Exchange
    if (pathname === '/api/token' && request.method === 'POST') {
      try {
        const { code } = await request.json();
        const response = await fetch('https://discord.com/api/oauth2/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id: env.VITE_DISCORD_CLIENT_ID,
            client_secret: env.DISCORD_CLIENT_SECRET,
            grant_type: 'authorization_code',
            code,
          }),
        });
        return new Response(await response.text(), {
          status: response.status,
          headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
        });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500 });
      }
    }

    // 4. Remote Logging
    if (pathname === '/api/log' && request.method === 'POST') {
      return new Response('OK', { status: 200, headers: { 'Access-Control-Allow-Origin': '*' } });
    }

    return new Response("Not Found", { status: 404 });
  },
};

/**
 * Durable Object class to manage room state and WebSocket connections
 */
export class RoomDO {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sessions = new Map(); // ws -> { userId, data }
  }

  async fetch(request) {
    try {
      const url = new URL(request.url);
      const userId = url.searchParams.get('userId');

      if (request.headers.get('Upgrade') !== 'websocket') {
        return new Response('Expected Upgrade: websocket', { status: 426 });
      }

      const [client, server] = Object.values(new WebSocketPair());

      await this.handleSession(server, userId);

      return new Response(null, {
        status: 101,
        webSocket: client,
      });
    } catch (e) {
      return new Response(JSON.stringify({ error: e.message, stack: e.stack }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  }

  async handleSession(ws, userId) {
    try {
      ws.accept();

      console.log(`[RoomDO] User ${userId} connecting to room ${this.state.id.toString()}`);

      // Track session with initial empty data so they appear immediately
      this.sessions.set(ws, { userId, data: { id: userId, username: 'Joining...', lastSeen: Date.now() } });

      // Immediate broadcast to show the new player
      this.broadcast();

      ws.addEventListener('message', async (event) => {
        try {
          const message = JSON.parse(event.data);

          if (message.type === 'track') {
            // Update user data in this session
            const session = this.sessions.get(ws);
            if (session) {
              session.data = { ...message.payload, lastSeen: Date.now() };
            }

            // Broadcast to everyone in THIS ROOM
            this.broadcast();
          }
        } catch (e) {
          console.error('DO WS Message Error:', e);
        }
      });

      const closeHandler = () => {
        this.sessions.delete(ws);
        this.broadcast();
      };

      ws.addEventListener('close', closeHandler);
      ws.addEventListener('error', closeHandler);
    } catch (e) {
      console.error('DO handleSession Error:', e);
    }
  }

  broadcast() {
    const players = Array.from(this.sessions.values())
      .filter(s => s.data !== null)
      .map(s => ({ id: s.userId, ...s.data }));

    const broadcastData = JSON.stringify({
      type: 'sync',
      payload: players
    });

    for (const [ws, _] of this.sessions) {
      try {
        ws.send(broadcastData);
      } catch (e) {
        this.sessions.delete(ws);
      }
    }
  }
}
