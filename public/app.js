const SUPABASE_URL = 'https://jhbfegtagobnrjkuuade.supabase.co';
const SUPABASE_KEY = 'sb_publishable_C8p6s1s1c0zNtvN4kul5Ig_4tPiEbFn'; // chave pública, feita para o navegador
const db = supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

const $ = (s) => document.querySelector(s);
const store = {
  get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set: (k, v) => localStorage.setItem(k, JSON.stringify(v)),
};

let code, key, channel, state, tool = 'move';
const M = 20; // pixels por metro no campo desenhado
const DEFAULTS = { teams: ['Time A', 'Time B'], colors: ['#3d7bd9', '#d9533f'], score: [0, 0], field: [105, 68] };
const view = { x: 0, y: 0, z: 1 };
const images = new Map();
const pointers = new Map();
let gesture = null, ruler = null, pings = [], editing = null, lastTap = {};

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), 3500);
}

async function rpc(name, args) {
  const { data, error } = await db.rpc(name, args);
  if (error) { toast('Erro: ' + error.message); throw error; }
  return data;
}

async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast('Link copiado'); }
  catch { prompt('Copie o link:', text); }
}

/* ---------- início ---------- */
function showHome() {
  document.body.classList.remove('is-gm');
  $('#home').hidden = false;
  for (const r of store.get('rooms', [])) {
    const a = document.createElement('a');
    a.href = '#' + r.code;
    a.textContent = r.name + (r.key ? ' (mestre)' : '');
    $('#recent').append(a);
  }
  $('#newRoom').onsubmit = async (e) => {
    e.preventDefault();
    e.submitter.disabled = true;
    try {
      const r = await rpc('create_room', { p_name: $('#roomName').value });
      location.hash = r.code + '.' + r.gm_key;
    } finally { e.submitter.disabled = false; }
  };
}

/* ---------- sincronização ---------- */
let loading = false, again = false;
async function refresh() {
  if (loading) { again = true; return; }
  loading = true;
  try {
    do {
      again = false;
      const data = await rpc('get_state', { p_code: code, p_key: key });
      if (!data) { toast('Mesa não encontrada'); location.hash = ''; return; }
      const first = !state;
      // não deixa a resposta do servidor puxar o token que está sendo arrastado
      if (gesture?.token) {
        const t = data.tokens.find((t) => t.id === gesture.token.id);
        if (t) gesture.token = Object.assign(t, { x: gesture.token.x, y: gesture.token.y });
      }
      data.scene = { ...DEFAULTS, ...data.scene };
      state = data;
      render();
      if (first) fit();
    } while (again);
  } finally { loading = false; }
}

const send = (event, payload = {}) => channel?.send({ type: 'broadcast', event, payload });
const changed = async () => { send('sync'); await refresh(); };

async function saveToken(token) {
  const id = await rpc('save_token', { p_code: code, p_key: key, p_token: token });
  await changed();
  return id;
}

async function saveScene(patch) {
  Object.assign(state.scene, patch);
  draw();
  await rpc('update_scene', { p_code: code, p_key: key, p_patch: patch });
  await changed();
}

async function enter() {
  $('#table').hidden = false;
  await refresh();
  if (!state) return;
  if (!state.gm) key = null;

  const rooms = store.get('rooms', []).filter((r) => r.code !== code);
  rooms.unshift({ code, name: state.name, key });
  store.set('rooms', rooms.slice(0, 10));

  const me = crypto.randomUUID();
  channel = db.channel('mesa:' + code, { config: { presence: { key: me } } })
    .on('broadcast', { event: 'sync' }, refresh)
    .on('broadcast', { event: 'drag' }, ({ payload }) => {
      const t = state.tokens.find((t) => t.id === payload.id);
      if (t) { t.x = payload.x; t.y = payload.y; draw(); }
    })
    .on('broadcast', { event: 'ping' }, ({ payload }) => addPing(payload))
    .on('presence', { event: 'sync' }, () => {
      $('#online').textContent = Object.keys(channel.presenceState()).length + ' na mesa';
    })
    .subscribe((status) => {
      if (status === 'SUBSCRIBED') { channel.track({}); refresh(); }
    });
  document.addEventListener('visibilitychange', () => document.hidden || refresh());
}

