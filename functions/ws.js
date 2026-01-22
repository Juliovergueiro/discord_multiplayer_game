/**
 * Cloudflare Pages Function for WebSocket Multiplayer
 * Handles /ws upgrade requests
 */

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const searchParams = url.searchParams;
  const upgradeHeader = request.headers.get('Upgrade');
  if (!upgradeHeader || upgradeHeader !== 'websocket') {
    return new Response('Expected Upgrade: websocket', { status: 426 });
  }
  const roomId = searchParams.get('roomId') || 'global';
  const userId = searchParams.get('userId');
  if (!userId) {
    return new Response('userId is required', { status: 400 });
  }
  if (env.ROOM_DO && env.ROOM_DO.idFromName) {
    const id = env.ROOM_DO.idFromName(roomId);
    const obj = env.ROOM_DO.get(id);
    return obj.fetch(request);
  }
  const webSocketPair = new WebSocketPair();
  const [client, server] = Object.values(webSocketPair);
  await handleSession(server, roomId, userId);
  return new Response(null, {
    status: 101,
    webSocket: client,
  });
}

// Global state for THIS ISOLATED INSTANCE of the function
// (Warning: Not shared across data centers)
const activeSessions = new Map();

async function handleSession(ws, roomId, userId) {
  ws.accept();

  if (!activeSessions.has(roomId)) {
    activeSessions.set(roomId, new Map());
  }
  const room = activeSessions.get(roomId);

  room.set(userId, { ws, data: { id: userId, username: 'Joining...', lastSeen: Date.now() } });
  broadcastRoom(room);

  ws.addEventListener('message', (event) => {
    try {
      const message = JSON.parse(event.data);

      if (message.type === 'track') {
        const session = room.get(userId);
        if (session) {
          session.data = { ...message.payload, lastSeen: Date.now() };
        }
        broadcastRoom(room);
      }
    } catch (e) {
      console.error('WS Error:', e);
    }
  });

  ws.addEventListener('close', () => {
    room.delete(userId);
    if (room.size === 0) {
      activeSessions.delete(roomId);
    }
    broadcastRoom(room);
  });

  ws.addEventListener('error', () => {
    room.delete(userId);
    broadcastRoom(room);
  });
}

function broadcastRoom(room) {
  const players = Array.from(room.entries())
    .filter(([_, s]) => s.data !== null)
    .map(([id, s]) => ({ id, ...s.data }));
  const payload = JSON.stringify({ type: 'sync', payload: players });
  for (const [id, s] of room.entries()) {
    try {
      s.ws.send(payload);
    } catch (e) {
      room.delete(id);
    }
  }
}
