import { DiscordSDK, patchUrlMappings } from "@discord/embedded-app-sdk";

// Multiplayer State
let otherPlayers = {};
let ws = null;
let currentUserId = null;
let currentRoomId = null;

// Remote Logger for Discord Debugging
const remoteLog = (type, message, data = null) => {
  const time = new Date().toLocaleTimeString();
  const logMsg = `[${time}] ${type.toUpperCase()}: ${message}`;

  // 1. Log to On-Screen Console
  const debugEl = document.getElementById('debug-log');
  if (debugEl) {
    const entry = document.createElement('div');
    entry.style.color = type === 'error' ? '#ff4444' : (type === 'warn' ? '#ffaa00' : '#00ff00');
    entry.textContent = logMsg + (data ? ' ' + JSON.stringify(data) : '');
    debugEl.appendChild(entry);
    debugEl.scrollTop = debugEl.scrollHeight;
  }

  // 2. Log to Browser Console
  console.log(logMsg, data || '');

  // 3. Log to Server
  try {
    const logData = {
      type,
      message,
      data,
      url: window.location.href,
      ua: navigator.userAgent,
      timestamp: new Date().toISOString()
    };
    fetch('/api/log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(logData)
    }).catch(() => {});
  } catch (e) {}
};

try {
  console.log('MAIN.JS LOADED (v2.0.0-native-ws)');
  remoteLog('info', 'Script Execution Started (Native WebSocket Mode)');

  const getViteConfig = () => {
    if (import.meta.env && import.meta.env.VITE_DISCORD_CLIENT_ID) {
      return {
        DISCORD_CLIENT_ID: import.meta.env.VITE_DISCORD_CLIENT_ID
      };
    }
    return window.APP_CONFIG || {};
  };

  const config = getViteConfig();
  const clientId = config.DISCORD_CLIENT_ID || "1459943281503764521";
  const queryParams = new URLSearchParams(window.location.search);
  const isEmbedded = queryParams.has('frame_id') || window.location.host.includes('discordsays.com');

  let discordSdk;

  async function setupDiscord() {
    const statusEl = document.getElementById('status');
    const mpStatusEl = document.getElementById('mp-status');

    // 1. Check Health of BOTH Backends
    try {
      const pagesHealth = await fetch('/api/health').then(r => r.json());
      remoteLog('info', 'Pages Health Check', pagesHealth);
    } catch (e) {
      remoteLog('warn', 'Pages Health Check Failed', e.message);
    }

    // Skip Worker health check when embedded in Discord due to CSP restrictions
    if (!isEmbedded) {
      try {
        const workerHealth = await fetch('https://rpg-game-discord.julio-avergueiro.workers.dev/health').then(r => r.json());
        remoteLog('info', 'Worker Health Check', workerHealth);
      } catch (e) {
        remoteLog('error', 'Worker Health Check Failed', e.message);
      }
    } else {
      remoteLog('info', 'Worker Health Check Skipped (Discord CSP)');
    }

    try {
      if (window.self !== window.top) {
        remoteLog('info', 'Initializing Discord SDK...');
        discordSdk = new DiscordSDK(clientId);
        await discordSdk.ready();
        remoteLog('info', 'Discord SDK ready');

        statusEl.textContent = 'Authorizing...';
        const { code } = await discordSdk.commands.authorize({
          client_id: clientId,
          response_type: "code",
          state: "",
          prompt: "none",
          scope: ["identify", "guilds"],
        });

        statusEl.textContent = 'Authenticating...';
        const response = await fetch("/api/token", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code }),
        });
        const data = await response.json();
        const { access_token } = data;

        const auth = await discordSdk.commands.authenticate({ access_token });
        remoteLog('info', 'Authenticated successfully', { username: auth.user.username });

        currentUserId = auth.user.id;
        player.username = auth.user.username;
        player.id = auth.user.id;

        // Use instanceId for the room, or fallback to channelId if available
        // This ensures everyone in the same Discord session is in the same room
        let roomId = discordSdk.instanceId || queryParams.get('instance_id') || 'discord-global';

        // Don't truncate or split the ID, use it as is for maximum uniqueness
        currentRoomId = `room-${roomId}`;

        remoteLog('info', 'Room ID Generated', { roomId: currentRoomId, instanceId: discordSdk.instanceId });

        const userInfo = document.getElementById('user-info');
        const avatarUrl = auth.user.avatar
          ? `https://cdn.discordapp.com/avatars/${auth.user.id}/${auth.user.avatar}.png`
          : `https://cdn.discordapp.com/embed/avatars/${auth.user.discriminator % 5}.png`;

        userInfo.innerHTML = `
          <img src="${avatarUrl}" alt="Avatar">
          <span>${auth.user.username}</span>
        `;
      } else {
        statusEl.textContent = 'Running in browser (No SDK)';
        currentUserId = 'browser-' + Math.random().toString(36).substr(2, 9);
        const urlParams = new URLSearchParams(window.location.search);
        player.username = urlParams.get('name') ? `Browser (${urlParams.get('name')})` : 'Browser User';
        player.id = currentUserId;
        currentRoomId = 'browser-global';
      }

      initMultiplayer(currentRoomId);
      statusEl.textContent = '';
      return true;
    } catch (error) {
      remoteLog('error', 'setupDiscord failed', error.message);
      statusEl.textContent = `Error: ${error.message}`;
      return null;
    }
  }

  function initMultiplayer(roomId) {
    remoteLog('info', `initMultiplayer called for room: ${roomId}`);
    if (!currentUserId) {
      remoteLog('warn', 'initMultiplayer aborted: currentUserId is null');
      return;
    }

    const mpStatusEl = document.getElementById('mp-status');
    const roomDisplayId = roomId.replace('room-', '').substring(0, 10);
    const userDisplayId = currentUserId.substring(0, 5);

    // Determine WS URL
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const host = window.location.host;
    const isCloudflarePages = host.includes('pages.dev');

    // Use the dedicated Worker URL for the WebSocket.
    // Pages Functions (the default host) are isolated by data center and won't sync players correctly.
    const DURABLE_WORKER_URL = 'rpg-game-discord.julio-avergueiro.workers.dev';

    // Check if we are running locally or want to override
    const workerOverride = queryParams.get('worker');
    const isLocal = host.includes('localhost') || host.includes('127.0.0.1');

    let workerHost;
    let backendSource;

    // In Discord iframe, use same-origin to satisfy CSP (connect-src)
    if (host.includes('discordsays.com')) {
      workerHost = host;
      backendSource = 'Discord-Origin';
    } else if (isLocal) {
      workerHost = host;
      backendSource = 'Local';
    } else if (workerOverride) {
      workerHost = workerOverride;
      backendSource = 'Manual';
    } else {
      workerHost = DURABLE_WORKER_URL;
      backendSource = 'Worker';
    }

    // Allow overriding the WS URL via query param for tunnels
    const wsUrlOverride = queryParams.get('ws');
    let wsUrl;
    if (wsUrlOverride) {
      wsUrl = wsUrlOverride.startsWith('ws') ? wsUrlOverride : `${protocol}//${wsUrlOverride}/ws`;
      backendSource = 'Tunnel';
    } else {
      wsUrl = `${protocol}//${workerHost}/ws`;
    }

    // Always ensure query params are attached to the FINAL wsUrl
    if (!wsUrl.includes('roomId=')) {
      const separator = wsUrl.includes('?') ? '&' : '?';
      wsUrl += `${separator}roomId=${encodeURIComponent(roomId)}&userId=${encodeURIComponent(currentUserId)}`;
    }

    if (mpStatusEl) {
      mpStatusEl.textContent = `Connecting... | Room: ${roomDisplayId} | ID: ${userDisplayId} | Srv: ${backendSource}`;
      mpStatusEl.style.color = '#ffff00';
    }

    remoteLog('info', 'WebSocket Connection Attempt', {
      protocol,
      host,
      workerHost,
      backendSource,
      isCloudflarePages,
      wsUrl,
      override: !!wsUrlOverride,
      location: window.location.href
    });

    if (ws) {
      ws.close();
    }

    try {
      ws = new WebSocket(wsUrl);
    } catch (e) {
      remoteLog('error', 'Failed to create WebSocket instance', e.message);
      return;
    }

    ws.onopen = () => {
      remoteLog('info', 'WebSocket Connected');
      if (mpStatusEl) {
        mpStatusEl.textContent = `Online | Room: ${roomDisplayId} | ID: ${userDisplayId} | Srv: ${backendSource}`;
        mpStatusEl.style.color = '#4ade80';
      }
      // Send initial position immediately on connect
      syncPosition();
    };

    ws.onmessage = (event) => {
      try {
        const message = JSON.parse(event.data);
        if (message.type === 'sync') {
          const players = message.payload;
          otherPlayers = {};
          players.forEach(p => {
            if (p.id !== currentUserId) {
              otherPlayers[p.id] = p;
            }
          });

          const playerCount = Object.keys(otherPlayers).length + 1;
          if (mpStatusEl) {
            mpStatusEl.textContent = `Online (${playerCount}P) | Room: ${roomDisplayId} | ID: ${userDisplayId} | Srv: ${backendSource}`;
          }
          draw();
        }
      } catch (e) {
        remoteLog('error', 'WS Message Parse Error', e.message);
      }
    };

    ws.onclose = (event) => {
      remoteLog('warn', `WebSocket Disconnected: Code=${event.code}, Reason=${event.reason}`);
      if (mpStatusEl) {
        mpStatusEl.textContent = `Offline (${event.code}) | Room: ${roomDisplayId} | ID: ${userDisplayId}`;
        mpStatusEl.style.color = '#ff4444';
      }

      // Reconnect after 3 seconds
      setTimeout(() => initMultiplayer(roomId), 3000);
    };

    ws.onerror = (err) => {
      remoteLog('error', 'WebSocket Error', {
        readyState: ws.readyState,
        url: ws.url
      });
      if (mpStatusEl) {
        mpStatusEl.textContent = `Err | Room: ${roomDisplayId} | ID: ${userDisplayId}`;
        mpStatusEl.style.color = '#ff4444';
      }
    };
  }

  function syncPosition() {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        type: 'track',
        payload: {
          x: player.x,
          y: player.y,
          username: player.username || 'Unknown',
          color: player.color,
          id: currentUserId
        }
      }));
    }
  }

  const container = document.getElementById('game-container');
  const canvas = document.getElementById('game-canvas');
  const ctx = canvas.getContext('2d');
  const ROWS = 20;
  const COLS = 20;

  function resizeCanvas() {
    // Get the actual size of the container (excluding sidebars)
    const rect = container.getBoundingClientRect();
    canvas.width = rect.width;
    canvas.height = rect.height;
    draw();
  }

  window.addEventListener('resize', resizeCanvas);
  // Initial resize
  setTimeout(resizeCanvas, 100); // Small delay to ensure layout is ready

  const player = { x: 1, y: 1, color: '#7289da' };
  const goal = { x: 5, y: 5, color: '#faa61a' };

  function draw() {
    if (!canvas.width || !canvas.height) return;

    const cellWidth = canvas.width / COLS;
    const cellHeight = canvas.height / ROWS;

    // Force high contrast for debugging
    ctx.fillStyle = '#f3f4f6'; // Grid bg-gray-100
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // Grid lines - Using a very dark gray to ensure visibility
    ctx.strokeStyle = '#374151'; // Gray-700 (Very dark)
    ctx.lineWidth = 2; // Thicker lines

    ctx.beginPath();
    for (let i = 0; i <= COLS; i++) {
      ctx.moveTo(i * cellWidth, 0);
      ctx.lineTo(i * cellWidth, canvas.height);
    }
    for (let i = 0; i <= ROWS; i++) {
      ctx.moveTo(0, i * cellHeight);
      ctx.lineTo(canvas.width, i * cellHeight);
    }
    ctx.stroke();

    ctx.lineWidth = 1; // Reset to default

    // Goal
    ctx.fillStyle = goal.color;
    ctx.fillRect(goal.x * cellWidth + 4, goal.y * cellHeight + 4, cellWidth - 8, cellHeight - 8);

    // Other Players
    Object.values(otherPlayers).forEach(p => {
      if (p.id === currentUserId) return; // Skip local player
      ctx.fillStyle = p.color || '#ff0000';
      ctx.fillRect(p.x * cellWidth + 6, p.y * cellHeight + 6, cellWidth - 12, cellHeight - 12);

      // Draw username
      ctx.fillStyle = 'black';
      ctx.font = '10px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(p.username, p.x * cellWidth + cellWidth / 2, p.y * cellHeight - 5);
    });

    // Local Player
    ctx.fillStyle = player.color;
    ctx.fillRect(player.x * cellWidth + 4, player.y * cellHeight + 4, cellWidth - 8, cellHeight - 8);

    // Local username
    ctx.fillStyle = 'black';
    ctx.font = 'bold 10px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(player.username || 'You', player.x * cellWidth + cellWidth / 2, player.y * cellHeight - 5);

    if (player.x === goal.x && player.y === goal.y) {
      ctx.fillStyle = 'white';
      ctx.font = '30px Arial';
      ctx.textAlign = 'center';
      ctx.fillText('You Found the Loot!', canvas.width / 2, canvas.height / 2);
    }
  }

  function movePlayer(dx, dy) {
    const newX = player.x + dx;
    const newY = player.y + dy;
    if (newX >= 0 && newX < COLS && newY >= 0 && newY < ROWS) {
      player.x = newX;
      player.y = newY;
      draw();
      syncPosition(); // Notify others
    }
  }

  window.addEventListener('keydown', (e) => {
    switch (e.key) {
      case 'ArrowUp': movePlayer(0, -1); break;
      case 'ArrowDown': movePlayer(0, 1); break;
      case 'ArrowLeft': movePlayer(-1, 0); break;
      case 'ArrowRight': movePlayer(1, 0); break;
    }
  });

  canvas.addEventListener('mousedown', (e) => {
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;

    const cellWidth = canvas.width / COLS;
    const cellHeight = canvas.height / ROWS;

    const targetX = Math.floor(x / cellWidth);
    const targetY = Math.floor(y / cellHeight);

    // Move player directly to clicked cell
    if (targetX >= 0 && targetX < COLS && targetY >= 0 && targetY < ROWS) {
      player.x = targetX;
      player.y = targetY;
      draw();
      syncPosition();
    }
  });

  // Initialize
  setupDiscord().then(() => {
    remoteLog('info', 'setupDiscord finished');
    draw();
  });

} catch (globalError) {
  remoteLog('critical', 'Global Script Error', globalError.message);
}
