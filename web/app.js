import init, { Detector, sample_hsv } from './pkg/portique_chrono.js';

const PROC_MAX = 200;          // côté le plus long de l'image analysée (px)
const STORE_KEY = 'portique-chrono-v1';
const RACE_KEY = 'portique-chrono-course';
const BEEP_FREQ = [880, 660, 1046, 523];

const $ = (id) => document.getElementById(id);
const video = $('video'), overlay = $('overlay'), snap = $('snap'), stage = $('stage');
const octx = overlay.getContext('2d');
const proc = document.createElement('canvas');
const pctx = proc.getContext('2d', { willReadFrequently: true });
const maskCanvas = document.createElement('canvas');
const mctx = maskCanvas.getContext('2d');

// ---------- Réglages persistants ----------
const DEFAULTS = {
  zone: { x: 0, y: 0, w: 1, h: 1 },
  line: null,                  // ligne d'arrivée tracée {x0,y0,x1,y1} (coordonnées image 0‥1) ou null = auto
  axis: 'auto', front: true, nCars: 2, minLap: 1.0, beep: true,
  diff: 60, minPx: 25, hue: 22, sat: 0.30, showMask: false, deviceId: null,
  cars: [1, 2, 3, 4].map((n) => ({ name: `Voiture ${n}`, ref: null })),
};
let S = load();
function load() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY));
    if (s) return { ...structuredClone(DEFAULTS), ...s };
  } catch { /* stockage indisponible */ }
  return structuredClone(DEFAULTS);
}
function save() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(S)); } catch { /* ignore */ }
}

// ---------- État ----------
let det, stream, track;
let mode = null;               // null | 'zone' | 'pick-<i>'
let frozen = false;
let zoneDraft = null;
let lineDraft = null;
let race = [];
let fpsCount = 0, fpsT = performance.now(), fps = 0;
let timeField = null;
let lastStats = new Float32Array(28);
const ST = 7; // valeurs par voiture dans stats()
let lastMask = null, lastPW = 0, lastPH = 0;
let wakeLock = null, audio = null, camLocked = false;

const newRace = () => Array.from({ length: 4 }, () => ({ laps: 0, lastT: null, last: null, best: null, hist: [] }));

function resetRace() {
  race = newRace();
  det?.reset_tracks();
  saveRace();
  renderBoard();
}

// La course est gardée en local : après un rechargement on retrouve tours et temps.
// Le chrono du tour en cours est perdu ; le passage suivant le relance.
function saveRace() {
  try { localStorage.setItem(RACE_KEY, JSON.stringify(race.map((r) => ({ ...r, lastT: null })))); } catch { /* ignore */ }
}
function loadRace() {
  try {
    const r = JSON.parse(localStorage.getItem(RACE_KEY));
    if (Array.isArray(r) && r.length === 4) return r;
  } catch { /* ignore */ }
  return newRace();
}
const raceStarted = () => race.some((r) => r.laps > 0 || r.lastT !== null);

// ---------- Démarrage ----------
$('btnStart').onclick = async () => {
  try {
    await init();
    det = new Detector();
    S.cars.forEach((c, i) => c.ref && det.set_car(i, c.ref.h, c.ref.s, c.ref.v));
    audio = new (window.AudioContext || window.webkitAudioContext)();
    await openCamera(S.deviceId);
    $('start').hidden = true;
    $('app').hidden = false;
    race = loadRace();
    buildBoard();
    if (race.some((r) => r.laps > 0)) showHint('Course précédente restaurée · le prochain passage relance le chrono', 3500);
    applyParams();
    requestWakeLock();
    video.requestVideoFrameCallback(onFrame);
  } catch (e) {
    console.error(e);
    $('startErr').textContent = 'Impossible de démarrer : ' + (e.message || e);
  }
};

