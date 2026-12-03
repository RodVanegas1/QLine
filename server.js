const express = require('express');
const http = require('http');
const https = require('https');
const selfsigned = require('selfsigned');
const path = require('path');
const os = require('os');
const fs = require('fs');
const QRCode = require('qrcode');
const { Server } = require('socket.io');
const webpush = require('web-push');

const PORT = parseInt(process.env.PORT || '3000', 10);
const TLS_PORT = parseInt(process.env.TLS_PORT || '3443', 10);
// Base pública para el QR (IP LAN del PC anfitrión). Si no se define, se usa el host de la petición.
const PUBLIC_BASE = String(process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');

const app = express();
app.set('trust proxy', 1);
const httpServer = http.createServer(app);
const io = new Server({ cors: { origin: '*' } });
io.attach(httpServer);

// HTTPS con certificado autofirmado: los navegadores móviles exigen contexto
// seguro para push del sistema, service workers y wake-lock. El cliente acepta
// el aviso una vez ("Avanzado → continuar") y todo funciona en LAN sin internet.
const CERT_FILE = path.join(__dirname, 'data', 'tls.json');
async function getCert() {
  try {
    if (fs.existsSync(CERT_FILE)) {
      const c = JSON.parse(fs.readFileSync(CERT_FILE, 'utf8'));
      if (c && c.private && c.cert) return { key: c.private, cert: c.cert };
    }
  } catch {}
  const sans = [{ type: 7, ip: '127.0.0.1' }, { type: 2, value: 'localhost' }];
  for (const n of lanIps()) sans.push({ type: 7, ip: n.ip });
  if (PUBLIC_BASE) {
    try { const u = new URL(PUBLIC_BASE); if (u.hostname) sans.push({ type: 7, ip: u.hostname }); } catch {}
  }
  const pems = await selfsigned.generate([{ name: 'commonName', value: 'qline' }], {
    keySize: 2048, days: 825, algorithm: 'sha256',
    extensions: [{ name: 'subjectAltName', altNames: sans }],
  });
  try {
    fs.mkdirSync(path.dirname(CERT_FILE), { recursive: true });
    fs.writeFileSync(CERT_FILE, JSON.stringify({ private: pems.private, cert: pems.cert }));
  } catch {}
  return { key: pems.private, cert: pems.cert };
}
let httpsServer = null;
(async () => {
  try {
    httpsServer = https.createServer(await getCert(), app);
    io.attach(httpsServer);
    httpsServer.listen(TLS_PORT, '0.0.0.0', () => {
      console.log(`[qline] https en 0.0.0.0:${TLS_PORT} (QR y teléfonos)`);
    });
    console.log('[qline] https listo');
  } catch (e) {
    console.log('[qline] https no disponible: ' + e.message);
  }
})();
const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY || '';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:qline@local';
if (VAPID_PUBLIC && VAPID_PRIVATE) {
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE);
  console.log('[qline] web-push activado');
} else {
  console.log('[qline] web-push DESACTIVADO (faltan VAPID keys)');
}

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ---------- Estado en memoria (suficiente para local; se reinicia con el contenedor) ----------
const state = {
  tokens: 500,            // saldo local compartido; un token por turno nuevo
  nextNumber: 1,          // próximo número a asignar
  currentNumber: 0,       // número en atención (0 = nadie aún)
  tickets: [],            // { number, name, status: 'waiting'|'serving'|'done'|'skipped', createdAt, startedAt, finishedAt, durationSec }
  started: false,
  pushSubs: {},           // ticketNumber -> suscripción web-push
};

