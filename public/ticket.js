const socket = io();
const $ = (id) => document.getElementById(id);
let myTicket = Number(localStorage.getItem('myTicket') || new URLSearchParams(location.search).get('t') || 0) || null;
let lastAhead = null;
let lastStatus = null;
let lastGoBeep = 0;
let audioCtx = null;

// Los móviles bloquean el audio hasta que el usuario toca la pantalla.
// Se desbloquea con el primer gesto (unirse, probar sonido, o cualquier toque).
function unlockAudio() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  } catch {}
}
['touchend', 'click'].forEach(ev => document.addEventListener(ev, unlockAudio, { passive: true }));

function register() {
  socket.emit('hello', { role: 'client', ticketNumber: myTicket });
}
// Al (re)conectar —incluido volver de segundo plano— se re-registra para no perder avisos
socket.on('connect', register);
register();
if (myTicket) showTicket();
setupPush().then(paintPushState); // re-suscribir al volver (la suscripción puede rotar)

function paintPushState(ok) {
  const el = $('pushState');
  if (!el) return;
  if (ok) {
    el.textContent = '🔔 Avisos del sistema: activados (llegan aunque minimices).';
    el.style.color = '#15803d';
  } else {
    el.textContent = '⚠️ Avisos del sistema no activos: acepta el permiso de notificaciones y recarga.';
    el.style.color = '#b45309';
  }
}

// Al volver a la app (desde minimizado/bloqueo): re-sincronizar al instante
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    unlockAudio();
    requestWakeLock();
    if (myTicket) socket.emit('ticket:watch', myTicket);
  }
});

// Mantener la pantalla encendida mientras esperas (Android; iOS no lo permite)
let wakeLock = null;
async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator && myTicket) {
      wakeLock = await navigator.wakeLock.request('screen');
    }
  } catch {}
}

socket.on('queue:update', (s) => {
  paintPublic(s);
  if (myTicket) socket.emit('ticket:watch', myTicket);
});
socket.on('ticket:update', paintTicket);

function fmtEta(sec) {
  sec = Math.round(sec || 0);
  if (sec <= 0) return '¡ya!';
  if (sec < 60) return `${sec}s`;
  const m = Math.round(sec / 60);
  return `~${m} min`;
}

function paintPublic(s) {
  paintTokenBalance(s.tokensRemaining);
}

function paintTokenBalance(count) {
  if (!Number.isFinite(Number(count))) return;
  const remaining = Number(count);
  $('tokensRemaining').textContent = remaining;
  $('tokensEmptyMessage').classList.toggle('hidden', remaining > 0);
  $('btnJoin').disabled = remaining <= 0;
}

async function paintTicket(s) {
  paintTokenBalance(s.tokensRemaining);
  if (!s.mine) return;
  const m = s.mine;
  $('myNum').textContent = '#' + m.number;
  $('curNum').textContent = s.currentNumber || '—';
  const statusEl = $('myStatus');
  if (m.status === 'serving') {
    statusEl.textContent = `✅ Es tu turno, ${m.name}. Pasa a caja.`;
    showAlert('go');
    notify('¡Es tu turno!', `Ticket #${m.number}, pasa a caja.`);
    vibrate([600, 250, 600, 250, 1000]); // vibra en cada actualización (~cada 5s) mientras sea tu turno
    // Suena al entrar a tu turno y se repite cada 15s mientras siga siendo tu turno
    if (lastStatus !== 'serving' || Date.now() - lastGoBeep > 15000) {
      beep(6);
      lastGoBeep = Date.now();
    }
  } else if (m.status === 'waiting') {
    $('ahead').textContent = m.ahead;
    $('eta').textContent = fmtEta(m.etaSec);
    if (m.ahead === 0) {
      statusEl.textContent = 'Estás por pasar…';
    } else {
      statusEl.textContent = `Hola ${m.name}, hay ${m.ahead} delante de ti.`;
    }
    if (m.ahead <= 2 && m.ahead > 0) {
      showAlert('near');
      vibrate([400, 200, 400]); // vibración continua mientras estás cerca (~cada 5s)
      if (lastAhead !== m.ahead) {
        notify('Tu turno se acerca', `Faltan ${m.ahead} turnos. Ticket #${m.number}.`);
        beep(4);
      }
    } else {
      hideAlerts();
    }
  } else {
    statusEl.textContent = m.status === 'done' ? 'Atención terminada. ¡Gracias!' : 'Tu turno fue omitido. Toma otro si deseas.';
    hideAlerts();
  }
  lastAhead = m.ahead;
  lastStatus = m.status;
  // refrescar ETA localmente cada 10s aunque no llegue socket
}