async function openCamera(deviceId) {
  stream?.getTracks().forEach((t) => t.stop());
  const v = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 60 } };
  if (deviceId) v.deviceId = { exact: deviceId }; else v.facingMode = { ideal: 'environment' };
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: v, audio: false });
  } catch (e) {
    if (!deviceId) throw e;
    S.deviceId = null; save();
    return openCamera(null);
  }
  track = stream.getVideoTracks()[0];
  video.srcObject = stream;
  await video.play();
  camLocked = false;
  $('btnLock').textContent = '🔒 Bloquer exposition / couleurs / mise au point';
  det?.reset_background();
  timeField = null;
  await fillCameraList();
  setupCameraControls();
}

async function fillCameraList() {
  const sel = $('selCamera');
  const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
  const cur = track.getSettings().deviceId;
  sel.innerHTML = '';
  devs.forEach((d, i) => {
    const o = document.createElement('option');
    o.value = d.deviceId;
    o.textContent = d.label || `Caméra ${i + 1}`;
    o.selected = d.deviceId === cur;
    sel.append(o);
  });
}
$('selCamera').onchange = async (e) => {
  S.deviceId = e.target.value; save();
  await openCamera(S.deviceId);
};

function setupCameraControls() {
  const caps = track.getCapabilities ? track.getCapabilities() : {};
  const st = track.getSettings();
  $('camInfo').textContent =
    `${st.width}×${st.height} à ${Math.round(st.frameRate || 0)} i/s demandées` +
    (caps.frameRate ? ` (max ${Math.round(caps.frameRate.max)})` : '');
  const rng = $('rngExpo');
  if (caps.exposureTime) {
    rng.disabled = false;
    rng.min = caps.exposureTime.min; rng.max = Math.min(caps.exposureTime.max, 333);
    rng.step = caps.exposureTime.step || 1;
    rng.value = st.exposureTime || rng.min;
    $('outExpo').textContent = st.exposureMode === 'manual' ? fmtExpo(rng.value) : 'auto';
  } else {
    rng.disabled = true;
    $('outExpo').textContent = 'non réglable sur cet objectif';
  }
  $('chkTorch').disabled = !caps.torch;
  $('chkTorch').checked = !!st.torch;
}
const fmtExpo = (v) => `${(v / 10).toFixed(1)} ms`; // unité Chrome : 100 µs

$('rngExpo').oninput = async (e) => {
  const v = Number(e.target.value);
  $('outExpo').textContent = fmtExpo(v);
  try { await track.applyConstraints({ advanced: [{ exposureMode: 'manual', exposureTime: v }] }); } catch { /* ignore */ }
};
$('chkTorch').onchange = async (e) => {
  try { await track.applyConstraints({ advanced: [{ torch: e.target.checked }] }); } catch { e.target.checked = false; }
};
$('btnLock').onclick = async () => {
  const caps = track.getCapabilities ? track.getCapabilities() : {};
  const st = track.getSettings();
  const done = [];
  const tryC = async (label, c) => {
    try { await track.applyConstraints({ advanced: [c] }); done.push(label); } catch { /* non supporté */ }
  };
  if (!camLocked) {
    if (caps.exposureMode?.includes('manual'))
      await tryC('exposition', { exposureMode: 'manual', ...(st.exposureTime ? { exposureTime: st.exposureTime } : {}) });
    if (caps.whiteBalanceMode?.includes('manual'))
      await tryC('couleurs', { whiteBalanceMode: 'manual', ...(st.colorTemperature ? { colorTemperature: st.colorTemperature } : {}) });
    if (caps.focusMode?.includes('manual'))
      await tryC('mise au point', { focusMode: 'manual', ...(st.focusDistance != null ? { focusDistance: st.focusDistance } : {}) });
    camLocked = done.length > 0;
    $('btnLock').textContent = camLocked ? `🔓 Débloquer (bloqué : ${done.join(', ')})` : '🔒 Non supporté par cet objectif';
  } else {
    for (const k of ['exposureMode', 'whiteBalanceMode', 'focusMode'])
      if (caps[k]?.includes('continuous')) await tryC(k, { [k]: 'continuous' });
    camLocked = false;
    $('btnLock').textContent = '🔒 Bloquer exposition / couleurs / mise au point';
  }
  setupCameraControls();
};

