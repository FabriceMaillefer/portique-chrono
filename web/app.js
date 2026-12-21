import init, { Detector, sample_hsv } from './pkg/portique_chrono.js';
import * as db from './db.js';

const PROC_MAX = 200;          // côté le plus long de l'image analysée (px)
const SHOT_W = 640;            // largeur des images clés enregistrées
const STORE_KEY = 'portique-chrono-v1';
const RACE_KEY = 'portique-chrono-course';
const ST = 7;                  // valeurs par voiture dans det.stats()
const BEEP_FREQ = [880, 660, 1046, 523];
const MEDALS = ['🥇', '🥈', '🥉', '4'];

const $ = (id) => document.getElementById(id);
const video = $('video'), overlay = $('overlay'), snap = $('snap'), stage = $('stage');
const octx = overlay.getContext('2d');
const proc = document.createElement('canvas');
const pctx = proc.getContext('2d', { willReadFrequently: true });
const maskCanvas = document.createElement('canvas');
const mctx = maskCanvas.getContext('2d');

// ================= Réglages persistants =================
const DEFAULTS = {
  zone: { x: 0, y: 0, w: 1, h: 1 }, line: null,
  axis: 'auto', front: true, nCars: 2, minLap: 1.0, beep: true,
  diff: 60, minPx: 25, hue: 22, sat: 0.30, showMask: false, deviceId: null,
  mode: 'libre', raceLaps: 10, firstLap: false, falseStart: true, fsSens: 0.04, randomHold: true, saveShots: true,
  cars: [
    { name: 'Rouge', ref: null }, { name: 'Bleue', ref: null },
    { name: 'Voiture 3', ref: null }, { name: 'Voiture 4', ref: null },
  ],
};
let S = load();
function load() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY));
    if (s) return { ...structuredClone(DEFAULTS), ...s };
  } catch { /* stockage indisponible */ }
  return structuredClone(DEFAULTS);
}
function save() { try { localStorage.setItem(STORE_KEY, JSON.stringify(S)); } catch { /* ignore */ } }

// ================= État =================
let det, stream, track;
let tool = null;               // null | 'zone' | 'line' | 'pick-<i>'
let frozen = false, zoneDraft = null, lineDraft = null;
let fpsCount = 0, fpsT = performance.now(), fps = 0, timeField = null;
let lastStats = new Float32Array(4 * ST);
let lastMask = null, lastPW = 0, lastPH = 0;
let wakeLock = null, audio = null, camLocked = false;

// Course
let phase = 'idle';            // libre : 'running' ; course : idle | countdown | running | finished
let race = [];                 // état par voiture
let goT = null;                // instant de l'extinction des feux
let finishCount = 0;
let raceRec = null;            // enregistrement dans l'historique
let cdTimers = [];
let fsBase = null, fsCount = [0, 0, 0, 0];

const newCar = () => ({ laps: 0, lastT: null, last: null, best: null, hist: [], started: false,
  finished: false, place: null, total: null, fs: false });

// ================= Démarrage =================
$('btnStart').onclick = async () => {
  try {
    await init();
    det = new Detector();
    S.cars.forEach((c, i) => c.ref && det.set_car(i, c.ref.h, c.ref.s, c.ref.v));
    audio = new (window.AudioContext || window.webkitAudioContext)();
    await openCamera(S.deviceId);
    $('start').hidden = true;
    $('app').hidden = false;
    applyParams();
    setMode(S.mode, true);
    buildSetup();
    requestWakeLock();
    db.persist();
    startFrameLoop();
    setInterval(cameraWatchdog, 1000);
    requestAnimationFrame(tickClock);
  } catch (e) {
    console.error(e);
    $('startErr').textContent = 'Impossible de démarrer : ' + (e.message || e);
  }
};

// ================= Caméra =================
async function openCamera(deviceId) {
  if (stream) {
    // iPhone (WebKit) : il faut libérer complètement l'ancienne caméra et attendre
    // un instant avant d'en redemander une, sinon la nouvelle reste noire.
    stream.getTracks().forEach((t) => t.stop());
    video.pause();
    video.srcObject = null;
    stream = null;
    await new Promise((r) => setTimeout(r, 300));
  }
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
  track.addEventListener('ended', () => cameraProblem('La caméra s\'est arrêtée'));
  video.srcObject = stream;
  await video.play();
  lastFrameAt = performance.now();
  if (det) startFrameLoop();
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
    o.value = d.deviceId; o.textContent = d.label || `Caméra ${i + 1}`; o.selected = d.deviceId === cur;
    sel.append(o);
  });
}
$('selCamera').onchange = async (e) => { S.deviceId = e.target.value; save(); await openCamera(S.deviceId); };