/* ---------- desenho ---------- */
const canvas = $('#board');
const ctx = canvas.getContext('2d');

function image(url) {
  if (!url) return null;
  let img = images.get(url);
  if (!img) {
    img = new Image();
    img.onload = () => { draw(); if (url === state.scene.map) fit(); };
    img.src = url;
    images.set(url, img);
  }
  return img.complete && img.naturalWidth ? img : null;
}

function mapSize() {
  const img = image(state.scene.map);
  if (img) return [img.naturalWidth, img.naturalHeight];
  return state.scene.field.map((m) => m * M);
}

// 1 quadrado = 1 m
const cell = () => state.scene.map ? { g: state.scene.grid, ox: state.scene.ox, oy: state.scene.oy } : { g: M, ox: 0, oy: 0 };

let queued = false;
function draw() {
  if (queued) return;
  queued = true;
  requestAnimationFrame(paint);
}

function paint() {
  queued = false;
  if (!state) return;
  const dpr = devicePixelRatio || 1;
  const w = innerWidth, h = innerHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const s = state.scene, [mw, mh] = mapSize(), { g, ox, oy } = cell();
  const world = (c) => c.setTransform(dpr * view.z, 0, 0, dpr * view.z, dpr * view.x, dpr * view.y);

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  world(ctx);
  const map = image(s.map);
  if (map) ctx.drawImage(map, 0, 0);
  else drawField(mw, mh);

  if (s.showGrid && g * view.z > 6) {
    ctx.beginPath();
    for (let x = ((ox % g) + g) % g; x <= mw; x += g) { ctx.moveTo(x, 0); ctx.lineTo(x, mh); }
    for (let y = ((oy % g) + g) % g; y <= mh; y += g) { ctx.moveTo(0, y); ctx.lineTo(mw, y); }
    ctx.strokeStyle = 'rgba(255,255,255,.22)';
    ctx.lineWidth = 1 / view.z;
    ctx.stroke();
  }

  for (const t of state.tokens) if (!t.ball) drawToken(t, g);
  for (const t of state.tokens) if (t.ball) drawToken(t, g); // bola sempre por cima

  if (ruler) {
    ctx.strokeStyle = '#ffd27a'; ctx.lineWidth = 3 / view.z;
    ctx.beginPath(); ctx.moveTo(ruler.a.x, ruler.a.y); ctx.lineTo(ruler.b.x, ruler.b.y); ctx.stroke();
    const squares = Math.max(Math.abs(ruler.b.x - ruler.a.x), Math.abs(ruler.b.y - ruler.a.y)) / g;
    label(`${Math.round(squares)} q · ${Math.round(squares)} m`, ruler.b.x, ruler.b.y - 18 / view.z);
  }
  const now = performance.now();
  pings = pings.filter((p) => now - p.t < 1500);
  for (const p of pings) {
    const k = ((now - p.t) % 500) / 500;
    ctx.beginPath(); ctx.arc(p.x, p.y, (10 + 40 * k) / view.z, 0, 7);
    ctx.strokeStyle = `rgba(255,190,80,${1 - k})`; ctx.lineWidth = 4 / view.z; ctx.stroke();
  }
  if (pings.length) draw();
}