// ---------- Boucle image par image ----------
function onFrame(now, meta) {
  video.requestVideoFrameCallback(onFrame);
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh) return;

  if (timeField === null) timeField = meta.captureTime ? 'captureTime' : (meta.expectedDisplayTime ? 'expectedDisplayTime' : 'now');
  const t = timeField === 'now' ? now : meta[timeField];

  const z = S.zone;
  const sx = Math.round(z.x * vw), sy = Math.round(z.y * vh);
  const sw = Math.max(8, Math.round(z.w * vw)), sh = Math.max(8, Math.round(z.h * vh));
  const k = Math.min(1, PROC_MAX / Math.max(sw, sh));
  const pw = Math.max(8, Math.round(sw * k)), ph = Math.max(8, Math.round(sh * k));
  if (proc.width !== pw || proc.height !== ph) { proc.width = pw; proc.height = ph; }
  pctx.drawImage(video, sx, sy, sw, sh, 0, 0, pw, ph);
  const img = pctx.getImageData(0, 0, pw, ph);

  const ev = det.process(new Uint8Array(img.data.buffer), pw, ph, t);
  for (let i = 0; i < ev.length; i += 2) onCrossing(ev[i], ev[i + 1]);

  lastStats = det.stats();
  if (S.showMask) { lastMask = det.mask(); lastPW = pw; lastPH = ph; }

  fpsCount++;
  if (now - fpsT >= 1000) {
    fps = (fpsCount * 1000) / (now - fpsT);
    fpsCount = 0; fpsT = now;
    $('fps').textContent = `${fps.toFixed(0)} i/s · ${pw}×${ph}`;
    updateStatus();
    if ($('dlgSettings').open) updateLiveStats();
  }
  drawOverlay();
}

// Sens de passage : imposé dans les réglages, sinon celui détecté au dernier passage
// (par défaut gauche↔droite, ligne verticale).
function isVertical() {
  if (S.axis === 'h') return false;
  if (S.axis === 'v') return true;
  return det?.last_axis() === 2;
}

function applyParams() {
  det.set_params(S.diff, S.minPx, S.hue, S.sat, 0.15, S.minLap * 1000, { auto: 0, h: 1, v: 2 }[S.axis] ?? 0);
  det.set_front(S.front !== false);
  applyLine();
}

// La ligne est enregistrée en coordonnées image ; le détecteur la veut en coordonnées de zone.
function applyLine() {
  const l = S.line, z = S.zone;
  if (!l) { det.clear_line(); return; }
  det.set_line((l.x0 - z.x) / z.w, (l.y0 - z.y) / z.h, (l.x1 - z.x) / z.w, (l.y1 - z.y) / z.h);
}

function updateStatus() {
  const el = $('status');
  const missing = S.cars.slice(0, S.nCars).some((c) => !c.ref);
  const started = race.slice(0, S.nCars).some((r) => r.lastT !== null);
  if (det.is_learning()) { el.textContent = 'Apprentissage du fond… (piste vide)'; el.className = 'warn'; }
  else if (missing) { el.textContent = 'Choisis la couleur de chaque voiture (🎯)'; el.className = 'warn'; }
  else if (!started) { el.textContent = 'Prêt — le 1er passage lance le chrono'; el.className = 'ok'; }
  else { el.textContent = 'Course en cours'; el.className = 'ok'; }
}

// ---------- Tours ----------
function onCrossing(i, t) {
  if (i >= S.nCars) return;
  const r = race[i];
  if (r.lastT === null) {
    r.lastT = t;
    beep(i, false);
    flash(i, false);
    renderCar(i);
    return;
  }
  const lap = (t - r.lastT) / 1000;
  r.lastT = t;
  r.laps++;
  r.last = lap;
  const isBest = r.best === null || lap < r.best;
  if (isBest) r.best = lap;
  r.hist.unshift({ n: r.laps, lap });
  if (r.hist.length > 50) r.hist.pop();
  beep(i, isBest && r.laps > 1);
  flash(i, isBest && r.laps > 1);
  renderCar(i);
  saveRace();
}