// Persistencia en disco: el estado sobrevive reinicios del contenedor/PC.
// Así el cronómetro y la fila NO se reinician solos "de repente".
const DATA_FILE = path.join(__dirname, 'data', 'state.json');
function saveState() {
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify(state));
  } catch {}
}
function loadState() {
  try {
    if (!fs.existsSync(DATA_FILE)) return;
    const s = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    if (s && Array.isArray(s.tickets)) {
      state.nextNumber = Number(s.nextNumber) || 1;
      state.currentNumber = Number(s.currentNumber) || 0;
      if (Number.isSafeInteger(s.tokens) && s.tokens >= 0) state.tokens = s.tokens;
      state.tickets = s.tickets;
      state.started = !!s.started;
      if (s.pushSubs && typeof s.pushSubs === 'object') state.pushSubs = s.pushSubs;
      console.log(`[qline] estado recuperado: ${state.tickets.length} tickets, actual #${state.currentNumber}`);
    }
  } catch (e) {
    console.log('[qline] no se pudo recuperar estado previo, se inicia vacío');
  }
}

const AVG_DEFAULT_SEC = 120;
const AVG_WINDOW = 10;

function finishedDurations() {
  return state.tickets
    .filter(t => (t.status === 'done' || t.status === 'skipped') && typeof t.durationSec === 'number')
    .slice(-AVG_WINDOW)
    .map(t => t.durationSec);
}

function avgServiceSec() {
  const d = finishedDurations();
  if (!d.length) return AVG_DEFAULT_SEC;
  const sum = d.reduce((a, b) => a + b, 0);
  return Math.max(15, Math.round(sum / d.length));
}

function servingTicket() {
  return state.tickets.find(t => t.number === state.currentNumber && t.status === 'serving') || null;
}

function waitingList() {
  return state.tickets.filter(t => t.status === 'waiting').sort((a, b) => a.number - b.number);
}

function elapsedCurrentSec() {
  const s = servingTicket();
  if (!s || !s.startedAt) return 0;
  return Math.floor((Date.now() - s.startedAt) / 1000);
}

// Vista pública: SIN nombres de otros (privacidad). Solo conteos y tiempos.
function publicState(forTicketNumber = null) {
  const serving = servingTicket();
  const waiting = waitingList();
  const avg = avgServiceSec();
  const elapsed = elapsedCurrentSec();
  const remainingCurrent = serving ? Math.max(0, avg - elapsed) : 0;

  let mine = null;
  if (forTicketNumber != null) {
    const t = state.tickets.find(x => x.number === Number(forTicketNumber));
    if (t) {
      const ahead = t.status === 'serving' ? 0
        : t.status === 'waiting' ? waiting.filter(w => w.number < t.number).length + (serving ? 1 : 0)
        : -1; // done/skipped
      let etaSec = 0;
      if (t.status === 'waiting') {
        if (ahead <= 0) etaSec = 0;
        else if (ahead === 1 && serving) etaSec = remainingCurrent;
        else if (ahead === 1 && !serving) etaSec = 0;
        else etaSec = remainingCurrent + avg * (ahead - 1);
      }
      mine = { number: t.number, name: t.name, status: t.status, ahead, etaSec };
    }
  }

  return {
    started: state.started,
    currentNumber: state.currentNumber,
    servingElapsedSec: elapsed,
    avgServiceSec: avg,
    waitingCount: waiting.length,
    tokensRemaining: state.tokens,
    nextNumber: state.nextNumber,
    // próximo número en espera (sin nombre)
    nextWaitingNumber: waiting.length ? waiting[0].number : null,
    mine,
    serverTime: Date.now(),
  };
}

function adminState() {
  const serving = servingTicket();
  const waiting = waitingList();
  return {
    started: state.started,
    currentNumber: state.currentNumber,
    servingElapsedSec: elapsedCurrentSec(),
    avgServiceSec: avgServiceSec(),
    tokensRemaining: state.tokens,
    nextNumber: state.nextNumber,
    serving: serving ? { number: serving.number, name: serving.name, startedAt: serving.startedAt } : null,
    waiting: waiting.map(t => ({ number: t.number, name: t.name, createdAt: t.createdAt, waitSec: Math.floor((Date.now() - t.createdAt) / 1000) })),
    history: state.tickets
      .filter(t => t.status === 'done' || t.status === 'skipped')
      .slice(-20).reverse()
      .map(t => ({ number: t.number, name: t.name, status: t.status, durationSec: t.durationSec })),
    serverTime: Date.now(),
  };
}

