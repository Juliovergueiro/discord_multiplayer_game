import express from 'express';
import dotenv from 'dotenv';
import fetch from 'node-fetch';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import { WebSocketServer } from 'ws';
import { createServer } from 'http';

dotenv.config();

const app = express();
const server = createServer(app);
const wss = new WebSocketServer({
  server,
  path: '/ws',
  handleProtocols: (protocols, request) => {
    return protocols[0];
  },
  verifyClient: (info, done) => {
    const host = info.req.headers['host'];
    const origin = info.req.headers['origin'];
    const forwardedFor = info.req.headers['x-forwarded-for'];
    console.log(`[WS Handshake] Host: ${host}, Origin: ${origin}, Client: ${forwardedFor}`);
    done(true);
  }
});
const port = process.env.PORT || 3000;

// Game State Management
const rooms = new Map(); // roomId -> Map(userId -> userData)

wss.on('connection', (ws, req) => {
  const params = new URLSearchParams(req.url.split('?')[1]);
  const roomId = params.get('roomId') || 'global';
  const userId = params.get('userId');

  console.log(`[WS] New connection: Room=${roomId}, User=${userId}`);

  if (!userId) {
    ws.close(1008, 'userId is required');
    return;
  }

  // Join Room
  if (!rooms.has(roomId)) {
    console.log(`[WS] Creating new room: ${roomId}`);
    rooms.set(roomId, new Map());
  }
  const room = rooms.get(roomId);

  // Store socket on the user data for broadcasting
  ws.userId = userId;
  ws.roomId = roomId;

  ws.on('message', (data) => {
    try {
      const message = JSON.parse(data);

      if (message.type === 'track') {
        // Update user state in room
        room.set(userId, {
          ...message.payload,
          lastSeen: Date.now()
        });

        // Broadcast to everyone in the room
        const broadcastData = JSON.stringify({
          type: 'sync',
          payload: Array.from(room.entries()).map(([id, data]) => ({ id, ...data }))
        });

        wss.clients.forEach(client => {
          if (client.roomId === roomId && client.readyState === 1) {
            client.send(broadcastData);
          }
        });
      }
    } catch (e) {
      console.error('[WS] Error parsing message:', e);
    }
  });

  ws.on('error', (err) => {
    console.error(`[WS] Socket error for User=${userId}:`, err);
  });

  ws.on('close', (code, reason) => {
    console.log(`[WS] Connection closed: User=${userId}, Code=${code}, Reason=${reason}`);
    if (room) {
      room.delete(userId);
      // Broadcast update after leave
      const broadcastData = JSON.stringify({
        type: 'sync',
        payload: Array.from(room.entries()).map(([id, data]) => ({ id, ...data }))
      });
      wss.clients.forEach(client => {
        if (client.roomId === roomId && client.readyState === 1) {
          client.send(broadcastData);
        }
      });
    }
  });
});

// Immediate logging for every single request
app.use((req, res, next) => {
  const isDiscord = req.headers['user-agent']?.includes('Discord') || req.headers['x-discord-locale'];
  const host = req.headers['x-forwarded-host'] || req.headers['host'];
  console.log(`>>> [${isDiscord ? 'DISCORD' : 'EXTERNAL'}] ${req.method} ${req.url} (Host: ${host})`);
  if (isDiscord) {
    console.log(`    Headers: ${JSON.stringify(req.headers, null, 2)}`);
  }
  next();
});

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

app.use(express.json());

// Middleware to skip ngrok/localtunnel/zrok browser warnings and set security headers
app.use((req, res, next) => {
  res.setHeader('ngrok-skip-browser-warning', 'true');
  res.setHeader('Bypass-Tunnel-Reminder', 'true');
  res.setHeader('skip_zrok_interstitial', 'true');
  res.setHeader('Access-Control-Allow-Origin', '*');

  // AGGRESSIVE CSP FOR DEBUGGING - Allows any https tunnel and WebSockets
  res.setHeader('Content-Security-Policy', "default-src * 'unsafe-inline' 'unsafe-eval' data: blob:; connect-src * 'unsafe-inline' ws: wss:; img-src * data: blob:; frame-ancestors *;");
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.removeHeader('X-Frame-Options');

  // Disable cache for debugging
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  next();
});

// Health check route
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    server: 'express-native-ws',
    version: '2.0.0',
    time: new Date().toISOString(),
    headers: req.headers,
    rooms: Array.from(rooms.keys())
  });
});

// Serve static files from the project root
app.use('/client', express.static(path.join(__dirname, '../client')));

// Proxy endpoint for token exchange
app.post('/api/token', async (req, res) => {
  const { code } = req.body;

  if (!code) {
    return res.status(400).json({ error: 'No code provided' });
  }

  try {
    const response = await fetch('https://discord.com/api/oauth2/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        client_id: process.env.VITE_DISCORD_CLIENT_ID,
        client_secret: process.env.DISCORD_CLIENT_SECRET,
        grant_type: 'authorization_code',
        code: code,
      }),
    });

    const data = await response.json();

    if (data.error) {
      return res.status(400).json(data);
    }

    res.json({ access_token: data.access_token });
  } catch (error) {
    console.error('Error fetching token:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Remote logging endpoint
app.post('/api/log', (req, res) => {
  const { type, message, data, url, timestamp } = req.body;
  const time = timestamp ? new Date(timestamp).toLocaleTimeString() : new Date().toLocaleTimeString();

  const color = type === 'error' ? '\x1b[31m' : type === 'warn' ? '\x1b[33m' : '\x1b[36m';
  const reset = '\x1b[0m';

  console.log(`${color}[CLIENT ${type.toUpperCase()}] ${time}: ${message}${reset}`);
  if (data) console.log(`    Data: ${JSON.stringify(data, null, 2)}`);
  if (url) console.log(`    URL: ${url}`);

  res.sendStatus(200);
});

// Config endpoint fallback
app.get('/api/config', (req, res) => {
  res.json({
    DISCORD_CLIENT_ID: process.env.VITE_DISCORD_CLIENT_ID || ''
  });
});

// Catch-all route to serve index.html with injected config
app.get('*', (req, res) => {
  console.log(`[ROUTE] Catch-all hit for URL: ${req.url}`);

  if (req.url.includes('.') && !req.url.endsWith('.html')) {
    return res.status(404).send('File not found');
  }

  try {
    const indexPath = path.join(__dirname, '../index.html');
    let html = fs.readFileSync(indexPath, 'utf8');

    const config = {
      DISCORD_CLIENT_ID: process.env.VITE_DISCORD_CLIENT_ID || ''
    };

    console.log(`Serving index.html with config. ClientID: ${config.DISCORD_CLIENT_ID ? 'PRESENT' : 'MISSING'}`);

    // Inject config before the first script tag
    const configScript = `
    <script id="app-config">
      window.APP_CONFIG = ${JSON.stringify(config)};
      console.log('APP_CONFIG injected:', { clientId: window.APP_CONFIG.DISCORD_CLIENT_ID ? 'present' : 'missing' });
    </script>
    `;

    // Insert after <head> or before first <script>
    if (html.includes('<head>')) {
      html = html.replace('<head>', '<head>' + configScript);
    } else {
      html = html.replace('<script', configScript + '<script');
    }

    res.send(html);
  } catch (err) {
    console.error('Error serving index.html:', err);
    res.status(500).send('Internal Server Error');
  }
});

server.listen(port, () => {
  console.log(`Server running at http://localhost:${port}`);
});

process.on('uncaughtException', (err) => {
  console.error('!!! UNCAUGHT EXCEPTION:', err);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('!!! UNHANDLED REJECTION:', reason);
});