const fmt = (s) => (s == null ? '–' : s < 60 ? `${s.toFixed(3)} s` : `${Math.floor(s / 60)}:${(s % 60).toFixed(3).padStart(6, '0')}`);

function buildBoard() {
  const board = $('board');
  board.innerHTML = '';
  for (let i = 0; i < S.nCars; i++) {
    const el = $('tplCar').content.firstElementChild.cloneNode(true);
    el.dataset.i = i;
    const name = el.querySelector('.name');
    name.value = S.cars[i].name;
    name.onchange = () => { S.cars[i].name = name.value || `Voiture ${i + 1}`; save(); };
    el.querySelector('.pick').onclick = () => setMode(mode === `pick-${i}` ? null : `pick-${i}`);
    board.append(el);
  }
  renderBoard();
}

function renderBoard() { for (let i = 0; i < S.nCars; i++) renderCar(i); }

function renderCar(i) {
  const el = document.querySelector(`.car[data-i="${i}"]`);
  if (!el || !race[i]) return;
  const r = race[i], ref = S.cars[i].ref;
  const css = ref ? hsvCss(ref) : '#888';
  el.style.setProperty('--c', css);
  const sw = el.querySelector('.swatch');
  sw.classList.toggle('set', !!ref);
  sw.style.setProperty('--sw', css);
  el.querySelector('.n').textContent = r.laps;
  el.querySelector('.last').textContent = fmt(r.last);
  el.querySelector('.best').textContent = fmt(r.best);
  el.querySelector('.history').innerHTML = r.hist
    .map((h) => `<li class="${h.lap === r.best ? 'b' : ''}">${h.n}. ${fmt(h.lap)}</li>`).join('');
}

function flash(i, best) {
  const el = document.querySelector(`.car[data-i="${i}"]`);
  if (!el) return;
  const c = best ? 'flash-best' : 'flash';
  el.classList.add(c);
  setTimeout(() => el.classList.remove(c), best ? 700 : 250);
}

function beep(i, best) {
  if (!S.beep || !audio) return;
  const play = (f, at, d) => {
    const o = audio.createOscillator(), g = audio.createGain();
    o.frequency.value = f; o.type = 'square';
    g.gain.setValueAtTime(0.12, at); g.gain.exponentialRampToValueAtTime(0.001, at + d);
    o.connect(g).connect(audio.destination);
    o.start(at); o.stop(at + d);
  };
  const t0 = audio.currentTime, f = BEEP_FREQ[i] || 700;
  play(f, t0, 0.12);
  if (best) play(f * 1.5, t0 + 0.14, 0.18);
}

// ---------- Couleurs ----------
function hsvCss({ h, s, v }) {
  const f = (n) => { const k = (n + h / 60) % 6; return v - v * s * Math.max(0, Math.min(k, 4 - k, 1)); };
  return `rgb(${Math.round(f(5) * 255)},${Math.round(f(3) * 255)},${Math.round(f(1) * 255)})`;
}

function pickColor(i, p) {
  const vw = video.videoWidth, vh = video.videoHeight;
  let src = snap;
  if (!frozen) {
    const c = document.createElement('canvas');
    c.width = vw; c.height = vh;
    c.getContext('2d').drawImage(video, 0, 0);
    src = c;
  }
  const data = src.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, vw, vh).data;
  const r = Math.max(2, Math.round(Math.min(vw, vh) * 0.006));
  const [h, s, v] = sample_hsv(new Uint8Array(data.buffer), vw, vh, Math.round(p.x * vw), Math.round(p.y * vh), r);
  S.cars[i].ref = { h, s, v };
  det.set_car(i, h, s, v);
  save();
  renderCar(i);
  setMode(null);
  showHint(s < 0.25
    ? 'Couleur peu saturée : détection par luminosité (moins fiable)'
    : `Couleur enregistrée pour ${S.cars[i].name}`, 2500);
}