function setupCameraControls() {
  const caps = track.getCapabilities ? track.getCapabilities() : {};
  const st = track.getSettings();
  $('camInfo').textContent = `${st.width}×${st.height} à ${Math.round(st.frameRate || 0)} i/s` +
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

// ================= Boucle image par image =================
const ring = [document.createElement('canvas'), document.createElement('canvas')];
let ringI = 0, ringN = 0;
let pendingShots = [];

// Une seule boucle active : chaque (re)démarrage invalide la précédente.
let loopGen = 0, rvfcHandle = null, lastFrameAt = 0;
function startFrameLoop() {
  if (rvfcHandle !== null) video.cancelVideoFrameCallback?.(rvfcHandle);
  const gen = ++loopGen;
  const cb = (now, meta) => {
    if (gen !== loopGen) return;
    rvfcHandle = video.requestVideoFrameCallback(cb);
    lastFrameAt = performance.now();
    onFrame(now, meta);
  };
  rvfcHandle = video.requestVideoFrameCallback(cb);
}

// ---------- Surveillance de la caméra ----------
// Plus d'image depuis 2 s : relance la lecture, puis rouvre la caméra (3 essais).
let recovering = false, recoverTries = 0;
function cameraWatchdog() {
  if ($('app').hidden || document.visibilityState !== 'visible' || recovering) return;
  const stalled = performance.now() - lastFrameAt > 2000;
  const ended = !track || track.readyState === 'ended';
  if (stalled || ended) cameraProblem(ended ? 'La caméra s\'est arrêtée' : 'La caméra ne donne plus d\'image');
  else if (!$('camAlert').hidden && recoverTries === 0) $('camAlert').hidden = true;
}

async function cameraProblem(why) {
  if (recovering || $('app').hidden) return;
  recovering = true;
  showCamAlert(`⚠ ${why} · reconnexion…`, false);
  try {
    // 1) simple reprise de la lecture (vidéo mise en pause par le système)
    if (track && track.readyState === 'live') {
      await video.play().catch(() => {});
      startFrameLoop();
      await sleep(1500);
      if (performance.now() - lastFrameAt < 1000) return recovered();
    }
    // 2) on rouvre la caméra
    recoverTries++;
    await openCamera(S.deviceId);
    await sleep(1500);
    if (performance.now() - lastFrameAt < 1000) return recovered();
    throw new Error('toujours pas d\'image');
  } catch (e) {
    console.warn('caméra', e);
    if (recoverTries >= 3) {
      showCamAlert('⚠ Caméra indisponible. Ferme les autres applis qui l\'utilisent puis relance.', true);
    } else {
      recovering = false;
      setTimeout(() => cameraProblem(why), 1000);
      return;
    }
  }
  recovering = false;
}
function recovered() {
  recovering = false;
  recoverTries = 0;
  showCamAlert('✓ Caméra reconnectée', false);
  if (raceBusy()) toast('Des passages ont pu être manqués pendant la coupure', 4000);
  setTimeout(() => { if (!recovering) $('camAlert').hidden = true; }, 2000);
}
function showCamAlert(text, withButton) {
  $('camAlertText').textContent = text;
  $('btnCamRetry').hidden = !withButton;
  $('camAlert').hidden = false;
}
$('btnCamRetry').onclick = () => { recoverTries = 0; recovering = false; cameraProblem('Relance demandée'); };
$('btnCamRestart').onclick = () => { recoverTries = 0; recovering = false; cameraProblem('Relance demandée'); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function onFrame(now, meta) {
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh) return;
  if (timeField === null) timeField = meta.captureTime ? 'captureTime' : (meta.expectedDisplayTime ? 'expectedDisplayTime' : 'now');
  const t = timeField === 'now' ? now : meta[timeField];

  // Image réduite gardée pour les images clés (2 dernières)
  const recording = pendingShots.length > 0 ||
    (S.saveShots && (S.mode === 'libre' || phase === 'running' || phase === 'countdown'));
  if (recording) {
    const c = ring[ringI];
    const sh = Math.round((SHOT_W * vh) / vw);
    if (c.width !== SHOT_W || c.height !== sh) { c.width = SHOT_W; c.height = sh; ringN = 0; }
    c.getContext('2d').drawImage(video, 0, 0, SHOT_W, sh);
    ringN = Math.min(2, ringN + 1);
    for (const s of pendingShots) s.canvases.push(copyCanvas(c));
    pendingShots = pendingShots.filter((s) => { if (s.canvases.length >= 3) { finishShot(s); return false; } return true; });
  }

  // Analyse de la zone
  const z = S.zone;
  const sx = Math.round(z.x * vw), sy = Math.round(z.y * vh);
  const sw = Math.max(8, Math.round(z.w * vw)), sh = Math.max(8, Math.round(z.h * vh));
  const k = Math.min(1, PROC_MAX / Math.max(sw, sh));
  const pw = Math.max(8, Math.round(sw * k)), ph = Math.max(8, Math.round(sh * k));
  if (proc.width !== pw || proc.height !== ph) { proc.width = pw; proc.height = ph; }
  pctx.drawImage(video, sx, sy, sw, sh, 0, 0, pw, ph);
  const img = pctx.getImageData(0, 0, pw, ph);
  const ev = det.process(new Uint8Array(img.data.buffer), pw, ph, t);
  lastStats = det.stats();
  if (S.showMask) { lastMask = det.mask(); lastPW = pw; lastPH = ph; }

  for (let i = 0; i < ev.length; i += 2) onCrossing(ev[i], ev[i + 1]);
  if (phase === 'countdown') watchFalseStart();
  if (recording) ringI ^= 1;

  fpsCount++;
  if (now - fpsT >= 1000) {
    fps = (fpsCount * 1000) / (now - fpsT);
    fpsCount = 0; fpsT = now;
    $('fps').textContent = `${fps.toFixed(0)} i/s`;
    updateStatus();
    if (document.body.dataset.tab === 'settings') updateLiveStats();
  }
  drawOverlay();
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
function isVertical() {
  if (S.axis === 'h') return false;
  if (S.axis === 'v') return true;
  return det?.last_axis() === 2;
}

function updateStatus() {
  const el = $('status');
  const missing = S.cars.slice(0, S.nCars).some((c) => !c.ref);
  if (det.is_learning()) { el.textContent = 'Apprentissage du fond… piste vide'; el.className = 'status warn'; }
  else if (missing) { el.textContent = 'Choisis les couleurs dans 🎥 Caméra'; el.className = 'status warn'; }
  else { el.textContent = ''; el.className = 'status'; }
}

// ================= Modes Libre / Course =================
document.querySelectorAll('#modeSeg button').forEach((b) => {
  b.onclick = () => {
    if (b.dataset.mode === S.mode) return;
    if (raceBusy() && !confirm('Arrêter la course en cours ?')) return;
    setMode(b.dataset.mode);
  };
});
const raceBusy = () => phase === 'countdown' || (S.mode === 'course' && phase === 'running');

function setMode(m, initial = false) {
  cancelCountdown();
  S.mode = m; save();
  document.body.classList.toggle('mode-course', m === 'course');
  document.querySelectorAll('#modeSeg button').forEach((b) => b.classList.toggle('on', b.dataset.mode === m));
  raceRec = null; goT = null; finishCount = 0;
  if (m === 'libre') {
    phase = 'running';
    race = initial ? loadLibre() : Array.from({ length: 4 }, newCar);
  } else {
    phase = 'idle';
    race = Array.from({ length: 4 }, newCar);
  }
  det.reset_tracks();
  buildBoard();
  renderBar();
}

// La séance libre est gardée en local : après un rechargement on retrouve tours et temps.
function saveLibre() {
  if (S.mode !== 'libre') return;
  try { localStorage.setItem(RACE_KEY, JSON.stringify(race.map((r) => ({ ...r, lastT: null })))); } catch { /* ignore */ }
}
function loadLibre() {
  try {
    const r = JSON.parse(localStorage.getItem(RACE_KEY));
    if (Array.isArray(r) && r.length === 4) {
      if (r.some((c) => c.laps > 0)) toast('Séance précédente restaurée · le prochain passage relance le chrono');
      return r.map((c) => ({ ...newCar(), ...c }));
    }
  } catch { /* ignore */ }
  return Array.from({ length: 4 }, newCar);
}

function renderBar() {
  const bar = $('raceBar');
  if (S.mode === 'libre') {
    bar.innerHTML = '<button class="btn xl" id="bReset">⏹ Remettre à zéro</button>';
    $('bReset').onclick = () => {
      if (race.some((r) => r.laps > 0) && !confirm('Remettre la séance à zéro ?')) return;
      race = Array.from({ length: 4 }, newCar); raceRec = null;
      det.reset_tracks(); saveLibre(); renderBoard();
    };
  } else if (phase === 'idle') {
    bar.innerHTML = `<span class="stepper"><button id="bMinus">−</button><b id="bLaps">${S.raceLaps}<small>tours</small></b><button id="bPlus">+</button></span>
      <button class="btn go xl" id="bGo">▶ Départ</button>`;
    const step = (d) => { S.raceLaps = Math.max(1, Math.min(99, S.raceLaps + d)); save(); $('bLaps').innerHTML = `${S.raceLaps}<small>tours</small>`; renderBoard(); };
    holdRepeat($('bMinus'), () => step(-1));
    holdRepeat($('bPlus'), () => step(1));
    $('bGo').onclick = startCountdown;
  } else if (phase === 'running' || phase === 'countdown') {
    bar.innerHTML = '<button class="btn danger xl" id="bStop">■ Arrêter la course</button>';
    $('bStop').onclick = () => { if (confirm('Arrêter la course ?')) endRace('arrêtée'); };
  } else {
    bar.innerHTML = `<button class="btn xl" id="bRes">🏆 Résultats</button><button class="btn primary xl" id="bNew">↺ Nouvelle</button>`;
    $('bRes').onclick = showResults;
    $('bNew').onclick = newRace;
  }
}

// appui long = répétition
function holdRepeat(el, fn) {
  let t1, t2;
  const stop = () => { clearTimeout(t1); clearInterval(t2); };
  el.addEventListener('pointerdown', () => { fn(); t1 = setTimeout(() => { t2 = setInterval(fn, 90); }, 450); });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => el.addEventListener(ev, stop));
}

function newRace() {
  $('dlgResults').close();
  phase = 'idle'; goT = null; raceRec = null; finishCount = 0;
  race = Array.from({ length: 4 }, newCar);
  det.reset_tracks();
  renderBoard(); renderBar();
}

// ================= Départ (feux) =================
function startCountdown() {
  if (S.cars.slice(0, S.nCars).some((c) => !c.ref)) {
    toast('Choisis d\'abord la couleur de chaque voiture');
    switchTab('camera');
    return;
  }
  if (det.is_learning()) { toast('Attends la fin de l\'apprentissage du fond'); return; }
  $('falseStart').hidden = true;
  race = Array.from({ length: 4 }, newCar);
  finishCount = 0; goT = null; raceRec = null;
  phase = 'countdown';
  fsBase = null; fsCount = [0, 0, 0, 0];
  renderBoard(); renderBar();
  const lights = document.querySelectorAll('.lights i');
  lights.forEach((l) => l.classList.remove('on'));
  document.querySelector('.lights').classList.remove('go');
  $('cdText').textContent = 'Prêts…'; $('cdText').className = '';
  $('cdSub').textContent = 'Ne bougez pas avant l\'extinction des feux';
  $('countdown').hidden = false;
  audio?.resume();
  for (let k = 0; k < 5; k++) {
    cdTimers.push(setTimeout(() => {
      lights[k].classList.add('on');
      $('cdText').textContent = String(5 - k);
      tone(520, 0.12);
    }, 1000 + k * 1000));
  }
  // 5e feu allumé à 5 s, puis attente (aléatoire ou 1 s) avant l'extinction
  const hold = S.randomHold ? 300 + Math.random() * 2200 : 1000;
  cdTimers.push(setTimeout(go, 5000 + hold));
}

function go() {
  cdTimers = [];
  goT = performance.now();
  phase = 'running';
  document.querySelectorAll('.lights i').forEach((l) => l.classList.remove('on'));
  document.querySelector('.lights').classList.add('go');
  $('cdText').textContent = 'GO !'; $('cdText').className = 'go';
  $('cdSub').textContent = '';
  tone(1046, 0.5);
  setTimeout(() => { if (phase === 'running') $('countdown').hidden = true; }, 900);
  raceRec = {
    id: Date.now(), date: new Date().toISOString(), mode: 'course', target: S.raceLaps, status: 'en cours',
    cars: S.cars.slice(0, S.nCars).map((c) => ({ name: c.name, color: c.ref ? hsvCss(c.ref) : '#888' })),
    results: [], falseStarts: [], shots: 0,
  };
  db.putRace(raceRec).catch(() => {});
  renderBar();
}

function cancelCountdown() {
  cdTimers.forEach(clearTimeout); cdTimers = [];
  $('countdown').hidden = true;
  if (phase === 'countdown') { phase = 'idle'; renderBar(); }
}
$('btnCdCancel').onclick = cancelCountdown;

// Pendant les feux : une voiture qui bouge, apparaît ou disparaît = faux départ.
function watchFalseStart() {
  if (!S.falseStart) return;
  const cur = [];
  for (let i = 0; i < S.nCars; i++) {
    const o = i * ST;
    cur.push({ present: lastStats[o] >= S.minPx, x: lastStats[o + 1], y: lastStats[o + 2] });
  }
  if (!fsBase) { fsBase = cur; return; }
  for (let i = 0; i < S.nCars; i++) {
    if (!S.cars[i].ref) continue;
    const a = fsBase[i], b = cur[i];
    const moved = a.present !== b.present || (a.present && Math.hypot(a.x - b.x, a.y - b.y) > S.fsSens);
    fsCount[i] = moved ? fsCount[i] + 1 : 0;
    if (fsCount[i] >= 3) { falseStart(i); return; }
  }
}

function falseStart(i) {
  if (phase !== 'countdown' && phase !== 'running') return;
  if (!S.falseStart && phase === 'countdown') return;
  cdTimers.forEach(clearTimeout); cdTimers = [];
  phase = 'idle';
  race[i].fs = true;
  $('countdown').hidden = true;
  $('fsWho').textContent = S.cars[i].name;
  $('fsWho').style.color = S.cars[i].ref ? hsvCss(S.cars[i].ref) : '';
  $('fsImg').removeAttribute('src');
  tone(220, 0.7, 'sawtooth');
  $('falseStart').hidden = false;

  // Enregistre le faux départ dans l'historique, avec ses images.
  const rec = {
    id: Date.now(), date: new Date().toISOString(), mode: 'course', target: S.raceLaps, status: 'faux départ',
    cars: S.cars.slice(0, S.nCars).map((c) => ({ name: c.name, color: c.ref ? hsvCss(c.ref) : '#888' })),
    results: [], falseStarts: [{ car: i, name: S.cars[i].name }], shots: 0,
  };
  db.putRace(rec).catch(() => {});
  if (ringN > 0) {
    const cur = ring[ringI];
    const label = `FAUX DÉPART · ${S.cars[i].name}`;
    const preview = copyCanvas(cur);
    annotate(preview, i, label, '#ff4545');
    $('fsImg').src = preview.toDataURL('image/jpeg', 0.8);
    queueShot({ raceRec: rec, car: i, lap: 0, lapTime: null, t: performance.now(), kind: 'faux départ',
      label, canvases: [copyCanvas(ring[ringI ^ 1]), copyCanvas(cur)] });
  }
  renderBoard(); renderBar();
}
$('btnFsRestart').onclick = () => { $('falseStart').hidden = true; startCountdown(); };
$('btnFsClose').onclick = () => { $('falseStart').hidden = true; newRace(); };

// ================= Passages =================
function onCrossing(i, t) {
  if (i >= S.nCars) return;
  if (S.mode === 'libre') return libreCrossing(i, t);
  if (phase === 'countdown') return falseStart(i);
  if (phase !== 'running') return;
  if (t < goT) return falseStart(i); // passage avant l'extinction des feux
  const r = race[i];
  if (r.finished) return;
  let lapTime = null;
  if (!r.started) {
    r.started = true;
    if (S.firstLap) lapTime = (t - goT) / 1000;
    r.lastT = t;
  } else {
    lapTime = (t - r.lastT) / 1000;
    r.lastT = t;
  }
  let best = false;
  if (lapTime !== null) best = recordLap(r, lapTime);
  if (r.laps >= S.raceLaps) {
    r.finished = true;
    r.place = ++finishCount;
    r.total = (t - goT) / 1000;
    tone(1318, 0.15); setTimeout(() => tone(1568, 0.4), 160);
    flash(i, true);
  } else {
    beep(i, best);
    flash(i, best);
  }
  captureShot(i, lapTime, r.finished ? `🏁 ${S.cars[i].name} · ${r.place}${r.place === 1 ? 'er' : 'e'} · ${fmtClock(r.total * 1000)}` : null);
  renderBoard();
  saveRaceRec();
  if (race.slice(0, S.nCars).every((c) => c.finished)) setTimeout(() => endRace('terminée'), 600);
}

function libreCrossing(i, t) {
  const r = race[i];
  let lapTime = null, best = false;
  if (r.lastT === null) {
    r.lastT = t;
  } else {
    lapTime = (t - r.lastT) / 1000;
    r.lastT = t;
    best = recordLap(r, lapTime);
  }
  beep(i, best); flash(i, best);
  if (!raceRec) {
    raceRec = {
      id: Date.now(), date: new Date().toISOString(), mode: 'libre', status: 'séance libre',
      cars: S.cars.slice(0, S.nCars).map((c) => ({ name: c.name, color: c.ref ? hsvCss(c.ref) : '#888' })),
      results: [], falseStarts: [], shots: 0,
    };
  }
  captureShot(i, lapTime, null);
  renderCar(i);
  saveLibre();
  saveRaceRec();
}

function recordLap(r, lap) {
  r.laps++;
  r.last = lap;
  const best = r.best === null || lap < r.best;
  if (best) r.best = lap;
  r.hist.unshift({ n: r.laps, lap });
  if (r.hist.length > 200) r.hist.pop();
  return best && r.laps > 1;
}

function ranking() {
  const idx = [...Array(S.nCars).keys()];
  return idx.sort((a, b) => {
    const A = race[a], B = race[b];
    if (A.finished !== B.finished) return A.finished ? -1 : 1;
    if (A.finished) return A.place - B.place;
    if (A.laps !== B.laps) return B.laps - A.laps;
    if (A.started !== B.started) return A.started ? -1 : 1;
    return (A.lastT ?? Infinity) - (B.lastT ?? Infinity);
  });
}

function endRace(status) {
  if (S.mode !== 'course' || (phase !== 'running' && phase !== 'countdown')) return;
  cancelCountdown();
  phase = 'finished';
  if (raceRec) { raceRec.status = status; saveRaceRec(); }
  renderBoard(); renderBar();
  showResults();
}

function resultsSnapshot() {
  return ranking().map((i) => {
    const r = race[i];
    return { car: i, name: S.cars[i].name, color: S.cars[i].ref ? hsvCss(S.cars[i].ref) : '#888',
      laps: r.laps, best: r.best, total: r.total, place: r.place, finished: r.finished, hist: r.hist.slice().reverse() };
  });
}
function saveRaceRec() {
  if (!raceRec) return;
  raceRec.results = resultsSnapshot();
  db.putRace(raceRec).catch(() => {});
}

function showResults() {
  const res = resultsSnapshot();
  const win = res[0];
  $('podium').innerHTML = res.map((r, k) => {
    let tm;
    if (r.finished) tm = k === 0 ? fmtClock(r.total * 1000) : `+${fmt(r.total - win.total)}`;
    else tm = `${r.laps} tour${r.laps > 1 ? 's' : ''}`;
    return `<li style="--c:${r.color}"><span class="medal">${r.finished || r.laps ? MEDALS[k] : '–'}</span>
      <span class="who"><b>${esc(r.name)}</b><small>Meilleur tour ${fmt(r.best)}</small></span>
      <span class="tm">${tm}<br><small>${r.finished ? 'arrivée' : 'non classé'}</small></span></li>`;
  }).join('');
  $('btnResImages').hidden = !raceRec;
  if (!$('dlgResults').open) $('dlgResults').showModal();
}
$('btnResNew').onclick = newRace;
$('btnResImages').onclick = () => { $('dlgResults').close(); openHistory(raceRec?.id); };

// ================= Affichage course =================
function buildBoard() {
  const board = $('board');
  board.innerHTML = '';
  for (let i = 0; i < S.nCars; i++) {
    const el = $('tplCar').content.firstElementChild.cloneNode(true);
    el.dataset.i = i;
    board.append(el);
  }
  renderBoard();
}
function renderBoard() {
  const order = S.mode === 'course' && phase !== 'idle' ? ranking() : null;
  for (let i = 0; i < S.nCars; i++) renderCar(i, order ? order.indexOf(i) + 1 : null);
}
function renderCar(i, pos = null) {
  const el = document.querySelector(`.car[data-i="${i}"]`);
  if (!el || !race[i]) return;
  const r = race[i], ref = S.cars[i].ref;
  const css = ref ? hsvCss(ref) : '#666';
  el.style.setProperty('--c', css);
  const sw = el.querySelector('.swatch');
  sw.classList.toggle('set', !!ref);
  sw.style.setProperty('--sw', css);
  el.querySelector('.name').textContent = S.cars[i].name;
  el.querySelector('.n').textContent = r.laps;
  const course = S.mode === 'course';
  el.querySelector('.of').textContent = course ? `/${S.raceLaps}` : '';
  el.querySelector('.bar i').style.width = course ? `${Math.min(100, (100 * r.laps) / S.raceLaps)}%` : '0';
  el.querySelector('.last').textContent = fmt(r.last);
  el.querySelector('.best').textContent = fmt(r.best);
  el.querySelector('.total').textContent = r.total != null ? fmtClock(r.total * 1000) : '–';
  el.querySelector('.pos').textContent = pos && (r.started || r.finished) ? `P${pos}` : '';
  const tag = el.querySelector('.tag');
  tag.className = 'tag';
  if (r.fs) { tag.textContent = 'FAUX DÉPART'; tag.classList.add('red'); }
  else if (r.finished) tag.textContent = `🏁 ${r.place}${r.place === 1 ? 'er' : 'e'}`;
  else tag.textContent = '';
  el.classList.toggle('finished', r.finished);
  el.classList.toggle('fs', r.fs);
}
function flash(i, best) {
  const el = document.querySelector(`.car[data-i="${i}"]`);
  if (!el) return;
  const c = best ? 'flash-best' : 'flash';
  el.classList.add(c);
  setTimeout(() => el.classList.remove(c), best ? 800 : 300);
}

function tickClock(now) {
  requestAnimationFrame(tickClock);
  const el = $('clock');
  let txt, cls = 'chip';
  if (S.mode === 'libre') { txt = 'Séance libre'; }
  else if (phase === 'idle') { txt = `Course · ${S.raceLaps} tours`; }
  else if (phase === 'countdown') { txt = 'Départ…'; cls += ' warn'; }
  else if (phase === 'running') { txt = fmtClock(now - goT); cls += ' live'; }
  else {
    const w = race.find((r) => r.place === 1);
    txt = w ? `Fin · ${fmtClock(w.total * 1000)}` : 'Course arrêtée';
  }
  if (el.textContent !== txt) el.textContent = txt;
  if (el.className !== cls) el.className = cls;
}

const fmt = (s) => (s == null ? '–' : s < 60 ? `${s.toFixed(3)} s` : fmtClock(s * 1000));
function fmtClock(ms) {
  if (ms == null || !isFinite(ms)) return '–';
  ms = Math.max(0, ms);
  const m = Math.floor(ms / 60000), s = (ms % 60000) / 1000;
  return m ? `${m}:${s.toFixed(1).padStart(4, '0')}` : `${s.toFixed(1)} s`;
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ================= Sons =================
function tone(f, d, type = 'square') {
  if (!S.beep || !audio) return;
  const at = audio.currentTime;
  const o = audio.createOscillator(), g = audio.createGain();
  o.frequency.value = f; o.type = type;
  g.gain.setValueAtTime(0.13, at); g.gain.exponentialRampToValueAtTime(0.001, at + d);
  o.connect(g).connect(audio.destination);
  o.start(at); o.stop(at + d);
}
function beep(i, best) {
  const f = BEEP_FREQ[i] || 700;
  tone(f, 0.12);
  if (best) setTimeout(() => tone(f * 1.5, 0.18), 140);
}

// ================= Images clés =================
function copyCanvas(src) {
  const c = document.createElement('canvas');
  c.width = src.width; c.height = src.height;
  c.getContext('2d').drawImage(src, 0, 0);
  return c;
}

function captureShot(i, lapTime, title) {
  if (!S.saveShots || !raceRec || ringN < 2) return;
  const r = race[i];
  const label = title || (lapTime === null
    ? `${S.cars[i].name} · départ`
    : `${S.cars[i].name} · tour ${r.laps} · ${fmt(lapTime)}`);
  // image d'avant et image du passage ; celle d'après est ajoutée à l'image suivante
  queueShot({ raceRec, car: i, lap: r.laps, lapTime, t: performance.now(),
    kind: title ? 'arrivée' : 'passage', label,
    canvases: [copyCanvas(ring[ringI ^ 1]), copyCanvas(ring[ringI])] });
}
function queueShot(s) {
  pendingShots.push(s);
}

async function finishShot(s) {
  const color = s.kind === 'faux départ' ? '#ff4545' : (S.cars[s.car]?.ref ? hsvCss(S.cars[s.car].ref) : '#ffcc33');
  const names = ['avant', 'passage', 'après'];
  const blobs = await Promise.all(s.canvases.slice(0, 3).map((c, k) => {
    annotate(c, s.car, `${s.label}   [${names[k]}]`, color);
    return new Promise((res) => c.toBlob(res, 'image/jpeg', 0.78));
  }));
  try {
    await db.addShot({ raceId: s.raceRec.id, car: s.car, lap: s.lap, lapTime: s.lapTime, t: s.t, kind: s.kind,
      label: s.label, color, frames: blobs, hit: 1 });
    s.raceRec.shots = (s.raceRec.shots || 0) + 1;
    await db.putRace(s.raceRec);
  } catch (e) { console.warn('image non enregistrée', e); }
}

// Ligne d'arrivée + bandeau texte dessinés sur l'image clé
function annotate(c, car, text, color) {
  const g = c.getContext('2d');
  const W = c.width, H = c.height;
  g.save();
  g.setLineDash([10, 7]); g.lineWidth = 2; g.strokeStyle = '#ffcc33';
  g.beginPath();
  const z = S.zone;
  if (S.line) { g.moveTo(S.line.x0 * W, S.line.y0 * H); g.lineTo(S.line.x1 * W, S.line.y1 * H); }
  else if (isVertical()) { g.moveTo(z.x * W, (z.y + z.h / 2) * H); g.lineTo((z.x + z.w) * W, (z.y + z.h / 2) * H); }
  else { g.moveTo((z.x + z.w / 2) * W, z.y * H); g.lineTo((z.x + z.w / 2) * W, (z.y + z.h) * H); }
  g.stroke();
  g.setLineDash([]);
  const bh = Math.round(H * 0.09);
  g.fillStyle = 'rgba(0,0,0,.72)'; g.fillRect(0, H - bh, W, bh);
  g.fillStyle = color; g.fillRect(0, H - bh, 8, bh);
  g.fillStyle = '#fff'; g.font = `600 ${Math.round(bh * 0.5)}px system-ui, sans-serif`; g.textBaseline = 'middle';
  g.fillText(text, 18, H - bh / 2);
  g.restore();
}

// ================= Historique =================
let histView = null;           // null = liste ; sinon id de course
let urls = [];
const freeUrls = () => { urls.forEach(URL.revokeObjectURL); urls = []; };
const blobUrl = (b) => { const u = URL.createObjectURL(b); urls.push(u); return u; };

$('histBack').onclick = () => openHistory(null);

async function openHistory(id) {
  if (document.body.dataset.tab !== 'history') switchTab('history', false);
  $('viewer').hidden = true;
  freeUrls();
  histView = id;
  const body = $('histBody');
  if (!id) {
    $('histTitle').textContent = 'Historique';
    $('histBack').style.visibility = 'hidden';
    const races = await db.listRaces().catch(() => []);
    const est = await db.usage();
    body.innerHTML = races.length ? '' : '<p class="empty">Aucune course enregistrée pour l\'instant.</p>';
    for (const r of races) {
      const b = document.createElement('button');
      b.className = 'hrace';
      const ico = r.status === 'faux départ' ? '⚠️' : r.mode === 'libre' ? '⏱' : '🏁';
      const win = r.results?.[0];
      const sub = r.status === 'faux départ' ? `Faux départ : ${esc(r.falseStarts?.[0]?.name || '')}`
        : r.mode === 'libre' ? r.results.map((x) => `${esc(x.name)} ${x.laps} t.`).join(' · ')
        : win ? `${esc(win.name)} ${win.finished ? 'gagne' : 'en tête'} · ${r.target} tours` : `${r.target} tours`;
      b.innerHTML = `<span class="ico">${ico}</span><span class="txt"><b>${fmtDate(r.date)} · ${esc(r.status)}</b>
        <small>${sub} · ${r.shots || 0} passage${(r.shots || 0) > 1 ? 's' : ''} en images</small></span><span>›</span>`;
      b.onclick = () => openHistory(r.id);
      body.append(b);
    }
    if (races.length) {
      const clr = document.createElement('button');
      clr.className = 'btn danger';
      clr.textContent = '🗑 Vider l\'historique';
      clr.onclick = async () => {
        if (!confirm(`Supprimer les ${races.length} course(s) et toutes leurs images ? C'est définitif.`)) return;
        await db.clearAll();
        toast('Historique vidé');
        openHistory(null);
      };
      body.append(clr);
    }
    if (est?.usage) {
      const p = document.createElement('p');
      p.className = 'note';
      p.style.textAlign = 'center';
      p.textContent = `Espace utilisé : ${(est.usage / 1e6).toFixed(1)} Mo`;
      body.append(p);
    }
    return;
  }
  const r = await db.getRace(id);
  if (!r) return openHistory(null);
  $('histTitle').textContent = `${fmtDate(r.date)} · ${r.status}`;
  $('histBack').style.visibility = 'visible';
  body.innerHTML = '';
  if (r.results?.length) {
    const res = document.createElement('div');
    res.className = 'hres';
    res.innerHTML = r.results.map((x, k) => `<div style="border-left:5px solid ${x.color};padding-left:.5rem">
      <span>${r.mode === 'course' ? MEDALS[k] + ' ' : ''}<b>${esc(x.name)}</b></span>
      <span>${x.laps} t. · meilleur ${fmt(x.best)}${x.total != null ? ' · ' + fmtClock(x.total * 1000) : ''}</span></div>`).join('');
    body.append(res);
  }
  const shots = await db.shotsOf(id).catch(() => []);
  const grid = document.createElement('div');
  grid.className = 'shots';
  shots.forEach((s, k) => {
    const b = document.createElement('button');
    b.className = 'shot';
    b.style.setProperty('--c', s.color);
    b.innerHTML = `<img src="${blobUrl(s.frames[s.hit] || s.frames[0])}" alt=""><span>${esc(s.label)}</span>`;
    b.onclick = () => openViewer(shots, k);
    grid.append(b);
  });
  if (!shots.length) grid.innerHTML = '<p class="empty">Pas d\'image pour cette course.</p>';
  body.append(grid);
  const del = document.createElement('button');
  del.className = 'btn danger';
  del.textContent = '🗑 Supprimer cette course';
  del.onclick = async () => {
    if (!confirm('Supprimer cette course et ses images ?')) return;
    await db.deleteRace(id);
    openHistory(null);
  };
  body.append(del);
}
const fmtDate = (iso) => new Date(iso).toLocaleString('fr-CH', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

// Visionneuse : image d'avant / du passage / d'après ; glisser = passage suivant, toucher = image suivante
let vw = { shots: [], k: 0, f: 1, url: null };
function openViewer(shots, k) {
  vw = { shots, k, f: shots[k].hit ?? 1, url: null };
  showViewer();
  $('viewer').hidden = false;
}
function showViewer() {
  const s = vw.shots[vw.k];
  vw.f = Math.min(vw.f, s.frames.length - 1);
  if (vw.url) URL.revokeObjectURL(vw.url);
  vw.url = URL.createObjectURL(s.frames[vw.f]);
  $('vwImg').src = vw.url;
  $('vwTitle').textContent = `${vw.k + 1}/${vw.shots.length} · ${s.label}`;
  const names = ['Avant', 'Passage', 'Après'];
  $('vwFrames').innerHTML = s.frames.map((_, f) => `<button data-f="${f}" class="${f === vw.f ? 'on' : ''}">${names[f] || f}</button>`).join('');
  $('vwFrames').querySelectorAll('button').forEach((b) => { b.onclick = () => { vw.f = Number(b.dataset.f); showViewer(); }; });
  $('vwPrev').disabled = vw.k === 0;
  $('vwNext').disabled = vw.k === vw.shots.length - 1;
}
$('vwPrev').onclick = () => { if (vw.k > 0) { vw.k--; vw.f = 1; showViewer(); } };
$('vwNext').onclick = () => { if (vw.k < vw.shots.length - 1) { vw.k++; vw.f = 1; showViewer(); } };
{
  let x0 = null;
  const area = document.querySelector('.vwImg');
  area.addEventListener('pointerdown', (e) => { x0 = e.clientX; });
  area.addEventListener('pointerup', (e) => {
    if (x0 === null) return;
    const dx = e.clientX - x0; x0 = null;
    if (Math.abs(dx) < 40) { vw.f = (vw.f + 1) % vw.shots[vw.k].frames.length; showViewer(); }
    else if (dx < 0) $('vwNext').click(); else $('vwPrev').click();
  });
}

// ================= Onglets & dialogues =================
function switchTab(t, load = true) {
  const prev = document.body.dataset.tab;
  document.body.dataset.tab = t;
  document.querySelectorAll('#tabs button[data-tab]').forEach((b) => b.classList.toggle('on', b.dataset.tab === t));
  if (t !== 'camera') setTool(null);
  if (prev === 'history' && t !== 'history') { $('viewer').hidden = true; freeUrls(); }
  if (t === 'history' && load) openHistory(null);
  if (t === 'settings') openSettings();
}
document.querySelectorAll('#tabs button[data-tab]').forEach((b) => { b.onclick = () => switchTab(b.dataset.tab); });
document.querySelectorAll('[data-close]').forEach((b) => { b.onclick = () => b.closest('dialog').close(); });
$('vwClose').onclick = () => { $('viewer').hidden = true; };

let toastTimer;
function toast(text, ms = 2600) {
  clearTimeout(toastTimer);
  $('toast').textContent = text; $('toast').hidden = false;
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, ms);
}

// ================= Onglet caméra =================
function buildSetup() {
  $('carsN').textContent = S.nCars;
  const box = $('carSetup');
  box.innerHTML = '';
  for (let i = 0; i < S.nCars; i++) {
    const el = $('tplSetup').content.firstElementChild.cloneNode(true);
    el.dataset.i = i;
    const name = el.querySelector('.name');
    name.value = S.cars[i].name;
    name.onchange = () => { S.cars[i].name = name.value.trim() || `Voiture ${i + 1}`; name.value = S.cars[i].name; save(); renderBoard(); };
    el.querySelector('.pick').onclick = () => setTool(tool === `pick-${i}` ? null : `pick-${i}`);
    box.append(el);
  }
  renderSetup();
}
function renderSetup() {
  document.querySelectorAll('.setup').forEach((el) => {
    const i = Number(el.dataset.i), ref = S.cars[i].ref;
    const sw = el.querySelector('.swatch');
    sw.classList.toggle('set', !!ref);
    sw.style.setProperty('--sw', ref ? hsvCss(ref) : '');
    el.querySelector('.pick').classList.toggle('on', tool === `pick-${i}`);
  });
}
const setCars = (n) => {
  if (raceBusy()) { toast('Impossible pendant une course'); return; }
  S.nCars = Math.max(1, Math.min(4, n)); save(); buildSetup(); buildBoard();
};
$('carsMinus').onclick = () => setCars(S.nCars - 1);
$('carsPlus').onclick = () => setCars(S.nCars + 1);

function setTool(m) {
  tool = m;
  $('btnZone').classList.toggle('on', m === 'zone');
  $('btnLine').classList.toggle('on', m === 'line');
  renderSetup();
  if (m === 'zone') showHint('Trace la zone au doigt · re-appuie = image entière');
  else if (m === 'line') showHint('Trace la ligne d\'arrivée · re-appuie = automatique');
  else if (m?.startsWith('pick-')) showHint(`Touche ${S.cars[Number(m.slice(5))].name} sur l'image`);
  else showHint(null);
}
let hintTimer;
function showHint(text, ms) {
  clearTimeout(hintTimer);
  $('hint').hidden = !text;
  $('hint').textContent = text || '';
  if (ms) hintTimer = setTimeout(() => { if (!tool) $('hint').hidden = true; }, ms);
}

$('btnZone').onclick = () => {
  if (tool === 'zone') {
    S.zone = { x: 0, y: 0, w: 1, h: 1 };
    save(); det.reset_background(); applyParams(); setTool(null);
    showHint('Zone : image entière', 1500);
  } else setTool('zone');
};
$('btnLine').onclick = () => {
  if (tool === 'line') {
    S.line = null;
    save(); applyLine(); setTool(null);
    showHint('Ligne automatique (milieu de la zone)', 1500);
  } else setTool('line');
};
$('btnFreeze').onclick = () => {
  frozen = !frozen;
  if (frozen) {
    snap.width = video.videoWidth; snap.height = video.videoHeight;
    snap.getContext('2d', { willReadFrequently: true }).drawImage(video, 0, 0);
  }
  snap.hidden = !frozen;
  $('btnFreeze').classList.toggle('on', frozen);
};
$('btnBg').onclick = () => { det.reset_background(); showHint('Apprentissage du fond : piste vide', 1500); };
$('btnMask').classList.toggle('on', S.showMask);
$('btnMask').onclick = () => { S.showMask = !S.showMask; save(); $('btnMask').classList.toggle('on', S.showMask); };

function pickColor(i, p) {
  const vw_ = video.videoWidth, vh = video.videoHeight;
  let src = snap;
  if (!frozen) {
    const c = document.createElement('canvas');
    c.width = vw_; c.height = vh;
    c.getContext('2d').drawImage(video, 0, 0);
    src = c;
  }
  const data = src.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, vw_, vh).data;
  const r = Math.max(2, Math.round(Math.min(vw_, vh) * 0.006));
  const [h, s, v] = sample_hsv(new Uint8Array(data.buffer), vw_, vh, Math.round(p.x * vw_), Math.round(p.y * vh), r);
  S.cars[i].ref = { h, s, v };
  det.set_car(i, h, s, v);
  save();
  setTool(null);
  renderBoard();
  showHint(s < 0.25 ? 'Couleur peu saturée : détection par luminosité (moins fiable)' : `Couleur enregistrée : ${S.cars[i].name}`, 2500);
}

function videoRect() {
  const cw = stage.clientWidth, ch = stage.clientHeight;
  const vw_ = video.videoWidth || 16, vh = video.videoHeight || 9;
  const s = Math.min(cw / vw_, ch / vh);
  const dw = vw_ * s, dh = vh * s;
  return { ox: (cw - dw) / 2, oy: (ch - dh) / 2, dw, dh };
}
function toNorm(e) {
  const b = stage.getBoundingClientRect(), r = videoRect();
  const cl = (v) => Math.min(1, Math.max(0, v));
  return { x: cl((e.clientX - b.left - r.ox) / r.dw), y: cl((e.clientY - b.top - r.oy) / r.dh) };
}

overlay.addEventListener('pointerdown', (e) => {
  if (!tool) return;
  const p = toNorm(e);
  if (tool === 'zone' || tool === 'line') {
    overlay.setPointerCapture(e.pointerId);
    const d = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
    if (tool === 'zone') zoneDraft = d; else lineDraft = d;
  } else if (tool.startsWith('pick-')) {
    pickColor(Number(tool.slice(5)), p);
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
    save(); applyLine(); setTool(null);
    showHint('Ligne d\'arrivée enregistrée', 1500);
    return;
  }
  if (!zoneDraft) return;
  const d = zoneDraft;
  zoneDraft = null;
  const z = { x: Math.min(d.x0, d.x1), y: Math.min(d.y0, d.y1), w: Math.abs(d.x1 - d.x0), h: Math.abs(d.y1 - d.y0) };
  if (z.w < 0.03 || z.h < 0.03) return;
  S.zone = z;
  save(); det.reset_background(); applyParams(); setTool(null);
  showHint('Zone enregistrée · apprentissage du fond', 1500);
});

// ================= Dessin sur la vidéo =================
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

  octx.fillStyle = 'rgba(0,0,0,0.5)';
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
  octx.strokeStyle = tool === 'zone' ? '#ffcc33' : 'rgba(255,255,255,0.7)';
  octx.strokeRect(zx, zy, zw, zh);
  if (zoneDraft) return;

  // ligne d'arrivée
  const l = lineDraft || S.line;
  octx.setLineDash([8, 6]);
  octx.lineWidth = 3;
  octx.strokeStyle = '#ffcc33';
  octx.beginPath();
  if (l) {
    const ax = r.ox + l.x0 * r.dw, ay = r.oy + l.y0 * r.dh, bx = r.ox + l.x1 * r.dw, by = r.oy + l.y1 * r.dh;
    octx.moveTo(ax, ay); octx.lineTo(bx, by); octx.stroke();
    octx.setLineDash([]);
    octx.fillStyle = '#ffcc33';
    for (const [x, y] of [[ax, ay], [bx, by]]) { octx.beginPath(); octx.arc(x, y, 5, 0, Math.PI * 2); octx.fill(); }
  } else {
    if (isVertical()) { octx.moveTo(zx, zy + zh / 2); octx.lineTo(zx + zw, zy + zh / 2); }
    else { octx.moveTo(zx + zw / 2, zy); octx.lineTo(zx + zw / 2, zy + zh); }
    octx.stroke();
  }
  octx.setLineDash([]);

  // voitures détectées : cadre (+ point si détection par le centre)
  for (let i = 0; i < S.nCars; i++) {
    const o = i * ST;
    if (lastStats[o] < S.minPx || !S.cars[i].ref) continue;
    const col = hsvCss(S.cars[i].ref);
    const bx0 = zx + lastStats[o + 3] * zw, by0 = zy + lastStats[o + 4] * zh;
    const bx1 = zx + lastStats[o + 5] * zw, by1 = zy + lastStats[o + 6] * zh;
    octx.strokeStyle = col; octx.lineWidth = 2;
    octx.strokeRect(bx0 - 2, by0 - 2, bx1 - bx0 + 4, by1 - by0 + 4);
    if (S.front === false) {
      const x = zx + lastStats[o + 1] * zw, y = zy + lastStats[o + 2] * zh;
      octx.fillStyle = col; octx.strokeStyle = '#fff';
      octx.beginPath(); octx.arc(x, y, 7, 0, Math.PI * 2); octx.fill(); octx.stroke();
    }
  }
}