function showTicket() {
  $('joinCard').classList.add('hidden');
  $('ticketCard').classList.remove('hidden');
  requestWakeLock();
}
function showAlert(kind) {
  $('nearAlert').classList.toggle('hidden', kind !== 'near');
  $('goAlert').classList.toggle('hidden', kind !== 'go');
}
function hideAlerts() { $('nearAlert').classList.add('hidden'); $('goAlert').classList.add('hidden'); }

$('btnJoin').onclick = async () => {
  const name = $('nameInput').value.trim();
  if (!name) return alert('Escribe tu nombre');
  const response = await fetch('/api/join', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
  const r = await response.json();
  if (r.tokensRemaining != null) paintTokenBalance(r.tokensRemaining);
  if (!response.ok) {
    if (r.tokensRemaining === 0) $('tokensEmptyMessage').classList.remove('hidden');
    else alert(r.error || 'No se pudo tomar el turno.');
    return;
  }
  myTicket = r.number;
  localStorage.setItem('myTicket', String(myTicket));
  socket.emit('ticket:watch', myTicket);
  showTicket();
  paintTicket(r);
  unlockAudio();
  requestWakeLock(); // que no se apague la pantalla mientras esperas
  setTimeout(() => beep(1), 350); // confirmación audible: el cliente comprueba que el sonido sirve
  await requestNotifyPermission();
  paintPushState(await setupPush()); // push del sistema: avisa aunque el navegador esté minimizado
};

$('btnLeave').onclick = () => {
  localStorage.removeItem('myTicket');
  myTicket = null;
  location.reload();
};

$('btnNotify').onclick = requestNotifyPermission;
$('btnSound').onclick = () => { unlockAudio(); beep(2); };

async function requestNotifyPermission() {
  // Si el navegador no soporta notificaciones (algunos móviles/webviews),
  // NO se pide nada ni se muestra error: simplemente se usan sonido + vibración.
  if (!('Notification' in window)) return false;
  try {
    const p = await Notification.requestPermission();
    if (p === 'granted') alert('Avisos activados ✅');
    return p === 'granted';
  } catch (e) { return false; }
}

// Si no hay soporte, ocultar el botón de avisos (el sonido + vibración siguen funcionando)
if (!('Notification' in window)) {
  const b = $('btnNotify');
  if (b) b.style.display = 'none';
}

// Push del sistema: llega aunque el navegador esté minimizado (usa la red para el envío,
// al tocarlo abre la página; ahí sí necesitas el mismo WiFi).
function urlBase64ToUint8Array(base64) {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const b64 = (base64 + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function setupPush() {
  try {
    if (!myTicket) return false;
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) return false;
    if (!('Notification' in window) || Notification.permission !== 'granted') return false;
    const reg = await navigator.serviceWorker.register('/sw.js');
    const { key } = await fetch('/api/push/key').then(r => r.json());
    if (!key) return false;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(key) });
    }
    await fetch('/api/push/subscribe', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket: myTicket, subscription: sub }),
    });
    return true;
  } catch {
    return false;
  }
}

function notify(title, body) {
  try {
    if ('Notification' in window && Notification.permission === 'granted') {
      const n = new Notification(title, { body, tag: 'turno' });
      setTimeout(() => n.close(), 8000);
    }
  } catch {}
}

function vibrate(pattern) {
  try { if (navigator.vibrate) navigator.vibrate(pattern); } catch {}
}

function beep(times = 3) {
  try {
    unlockAudio();
    if (!audioCtx || audioCtx.state !== 'running') return;
    let t = audioCtx.currentTime + 0.05;
    for (let i = 0; i < times; i++) {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.connect(g); g.connect(audioCtx.destination);
      o.type = 'square'; // onda cuadrada: se escucha más fuerte que la senoidal
      o.frequency.value = i % 2 === 0 ? 988 : 1319; // SI5 / MI6 alternados (alarma)
      g.gain.setValueAtTime(0.001, t);
      g.gain.exponentialRampToValueAtTime(0.9, t + 0.03);
      g.gain.setValueAtTime(0.9, t + 0.35);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.45);
      o.start(t); o.stop(t + 0.5);
      t += 0.6;
    }
  } catch {}
}

// mantener ETA viva: pedir estado cada 10s
setInterval(() => { if (myTicket) socket.emit('ticket:watch', myTicket); }, 10000);