function broadcast() {
  saveState(); // cada emisión guarda en disco (archivo tiny, costo despreciable)
  checkPushTriggers(); // push del sistema: avisa aunque el navegador esté minimizado
  // a admins: vista completa
  io.to('admin').emit('admin:update', adminState());
  // a clientes: vista pública genérica + vista personal por socket
  io.to('client').emit('queue:update', publicState(null));
  for (const [, s] of io.sockets.sockets) {
    if (s.data && s.data.role === 'client' && s.data.ticketNumber != null) {
      s.emit('ticket:update', publicState(s.data.ticketNumber));
    }
  }
}

function setServing(number) {
  const prev = servingTicket();
  if (prev) {
    // si se mueve a otro, cerrar el anterior como done automáticamente? No: solo si es next/prev.
    // setServing se usa para navegación manual: marcamos prev como done con su duración.
    if (prev.number !== number) {
      prev.status = 'done';
      prev.finishedAt = Date.now();
      prev.durationSec = Math.max(1, Math.round((prev.finishedAt - prev.startedAt) / 1000));
    }
  }
  const t = state.tickets.find(x => x.number === number);
  state.currentNumber = number;
  state.started = true;
  if (t) {
    t.status = 'serving';
    t.startedAt = Date.now();
  }
  broadcast();
}

// ---------- APIs ----------
app.get('/api/health', (req, res) => res.json({ ok: true, time: Date.now() }));

app.get('/api/state/public', (req, res) => {
  const ticket = req.query.ticket ? Number(req.query.ticket) : null;
  res.json(publicState(ticket));
});

app.get('/api/state/admin', (req, res) => res.json(adminState()));

// Unirse a la fila: body { name }
app.post('/api/join', (req, res) => {
  if (state.tokens <= 0) {
    return res.status(402).json({ error: 'Se agotaron los tokens. Compra más para continuar.', tokensRemaining: 0 });
  }
  const name = String(req.body?.name || '').trim().slice(0, 60);
  if (!name) return res.status(400).json({ error: 'Nombre requerido' });
  state.tokens -= 1;
  const number = state.nextNumber++;
  const ticket = { number, name, status: 'waiting', createdAt: Date.now(), startedAt: null, finishedAt: null, durationSec: null };
  state.tickets.push(ticket);
  state.started = true;
  broadcast();
  res.json({ number, ...publicState(number) });
});

// Admin: agregar tokens después de una compra o recarga local.
app.post('/api/admin/tokens/add', (req, res) => {
  const amount = Number(req.body?.amount);
  if (!Number.isSafeInteger(amount) || amount < 1 || !Number.isSafeInteger(state.tokens + amount)) {
    return res.status(400).json({ error: 'Ingresa una cantidad entera de tokens mayor que cero.' });
  }
  state.tokens += amount;
  broadcast();
  res.json({ ok: true, tokensRemaining: state.tokens });
});

// Admin: llamar siguiente
app.post('/api/admin/next', (req, res) => {
  const waiting = waitingList();
  // cerrar actual
  const cur = servingTicket();
  if (cur) {
    cur.status = 'done';
    cur.finishedAt = Date.now();
    cur.durationSec = Math.max(1, Math.round((cur.finishedAt - cur.startedAt) / 1000));
  }
  if (!waiting.length) {
    // no hay nadie en espera: avanzamos el marcador al siguiente número sin ticket (modo mostrador libre)
    // Si ya había tickets, current queda en el último atendido.
    broadcast();
    return res.json(adminState());
  }
  const nxt = waiting[0];
  nxt.status = 'serving';
  nxt.startedAt = Date.now();
  state.currentNumber = nxt.number;
  state.started = true;
  broadcast();
  res.json(adminState());
});