function hsvCss({ h, s, v }) {
  const f = (n) => { const k = (n + h / 60) % 6; return v - v * s * Math.max(0, Math.min(k, 4 - k, 1)); };
  return `rgb(${Math.round(f(5) * 255)},${Math.round(f(3) * 255)},${Math.round(f(1) * 255)})`;
}
const hsvRgb = (ref) => hsvCss(ref).match(/\d+/g).map(Number);

// ================= Réglages =================
function bindRange(id, outId, key, fmtFn = (v) => v) {
  const el = $(id), out = $(outId);
  el.value = S[key];
  out.textContent = fmtFn(S[key]);
  el.oninput = () => { S[key] = Number(el.value); out.textContent = fmtFn(S[key]); save(); if (det) applyParams(); };
}
function bindCheck(id, key, after) {
  const el = $(id);
  el.checked = !!S[key];
  el.onchange = () => { S[key] = el.checked; save(); after?.(); };
}
function syncSettingsUI() {
  bindRange('rngDiff', 'outDiff', 'diff');
  bindRange('rngMinPx', 'outMinPx', 'minPx');
  bindRange('rngHue', 'outHue', 'hue');
  bindRange('rngSat', 'outSat', 'sat', (v) => v.toFixed(2));
  bindRange('rngMinLap', 'outMinLap', 'minLap', (v) => v.toFixed(1));
  bindRange('rngFs', 'outFs', 'fsSens', (v) => (v <= 0.025 ? 'très forte' : v <= 0.05 ? 'normale' : v <= 0.09 ? 'faible' : 'très faible'));
  bindCheck('chkFront', 'front', () => det && applyParams());
  bindCheck('chkBeep', 'beep');
  bindCheck('chkFirstLap', 'firstLap');
  bindCheck('chkFalseStart', 'falseStart');
  bindCheck('chkRandom', 'randomHold');
  bindCheck('chkShots', 'saveShots');
  $('selAxis').value = S.axis;
}
syncSettingsUI();
$('selAxis').onchange = (e) => { S.axis = e.target.value; save(); applyParams(); };
async function openSettings() {
  setupCameraControls(); updateLiveStats();
  const est = await db.usage();
  $('storageInfo').textContent = est?.usage != null
    ? `Utilisé : ${(est.usage / 1e6).toFixed(1)} Mo sur ${(est.quota / 1e9).toFixed(1)} Go disponibles` : '';
};
$('btnResetSettings').onclick = async () => {
  if (raceBusy()) { toast('Impossible pendant une course'); return; }
  if (!confirm('Remettre tous les réglages par défaut ? (les voitures sont conservées)')) return;
  const keep = { cars: S.cars, nCars: S.nCars, mode: S.mode };
  const hadDevice = S.deviceId;
  S = { ...structuredClone(DEFAULTS), ...keep };
  save();
  syncSettingsUI();
  frozen = false; snap.hidden = true; $('btnFreeze').classList.remove('on');
  $('btnMask').classList.toggle('on', S.showMask);
  applyParams();
  det.reset_background();
  if (hadDevice) {
    // un objectif avait été choisi : on revient à la caméra arrière par défaut
    await openCamera(null);
  } else {
    // même caméra : on la débloque sans la rouvrir (plus fiable, surtout sur iPhone)
    await unlockCamera();
  }
  openSettings();
  renderBoard(); renderBar();
  toast('Réglages réinitialisés');
};

