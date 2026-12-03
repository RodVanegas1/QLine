const socket = io();
socket.emit('hello', { role: 'admin' });
socket.on('admin:update', render);

const $ = (id) => document.getElementById(id);

function fmt(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(sec / 60), s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}
function fmtLong(sec) {
  sec = Math.floor(sec || 0);
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  return `${m} min ${sec % 60}s`;
}

let lastState = null;
// El cronómetro se calcula desde el startedAt del servidor: las actualizaciones
// por socket JAMÁS lo reinician; solo cambia cuando cambia el cliente atendido.
function currentElapsedSec(s) {
  if (!s || !s.serving || !s.serving.startedAt) return 0;
  return Math.max(0, Math.floor((Date.now() - s.serving.startedAt) / 1000));
}
function render(s) {
  lastState = s;
  $('currentNum').textContent = s.currentNumber || '—';
  $('elapsed').textContent = fmt(currentElapsedSec(s));
  $('servingName').textContent = s.serving ? `${s.serving.name} (#${s.serving.number})` : '—';
  $('avg').textContent = fmtLong(s.avgServiceSec);
  $('waitingCount').textContent = s.waiting.length;
  $('tokensRemaining').textContent = s.tokensRemaining ?? 0;
  $('clock').textContent = new Date(s.serverTime).toLocaleString();

  const wl = $('waitingList');
  wl.innerHTML = s.waiting.length ? '' : '<p class="muted">Sin espera.</p>';
  s.waiting.slice(0, 10).forEach(t => {
    const div = document.createElement('div');
    div.className = 'ticketrow';
    div.innerHTML = `<span><strong>#${t.number}</strong> · ${escapeHtml(t.name)} <span class="muted">· esperando ${fmt(t.waitSec)}</span></span>`;
    const b = document.createElement('button');
    b.className = 'btn'; b.textContent = 'Llamar';
    b.onclick = () => fetch(`/api/admin/call/${t.number}`, { method: 'POST' }).then(r => r.json()).then(render);
    div.appendChild(b);
    wl.appendChild(div);
  });

  const h = $('history');
  h.innerHTML = s.history.length ? '' : '<p class="muted">Aún sin atenciones.</p>';
  s.history.forEach(t => {
    const div = document.createElement('div');
    div.className = 'ticketrow';
    div.innerHTML = `<span><strong>#${t.number}</strong> · ${escapeHtml(t.name)}</span><span class="muted">${t.status === 'done' ? '✅' : '⏭'} ${fmtLong(t.durationSec)}</span>`;
    h.appendChild(div);
  });
}

function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

$('btnNext').onclick = () => fetch('/api/admin/next', { method: 'POST' }).then(r => r.json()).then(render);
$('btnPrev').onclick = () => fetch('/api/admin/prev', { method: 'POST' }).then(r => r.json()).then(render);
$('btnDone').onclick = () => fetch('/api/admin/done', { method: 'POST' }).then(r => r.json()).then(render);
$('btnSkip').onclick = () => fetch('/api/admin/skip', { method: 'POST' }).then(r => r.json()).then(render);
$('btnReset').onclick = () => { if (confirm('¿Reiniciar fila desde cero?')) fetch('/api/admin/reset', { method: 'POST' }).then(r => r.json()).then(render); };
$('btnAddTokens').onclick = async () => {
  const amount = Number($('tokenAmount').value);
  const response = await fetch('/api/admin/tokens/add', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ amount }),
  });
  const result = await response.json();
  if (!response.ok) return alert(result.error || 'No se pudieron agregar tokens.');
  $('tokensRemaining').textContent = result.tokensRemaining;
};

// --- QR (solo imagen; la config vive en el engranaje ⚙️) ---
async function loadQr() {
  const customBase = $('baseUrl').value.trim().replace(/\/$/, '');
  const q = customBase ? `?base=${encodeURIComponent(customBase)}` : '';
  const r = await fetch('/api/qr' + q).then(r => r.json());
  $('qrImg').src = r.qr;
  if (!customBase && r.publicBase) $('baseUrl').placeholder = r.publicBase;
}
$('btnApplyBase').onclick = loadQr;
loadQr();

// cronómetro local cada segundo (derivado de startedAt: nunca retrocede solo)
setInterval(() => {
  if (!lastState) return;
  $('elapsed').textContent = fmt(currentElapsedSec(lastState));
  $('clock').textContent = new Date().toLocaleString();
}, 1000);