// Admin: anterior (volver al ticket previo atendido/en espera)
app.post('/api/admin/prev', (req, res) => {
  // buscar el número servido/atendido anterior al actual
  const candidates = state.tickets
    .filter(t => t.number < state.currentNumber && (t.status === 'done' || t.status === 'skipped' || t.status === 'waiting'))
    .sort((a, b) => b.number - a.number);
  // cerrar actual: devolverlo a waiting
  const cur = servingTicket();
  if (cur) {
    cur.status = 'waiting';
    cur.startedAt = null;
  }
  if (!candidates.length) {
    state.currentNumber = 0;
    broadcast();
    return res.json(adminState());
  }
  const prev = candidates[0];
  prev.status = 'serving';
  prev.startedAt = Date.now();
  // si estaba done, reabrir (quitar finished)
  prev.finishedAt = null;
  prev.durationSec = null;
  state.currentNumber = prev.number;
  broadcast();
  res.json(adminState());
});

// Admin: llamar número específico
app.post('/api/admin/call/:number', (req, res) => {
  const n = Number(req.params.number);
  const t = state.tickets.find(x => x.number === n);
  if (!t) return res.status(404).json({ error: 'Ticket no existe' });
  const cur = servingTicket();
  if (cur && cur.number !== n) {
    cur.status = 'done';
    cur.finishedAt = Date.now();
    cur.durationSec = Math.max(1, Math.round((cur.finishedAt - cur.startedAt) / 1000));
  }
  t.status = 'serving';
  t.startedAt = Date.now();
  t.finishedAt = null;
  t.durationSec = null;
  state.currentNumber = n;
  state.started = true;
  broadcast();
  res.json(adminState());
});

// Admin: terminar actual (done) sin avanzar
app.post('/api/admin/done', (req, res) => {
  const cur = servingTicket();
  if (cur) {
    cur.status = 'done';
    cur.finishedAt = Date.now();
    cur.durationSec = Math.max(1, Math.round((cur.finishedAt - cur.startedAt) / 1000));
  }
  broadcast();
  res.json(adminState());
});

// Admin: omitir actual
app.post('/api/admin/skip', (req, res) => {
  const cur = servingTicket();
  if (cur) {
    cur.status = 'skipped';
    cur.finishedAt = Date.now();
    cur.durationSec = Math.max(1, Math.round((cur.finishedAt - cur.startedAt) / 1000));
  }
  // auto-avanzar al siguiente en espera
  const waiting = waitingList();
  if (waiting.length) {
    const nxt = waiting[0];
    nxt.status = 'serving';
    nxt.startedAt = Date.now();
    state.currentNumber = nxt.number;
  }
  broadcast();
  res.json(adminState());
});

// Admin: reset total
app.post('/api/admin/reset', (req, res) => {
  state.nextNumber = 1;
  state.currentNumber = 0;
  state.tickets = [];
  state.started = false;
  state.pushSubs = {};
  broadcast();
  res.json(adminState());
});

// QR: genera dataURL del link de unión. ?base=http://ip:port opcional (tiene prioridad sobre PUBLIC_BASE_URL)
app.get('/api/qr', async (req, res) => {
  try {
    const base = String(req.query.base || '').replace(/\/$/, '') || PUBLIC_BASE || `${req.protocol}://${req.get('host')}`;
    const url = `${base}/ticket.html`;
    const dataUrl = await QRCode.toDataURL(url, { width: 512, margin: 1 });
    res.json({ url, qr: dataUrl, lanIps: lanIps(), port: PORT, publicBase: PUBLIC_BASE || null });
  } catch (e) {
    res.status(500).json({ error: 'No se pudo generar QR' });
  }
});

function lanIps() {
  const nets = os.networkInterfaces();
  const out = [];
  for (const name of Object.keys(nets)) {
    for (const n of nets[name]) {
      if (n.family === 'IPv4' && !n.internal) out.push({ iface: name, ip: n.address });
    }
  }
  return out;
}

app.get('/api/network', (req, res) => res.json({ lanIps: lanIps(), port: PORT, publicBase: PUBLIC_BASE || null }));