async function unlockCamera() {
  if (!track) return;
  const caps = track.getCapabilities ? track.getCapabilities() : {};
  const c = {};
  for (const k of ['exposureMode', 'whiteBalanceMode', 'focusMode'])
    if (caps[k]?.includes('continuous')) c[k] = 'continuous';
  if (caps.torch) c.torch = false;
  if (Object.keys(c).length) { try { await track.applyConstraints({ advanced: [c] }); } catch { /* ignore */ } }
  camLocked = false;
  $('btnLock').textContent = '🔒 Bloquer exposition / couleurs / mise au point';
}

// Plein écran (accueil et barre du haut)
function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
  else document.documentElement.requestFullscreen?.({ navigationUI: 'hide' }).catch(() => toast('Plein écran refusé par le navigateur'));
}
$('btnFs').onclick = toggleFullscreen;
$('btnStartFs').onclick = toggleFullscreen;
const fsIcon = () => {
  const on = !!document.fullscreenElement;
  $('btnFs').textContent = on ? '🗗' : '⛶';
  $('btnStartFs').textContent = on ? '🗗 Quitter le plein écran' : '⛶ Plein écran';
};
document.addEventListener('fullscreenchange', fsIcon);

function updateLiveStats() {
  const lines = [];
  for (let i = 0; i < S.nCars; i++) lines.push(`${S.cars[i].name} : ${lastStats[i * ST] | 0} px détectés (seuil ${S.minPx})`);
  lines.push(`${fps.toFixed(0)} images analysées par seconde`);
  $('liveStats').textContent = lines.join('\n');
}

// ================= Écran allumé / sortie =================
async function requestWakeLock() {
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* ignore */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && !$('app').hidden) {
    requestWakeLock();
    // au retour sur la page, la vidéo est souvent en pause : on la relance tout de suite
    video.play().catch(() => {});
    lastFrameAt = performance.now();
  }
});
window.addEventListener('beforeunload', (e) => {
  const busy = raceBusy() || (S.mode === 'libre' && race.some((r) => r.laps > 0));
  if (!$('app').hidden && busy) { e.preventDefault(); e.returnValue = ''; }
});