// ---------- Modes zone / pipette / figer ----------
function setMode(m) {
  mode = m;
  $('btnZone').classList.toggle('active', m === 'zone');
  $('btnLine').classList.toggle('active', m === 'line');
  document.querySelectorAll('.car .pick').forEach((b, i) => b.classList.toggle('active', m === `pick-${i}`));
  if (m === 'zone') showHint('Trace la zone au doigt · re-appuie sur Zone = image entière');
  else if (m === 'line') showHint('Trace la ligne d\'arrivée au doigt · re-appuie = ligne auto');
  else if (m?.startsWith('pick-')) {
    const i = Number(m.slice(5));
    showHint(`Touche ${S.cars[i].name} sur l'image (❄ Figer aide)`);
  } else showHint(null);
}

let hintTimer;
function showHint(text, ms) {
  clearTimeout(hintTimer);
  $('hint').hidden = !text;
  $('hint').textContent = text || '';
  if (ms) hintTimer = setTimeout(() => { if (!mode) $('hint').hidden = true; }, ms);
}

$('btnZone').onclick = () => {
  if (mode === 'zone') {
    S.zone = { x: 0, y: 0, w: 1, h: 1 };
    save(); det.reset_background(); applyParams(); setMode(null);
  } else setMode('zone');
};

$('btnLine').onclick = () => {
  if (mode === 'line') {
    S.line = null;
    save(); applyLine(); setMode(null);
    showHint('Ligne automatique (milieu de la zone)', 1500);
  } else setMode('line');
};

$('btnFreeze').onclick = () => {
  frozen = !frozen;
  if (frozen) {
    snap.width = video.videoWidth; snap.height = video.videoHeight;
    snap.getContext('2d', { willReadFrequently: true }).drawImage(video, 0, 0);
  }
  snap.hidden = !frozen;
  $('btnFreeze').classList.toggle('active', frozen);
};

$('btnBg').onclick = () => { det.reset_background(); showHint('Apprentissage du fond : laisse la piste vide', 1500); };
$('btnReset').onclick = () => {
  if (raceStarted() && !confirm('Remettre la course à zéro ?')) return;
  resetRace();
  showHint('Course remise à zéro', 1200);
};

function videoRect() {
  const cw = stage.clientWidth, ch = stage.clientHeight;
  const vw = video.videoWidth || 16, vh = video.videoHeight || 9;
  const s = Math.min(cw / vw, ch / vh);
  const dw = vw * s, dh = vh * s;
  return { ox: (cw - dw) / 2, oy: (ch - dh) / 2, dw, dh };
}
function toNorm(e) {
  const b = stage.getBoundingClientRect(), r = videoRect();
  const cl = (v) => Math.min(1, Math.max(0, v));
  return { x: cl((e.clientX - b.left - r.ox) / r.dw), y: cl((e.clientY - b.top - r.oy) / r.dh) };
}

overlay.addEventListener('pointerdown', (e) => {
  if (mode === 'zone') {
    overlay.setPointerCapture(e.pointerId);
    const p = toNorm(e);
    zoneDraft = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
  } else if (mode === 'line') {
    overlay.setPointerCapture(e.pointerId);
    const p = toNorm(e);
    lineDraft = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
  } else if (mode?.startsWith('pick-')) {
    pickColor(Number(mode.slice(5)), toNorm(e));
  }
});
overlay.addEventListener('pointermove', (e) => {
  const d = zoneDraft || lineDraft;
  if (!d) return;
  const p = toNorm(e);
  d.x1 = p.x; d.y1 = p.y;
});
overlay.addEventListener('pointerup', () => {
  if (lineDraft) {
    const l = lineDraft;
    lineDraft = null;
    if (Math.hypot(l.x1 - l.x0, l.y1 - l.y0) < 0.05) return;
    S.line = l;
    save(); applyLine(); setMode(null);
    showHint('Ligne d\'arrivée enregistrée', 1500);
    return;
  }
  if (!zoneDraft) return;
  const d = zoneDraft;
  zoneDraft = null;
  const z = { x: Math.min(d.x0, d.x1), y: Math.min(d.y0, d.y1), w: Math.abs(d.x1 - d.x0), h: Math.abs(d.y1 - d.y0) };
  if (z.w < 0.03 || z.h < 0.03) return;
  S.zone = z;
  save(); det.reset_background(); applyParams(); setMode(null);
  showHint('Zone enregistrée · apprentissage du fond', 1500);
});