// ---------- Web Push (avisos a nivel sistema, funcionan minimizado) ----------
app.get('/api/push/key', (req, res) => {
  if (!VAPID_PUBLIC) return res.status(503).json({ error: 'push no configurado' });
  res.json({ key: VAPID_PUBLIC });
});

app.get('/api/push/status', (req, res) => {
  res.json({
    active: !!(VAPID_PUBLIC && VAPID_PRIVATE),
    subscriptions: Object.keys(state.pushSubs).length,
    tickets: Object.keys(state.pushSubs).map(Number),
  });
});

app.post('/api/push/subscribe', (req, res) => {
  const ticket = Number(req.body?.ticket);
  const subscription = req.body?.subscription;
  if (!ticket || !subscription || !subscription.endpoint) {
    return res.status(400).json({ error: 'ticket + subscription requeridos' });
  }
  state.pushSubs[ticket] = subscription;
  saveState();
  res.json({ ok: true });
});

function ticketAhead(t) {
  if (t.status === 'serving') return 0;
  if (t.status !== 'waiting') return -1;
  const waiting = waitingList();
  const serving = servingTicket();
  return waiting.filter(w => w.number < t.number).length + (serving ? 1 : 0);
}

function sendPush(sub, ticketNumber, title, body) {
  webpush.sendNotification(sub, JSON.stringify({ title, body, tag: 'turno-' + ticketNumber }))
    .catch((e) => {
      const code = e && e.statusCode;
      if (code === 404 || code === 410) delete state.pushSubs[ticketNumber]; // suscripción muerta
    });
}

// Se evalúa en cada broadcast; las banderas evitan duplicados
function checkPushTriggers() {
  if (!VAPID_PUBLIC) return;
  for (const t of state.tickets) {
    if (t.status === 'done' || t.status === 'skipped') {
      delete state.pushSubs[t.number];
      continue;
    }
    const sub = state.pushSubs[t.number];
    if (!sub) continue;
    if (t.status === 'serving' && !t.notifiedGo) {
      t.notifiedGo = true;
      sendPush(sub, t.number, 'qline · ¡Es tu turno! 🎫', `Ticket #${t.number}: pasa a caja ahora.`);
    } else if (t.status === 'waiting' && !t.notifiedNear) {
      const ahead = ticketAhead(t);
      if (ahead >= 0 && ahead <= 2) {
        t.notifiedNear = true;
        sendPush(sub, t.number, 'qline · Tu turno se acerca 🔔',
          ahead === 0 ? `Ticket #${t.number}: estás por pasar. Acércate.` : `Ticket #${t.number}: faltan ${ahead}. No te alejes.`);
      }
    }
  }
}

// ---------- Sockets ----------
io.on('connection', (socket) => {
  socket.on('hello', (msg = {}) => {
    if (msg.role === 'admin') {
      socket.data.role = 'admin';
      socket.join('admin');
      socket.emit('admin:update', adminState());
    } else {
      socket.data.role = 'client';
      socket.data.ticketNumber = msg.ticketNumber != null ? Number(msg.ticketNumber) : null;
      socket.join('client');
      socket.emit('queue:update', publicState(null));
      if (socket.data.ticketNumber != null) socket.emit('ticket:update', publicState(socket.data.ticketNumber));
    }
  });
  socket.on('ticket:watch', (n) => {
    // re-asegurar sala por si el socket se reconectó (vuelve de 2° plano)
    socket.data.role = socket.data.role || 'client';
    socket.join('client');
    socket.data.ticketNumber = Number(n);
    socket.emit('ticket:update', publicState(socket.data.ticketNumber));
  });
  // tick cada 5s para cronómetros/ETA en vivo
  socket.on('disconnect', () => {});
});

setInterval(broadcast, 5000);

// ---------- Rutas páginas ----------
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

loadState(); // recuperar fila + cronómetro si el contenedor se reinició

httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`[qline] http  en 0.0.0.0:${PORT}`);
  console.log(`[qline] LAN: ${JSON.stringify(lanIps())}`);
});