function drawField(w, h) {
  for (let i = 0; i < 14; i++) {
    ctx.fillStyle = i % 2 ? '#2f6b35' : '#33743a';
    ctx.fillRect((w * i) / 14, 0, w / 14 + 1, h);
  }
  // medidas oficiais em metros, encolhidas se o campo for menor
  const k = Math.min(1, w / M / 105, h / M / 68) * M;
  ctx.strokeStyle = '#ffffffcc';
  ctx.lineWidth = Math.max(0.15 * M, 1.5 / view.z);
  ctx.strokeRect(0, 0, w, h);
  ctx.beginPath(); ctx.moveTo(w / 2, 0); ctx.lineTo(w / 2, h); ctx.stroke();
  ctx.beginPath(); ctx.arc(w / 2, h / 2, 9.15 * k, 0, 7); ctx.stroke();
  for (const [x, d] of [[0, 1], [w, -1]]) {
    const box = (depth, width) => ctx.strokeRect(x, h / 2 - (width * k) / 2, d * depth * k, width * k);
    box(16.5, 40.32);
    box(5.5, 18.32);
    ctx.strokeRect(x, h / 2 - 3.66 * k, -d * 2 * k, 7.32 * k); // gol
    ctx.beginPath(); ctx.arc(x + d * 11 * k, h / 2, 0.25 * k, 0, 7); ctx.stroke();
  }
}

function label(text, x, y) {
  const px = 13 / view.z;
  ctx.font = `600 ${px}px system-ui`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const w = ctx.measureText(text).width + px;
  ctx.fillStyle = 'rgba(0,0,0,.75)';
  ctx.fillRect(x - w / 2, y - px * 0.75, w, px * 1.5);
  ctx.fillStyle = '#fff';
  ctx.fillText(text, x, y);
}

// raio desenhado: nunca menor que um dedo consiga acertar, mesmo com o campo inteiro na tela
const radius = (t, g) => Math.max(t.ball ? g * 0.35 : g * 0.7, (t.ball ? 5 : 9) / view.z);

function drawToken(t, g) {
  const r = radius(t, g);
  const color = t.ball ? '#fff' : state.scene.colors[t.team];
  ctx.save();
  ctx.beginPath(); ctx.arc(t.x, t.y, r, 0, 7);
  ctx.fillStyle = color; ctx.fill();
  const img = image(t.img);
  if (img) {
    ctx.clip();
    const side = Math.min(img.naturalWidth, img.naturalHeight);
    ctx.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side,
      t.x - r, t.y - r, r * 2, r * 2);
  }
  ctx.restore();
  ctx.beginPath(); ctx.arc(t.x, t.y, r, 0, 7);
  ctx.strokeStyle = t.ball ? '#111' : img ? color : '#fff'; ctx.lineWidth = r * 0.15; ctx.stroke();
  if (t.ball) {
    ctx.beginPath(); ctx.arc(t.x, t.y, r * 0.35, 0, 7); ctx.fillStyle = '#111'; ctx.fill();
  } else if (!img) {
    ctx.fillStyle = '#fff'; ctx.font = `700 ${r}px system-ui`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(t.num ?? t.name.slice(0, 2).toUpperCase(), t.x, t.y);
  }
  if (t.name) label(t.name, t.x, t.y + r + 10 / view.z);
}

/* ---------- câmera ---------- */
function fit() {
  if (!state) return;
  const [mw, mh] = mapSize();
  view.z = Math.min(innerWidth / mw, (innerHeight - 110) / mh);
  view.x = (innerWidth - mw * view.z) / 2;
  view.y = (innerHeight - mh * view.z) / 2;
  draw();
}

function zoomAt(px, py, factor) {
  const z = Math.max(0.05, Math.min(8, view.z * factor));
  view.x = px - ((px - view.x) * z) / view.z;
  view.y = py - ((py - view.y) * z) / view.z;
  view.z = z;
  draw();
}

const toWorld = (e) => ({ x: (e.clientX - view.x) / view.z, y: (e.clientY - view.y) / view.z });
const tokenAt = (p) => {
  const { g } = cell();
  const hit = (t) => Math.hypot(t.x - p.x, t.y - p.y) <= radius(t, g);
  return state.tokens.findLast((t) => t.ball && hit(t)) ?? state.tokens.findLast(hit);
};

// encaixa no centro do quadrado
function snap(v, offset) {
  const { g } = cell();
  return Math.round((v - offset - g / 2) / g) * g + offset + g / 2;
}