// ---------- Dessin ----------
function drawOverlay() {
  const dpr = window.devicePixelRatio || 1;
  const cw = stage.clientWidth, ch = stage.clientHeight;
  if (overlay.width !== Math.round(cw * dpr) || overlay.height !== Math.round(ch * dpr)) {
    overlay.width = Math.round(cw * dpr); overlay.height = Math.round(ch * dpr);
  }
  octx.setTransform(dpr, 0, 0, dpr, 0, 0);
  octx.clearRect(0, 0, cw, ch);
  const r = videoRect();
  const z = zoneDraft
    ? { x: Math.min(zoneDraft.x0, zoneDraft.x1), y: Math.min(zoneDraft.y0, zoneDraft.y1), w: Math.abs(zoneDraft.x1 - zoneDraft.x0), h: Math.abs(zoneDraft.y1 - zoneDraft.y0) }
    : S.zone;
  const zx = r.ox + z.x * r.dw, zy = r.oy + z.y * r.dh, zw = z.w * r.dw, zh = z.h * r.dh;

  // assombrit l'extérieur de la zone
  octx.fillStyle = 'rgba(0,0,0,0.45)';
  octx.beginPath();
  octx.rect(r.ox, r.oy, r.dw, r.dh);
  octx.rect(zx, zy, zw, zh);
  octx.fill('evenodd');

  if (S.showMask && lastMask && !zoneDraft) {
    if (maskCanvas.width !== lastPW || maskCanvas.height !== lastPH) { maskCanvas.width = lastPW; maskCanvas.height = lastPH; }
    const id = mctx.createImageData(lastPW, lastPH);
    const cols = S.cars.map((c) => (c.ref ? hsvRgb(c.ref) : [255, 255, 255]));
    for (let p = 0; p < lastMask.length; p++) {
      const m = lastMask[p];
      if (!m) continue;
      const c = m === 255 ? [255, 255, 255] : cols[m - 1];
      id.data[p * 4] = c[0]; id.data[p * 4 + 1] = c[1]; id.data[p * 4 + 2] = c[2];
      id.data[p * 4 + 3] = m === 255 ? 110 : 230;
    }
    mctx.putImageData(id, 0, 0);
    octx.imageSmoothingEnabled = false;
    octx.drawImage(maskCanvas, zx, zy, zw, zh);
  }

  octx.lineWidth = 2;
  octx.strokeStyle = mode === 'zone' ? '#ffcc33' : 'rgba(255,255,255,0.8)';
  octx.strokeRect(zx, zy, zw, zh);

  // ligne d'arrivée
  if (!zoneDraft) {
    const l = lineDraft || S.line;
    octx.setLineDash([8, 6]);
    octx.lineWidth = 3;
    octx.strokeStyle = '#ffcc33';
    octx.beginPath();
    if (l) {
      const ax = r.ox + l.x0 * r.dw, ay = r.oy + l.y0 * r.dh, bx = r.ox + l.x1 * r.dw, by = r.oy + l.y1 * r.dh;
      octx.moveTo(ax, ay); octx.lineTo(bx, by);
      octx.stroke();
      octx.setLineDash([]);
      octx.fillStyle = '#ffcc33';
      for (const [x, y] of [[ax, ay], [bx, by]]) { octx.beginPath(); octx.arc(x, y, 5, 0, Math.PI * 2); octx.fill(); }
    } else {
      if (isVertical()) { octx.moveTo(zx, zy + zh / 2); octx.lineTo(zx + zw, zy + zh / 2); }
      else { octx.moveTo(zx + zw / 2, zy); octx.lineTo(zx + zw / 2, zy + zh); }
      octx.stroke();
    }
    octx.setLineDash([]);
    octx.lineWidth = 2;

    // voitures détectées : cadre + point (avant ou centre)
    for (let i = 0; i < S.nCars; i++) {
      const o = i * ST, n = lastStats[o];
      if (n < S.minPx || !S.cars[i].ref) continue;
      const col = hsvCss(S.cars[i].ref);
      const bx0 = zx + lastStats[o + 3] * zw, by0 = zy + lastStats[o + 4] * zh;
      const bx1 = zx + lastStats[o + 5] * zw, by1 = zy + lastStats[o + 6] * zh;
      octx.strokeStyle = col;
      octx.lineWidth = 2;
      octx.strokeRect(bx0 - 2, by0 - 2, bx1 - bx0 + 4, by1 - by0 + 4);
      if (S.front === false) {
        const x = zx + lastStats[o + 1] * zw, y = zy + lastStats[o + 2] * zh;
        octx.fillStyle = col;
        octx.strokeStyle = '#fff';
        octx.beginPath(); octx.arc(x, y, 7, 0, Math.PI * 2); octx.fill(); octx.stroke();
      }
    }
  }
}
function hsvRgb(ref) { return hsvCss(ref).match(/\d+/g).map(Number); }