function addPing(p) { pings.push({ ...p, t: performance.now() }); draw(); }

/* ---------- ponteiro ---------- */
canvas.onpointerdown = (e) => {
  if (!state) return;
  canvas.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pointers.size === 2) { gesture = { pinch: true }; ruler = null; return draw(); }
  if (pointers.size > 2) return;
  const p = toWorld(e);
  if (e.button === 1 || e.button === 2) gesture = { pan: true };
  else if (tool === 'ruler') { ruler = { a: p, b: p }; gesture = { ruler: true }; }
  else if (tool === 'ping') { addPing(p); send('ping', p); gesture = null; }
  else {
    const t = tokenAt(p);
    gesture = t ? { token: t, dx: t.x - p.x, dy: t.y - p.y, sx: e.clientX, sy: e.clientY, moved: false, sent: 0 } : { pan: true };
  }
  draw();
};

canvas.onpointermove = (e) => {
  const prev = pointers.get(e.pointerId);
  if (!prev) return;
  const cur = { x: e.clientX, y: e.clientY };
  if (gesture?.pinch && pointers.size >= 2) {
    const other = [...pointers].find(([id]) => id !== e.pointerId)[1];
    const before = Math.hypot(prev.x - other.x, prev.y - other.y);
    const after = Math.hypot(cur.x - other.x, cur.y - other.y);
    view.x += (cur.x - prev.x) / 2; view.y += (cur.y - prev.y) / 2;
    if (before > 0) zoomAt((cur.x + other.x) / 2, (cur.y + other.y) / 2, after / before);
  } else if (gesture?.pan) {
    view.x += cur.x - prev.x; view.y += cur.y - prev.y;
  } else if (gesture?.ruler) ruler.b = toWorld(e);
  else if (gesture?.token) {
    if (!gesture.moved && Math.hypot(cur.x - gesture.sx, cur.y - gesture.sy) < 5) return;
    gesture.moved = true;
    const p = toWorld(e), t = gesture.token;
    t.x = p.x + gesture.dx; t.y = p.y + gesture.dy;
    if (performance.now() - gesture.sent > 80) {
      gesture.sent = performance.now();
      send('drag', { id: t.id, x: t.x, y: t.y });
    }
  }
  pointers.set(e.pointerId, cur);
  draw();
};

canvas.onpointerup = canvas.onpointercancel = async (e) => {
  if (!pointers.delete(e.pointerId)) return;
  if (pointers.size) return;
  const g = gesture;
  gesture = null; ruler = null;
  if (g?.token) {
    const t = g.token;
    if (g.moved) {
      if (!e.altKey) { const { ox, oy } = cell(); t.x = snap(t.x, ox); t.y = snap(t.y, oy); }
      send('drag', { id: t.id, x: t.x, y: t.y });
      await saveToken({ id: t.id, x: t.x, y: t.y }).catch(refresh);
    } else if (!t.ball && lastTap.id === t.id && performance.now() - lastTap.t < 400) openEditor(t);
    else lastTap = { id: t.id, t: performance.now() };
  }
  draw();
};

canvas.oncontextmenu = (e) => e.preventDefault();
canvas.onwheel = (e) => { e.preventDefault(); zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * 0.0012)); };
addEventListener('resize', draw);

/* ---------- imagens ---------- */
async function upload(file, max) {
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  let blob;
  for (const q of [0.85, 0.7, 0.55, 0.4]) {
    blob = await new Promise((ok) => c.toBlob(ok, 'image/webp', q));
    if (blob.size < 3e6) break;
  }
  const path = `${code}/${crypto.randomUUID()}.${blob.type.split('/')[1]}`;
  const { error } = await db.storage.from('images').upload(path, blob, { contentType: blob.type, cacheControl: '31536000' });
  if (error) { toast('Não foi possível enviar: ' + error.message); throw error; }
  return db.storage.from('images').getPublicUrl(path).data.publicUrl;
}

/* ---------- interface ---------- */
function render() {
  document.body.classList.toggle('is-gm', state.gm);
  $('#title').textContent = state.name;
  const s = state.scene;
  for (const id of ['grid', 'ox', 'oy']) if (document.activeElement !== $('#' + id)) $('#' + id).value = s[id];
  $('#showGrid').checked = s.showGrid;
  $('#mapOpts').hidden = !s.map;
  const fill = (id, v) => { if (document.activeElement !== $(id)) $(id).value = v; };
  fill('#teamA', s.teams[0]); fill('#teamB', s.teams[1]);
  fill('#colorA', s.colors[0]); fill('#colorB', s.colors[1]);
  fill('#fw', s.field[0]); fill('#fh', s.field[1]);
  $('#nameA').textContent = s.teams[0]; $('#nameB').textContent = s.teams[1];
  $('#nameA').style.color = s.colors[0]; $('#nameB').style.color = s.colors[1];
  $('#points').textContent = `${s.score[0]} × ${s.score[1]}`;
  for (const o of form.elements.team.options) o.textContent = s.teams[o.value];

  $('#log').replaceChildren(...state.rolls.toReversed().map((r) => {
    const li = document.createElement('li');
    const total = document.createElement('b');
    total.textContent = r.total;
    const info = document.createElement('small');
    info.textContent = `${r.formula} → ${r.dice.join(', ')}`;
    li.append(`${r.who}: `, total, info);
    return li;
  }));

  const order = state.tokens.filter((t) => t.init != null).sort((a, b) => b.init - a.init);
  $('#order').replaceChildren(...order.map((t) => {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = t.name || `${state.scene.teams[t.team]} #${t.num ?? '?'}`;
    const value = document.createElement('b');
    value.textContent = t.init;
    li.append(name, value);
    return li;
  }));
  draw();
}

const form = $('#editor form');
function openEditor(t) {
  editing = t ?? null;
  form.reset();
  const v = t ?? { name: '', team: 0 };
  for (const f of ['name', 'num', 'team', 'init']) form.elements[f].value = v[f] ?? '';
  form.querySelector('[value=delete]').hidden = !t;
  $('#editor').returnValue = '';
  $('#editor').showModal();
}

$('#editor').onclose = async () => {
  const action = $('#editor').returnValue, f = form.elements;
  if (action === 'delete' && editing) {
    await rpc('delete_token', { p_code: code, p_id: editing.id, p_key: key });
    return changed();
  }
  if (action !== 'save') return;
  const num = (el) => (el.value === '' ? null : Math.round(+el.value));
  const token = { name: f.name.value.trim(), num: num(f.num), team: +f.team.value, init: num(f.init) };
  if (f.file.files[0]) token.img = await upload(f.file.files[0], 256);
  if (editing) token.id = editing.id;
  else {
    const p = toWorld({ clientX: innerWidth / 2, clientY: innerHeight / 2 });
    token.x = snap(p.x, cell().ox);
    token.y = snap(p.y, cell().oy);
  }
  await saveToken(token);
};

for (const b of document.querySelectorAll('[data-tool]')) {
  b.onclick = () => {
    tool = b.dataset.tool;
    document.querySelectorAll('[data-tool]').forEach((o) => o.classList.toggle('on', o === b));
  };
}
for (const b of document.querySelectorAll('[data-panel]')) {
  b.onclick = () => {
    const open = $('#' + b.dataset.panel).hidden;
    document.querySelectorAll('.panel').forEach((p) => (p.hidden = true));
    $('#' + b.dataset.panel).hidden = !open;
  };
}

for (const sides of [4, 6, 8, 10, 12, 20, 100]) {
  const b = document.createElement('button');
  b.textContent = 'd' + sides;
  b.onclick = async () => {
    await rpc('roll_dice', { p_code: code, p_who: $('#who').value, p_sides: sides,
      p_n: Math.round(+$('#qty').value || 1), p_mod: Math.round(+$('#mod').value || 0) });
    await changed();
  };
  $('#dieButtons').append(b);
}