// ---------- Réglages ----------
function bindRange(id, outId, key, fmtFn = (v) => v) {
  const el = $(id), out = $(outId);
  el.value = S[key];
  out.textContent = fmtFn(S[key]);
  el.oninput = () => {
    S[key] = Number(el.value);
    out.textContent = fmtFn(S[key]);
    save(); applyParams();
  };
}
bindRange('rngDiff', 'outDiff', 'diff');
bindRange('rngMinPx', 'outMinPx', 'minPx');
bindRange('rngHue', 'outHue', 'hue');
bindRange('rngSat', 'outSat', 'sat', (v) => v.toFixed(2));
bindRange('rngMinLap', 'outMinLap', 'minLap', (v) => v.toFixed(1));

$('selAxis').value = S.axis;
$('selAxis').onchange = (e) => { S.axis = e.target.value; save(); applyParams(); };
$('selCars').value = String(S.nCars);
$('selCars').onchange = (e) => { S.nCars = Number(e.target.value); save(); buildBoard(); };
$('chkBeep').checked = S.beep;
$('chkBeep').onchange = (e) => { S.beep = e.target.checked; save(); };
$('chkFront').checked = S.front !== false;
$('chkFront').onchange = (e) => { S.front = e.target.checked; save(); applyParams(); };
$('chkMask').checked = S.showMask;
$('chkMask').onchange = (e) => { S.showMask = e.target.checked; save(); };
$('btnSettings').onclick = () => { setupCameraControls(); updateLiveStats(); $('dlgSettings').showModal(); };
$('btnFull').onclick = () => document.documentElement.requestFullscreen?.().catch(() => {});

function updateLiveStats() {
  const lines = [];
  for (let i = 0; i < S.nCars; i++) lines.push(`${S.cars[i].name} : ${lastStats[i * ST] | 0} px (seuil ${S.minPx})`);
  lines.push(`Images analysées : ${fps.toFixed(0)} par seconde`);
  $('liveStats').textContent = lines.join('\n');
}

// Demande confirmation avant de quitter / recharger pendant une course
window.addEventListener('beforeunload', (e) => {
  if (!$('app').hidden && raceStarted()) { e.preventDefault(); e.returnValue = ''; }
});

// ---------- Écran toujours allumé ----------
async function requestWakeLock() {
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* ignore */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && !$('app').hidden) requestWakeLock();
});