$('#who').value = store.get('who', '');
$('#who').onchange = (e) => store.set('who', e.target.value);
$('#addToken').onclick = () => state && openEditor();
$('#fit').onclick = fit;
$('#invite').onclick = () => copy(`${location.origin}${location.pathname}#${code}`);
$('#gmLink').onclick = () => copy(`${location.origin}${location.pathname}#${code}.${key}`);
$('#showGrid').onchange = (e) => saveScene({ showGrid: e.target.checked });
$('#grid').onchange = (e) => saveScene({ grid: Math.max(10, Math.min(500, +e.target.value || 70)) });
$('#ox').onchange = (e) => saveScene({ ox: +e.target.value || 0 });
$('#oy').onchange = (e) => saveScene({ oy: +e.target.value || 0 });
for (const b of document.querySelectorAll('[data-goal]')) {
  b.onclick = () => {
    const [team, n] = b.dataset.goal.split(',').map(Number);
    saveScene({ score: state.scene.score.map((v, i) => (i === team ? Math.max(0, v + n) : v)) });
  };
}
$('#resetScore').onclick = () => confirm('Zerar o placar?') && saveScene({ score: [0, 0] });
for (const id of ['#teamA', '#teamB', '#colorA', '#colorB']) {
  $(id).onchange = () => saveScene({
    teams: [$('#teamA').value.trim() || 'Time A', $('#teamB').value.trim() || 'Time B'],
    colors: [$('#colorA').value, $('#colorB').value],
  });
}
for (const id of ['#fw', '#fh']) {
  $(id).onchange = async () => {
    const clamp = (v, min, max, d) => Math.max(min, Math.min(max, Math.round(+v) || d));
    await saveScene({ field: [clamp($('#fw').value, 10, 150, 105), clamp($('#fh').value, 10, 100, 68)] });
    fit();
  };
}
$('#useField').onclick = async () => { await saveScene({ map: null }); fit(); };

// formação 4-4-2 do time da esquerda, em fração do campo; times menores usam os primeiros
const FORMATION = [[.04, .5], [.18, .38], [.18, .62], [.32, .5], [.18, .14], [.18, .86],
  [.32, .25], [.32, .75], [.44, .4], [.44, .6], [.32, .9]];
$('#lineup').onclick = async (e) => {
  if (state.tokens.length && !confirm('Isso apaga os jogadores atuais e monta os times de novo. Continuar?')) return;
  const button = e.target;
  button.disabled = true;
  try {
    const n = Math.max(1, Math.min(11, Math.round(+$('#perTeam').value) || 11));
    const [w, h] = mapSize(), { ox, oy } = cell();
    for (const t of state.tokens) await rpc('delete_token', { p_code: code, p_id: t.id, p_key: key });
    const add = (token, fx, fy) => rpc('save_token', { p_code: code, p_key: key,
      p_token: { ...token, x: snap(fx * w, ox), y: snap(fy * h, oy) } });
    for (const team of [0, 1]) {
      for (let i = 0; i < n; i++) {
        const [fx, fy] = FORMATION[i];
        await add({ team, num: i + 1 }, team ? 1 - fx : fx, fy);
      }
    }
    await add({ ball: true }, .5, .5);
  } finally {
    button.disabled = false;
    await changed();
  }
};
$('#mapFile').onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  toast('Enviando mapa…');
  const map = await upload(file, 3000);
  e.target.value = '';
  await saveScene({ map });
  toast('Mapa enviado');
};

/* ---------- rota: #codigo ou #codigo.chave-do-mestre ---------- */
addEventListener('hashchange', () => location.reload());
[code, key] = location.hash.slice(1).split('.');
if (code) {
  key ||= store.get('rooms', []).find((r) => r.code === code)?.key ?? null;
  // tira a chave do mestre da barra de endereço, para não vazar ao compartilhar a tela
  history.replaceState(null, '', '#' + code);
  enter();
} else showHome();
