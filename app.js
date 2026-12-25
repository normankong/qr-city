import * as THREE from './vendor/qr-city-vendor.js';
import { OrbitControls, STLExporter, mergeGeometries, qrcode } from './vendor/qr-city-vendor.js';

// ---------------------------------------------------------------- state
const state = {
  mode: 'url',
  url: 'https://example.com',
  ssid: '',
  pass: '',
  enc: 'WPA',
  text: '',
  size: 100,
  tower: 24,
  base: 3,
  quiet: 2,
  style: 'random',
  seed: 7,
  windows: false,
  ec: 'M',
};

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------- theme
const root = document.documentElement;
const media = matchMedia('(prefers-color-scheme: dark)');
function applyAppearance(p) {
  const dark = p === 'dark' || (p === 'system' && media.matches);
  root.dataset.theme = dark ? 'dark' : 'light';
  root.dataset.appearance = p;
  document.querySelectorAll('.appearance button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.appearance === p)));
  try { localStorage.setItem('qrcity-appearance', p); } catch (e) {}
  if (sceneReady) updateSceneTheme();
}
document.querySelectorAll('.appearance button').forEach((b) => b.addEventListener('click', () => applyAppearance(b.dataset.appearance)));
media.addEventListener('change', () => { if ((root.dataset.appearance || 'system') === 'system') applyAppearance('system'); });

// ---------------------------------------------------------------- QR payload
function escWifi(s) {
  return String(s).replace(/([\\;,:"])/g, '\\$1');
}
function payload() {
  if (state.mode === 'wifi') {
    if (!state.ssid) return '';
    if (state.enc === 'nopass') return 'WIFI:T:nopass;S:' + escWifi(state.ssid) + ';;';
    return 'WIFI:T:' + state.enc + ';S:' + escWifi(state.ssid) + ';P:' + escWifi(state.pass) + ';;';
  }
  if (state.mode === 'text') return state.text;
  return state.url.trim();
}
function utf8BinaryString(s) {
  const bytes = new TextEncoder().encode(s);
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
  return out;
}
function buildMatrix(text, ec) {
  const qr = qrcode(0, ec);
  qr.addData(utf8BinaryString(text), 'Byte');
  qr.make();
  const n = qr.getModuleCount();
  const m = [];
  for (let r = 0; r < n; r++) {
    const row = [];
    for (let c = 0; c < n; c++) row.push(qr.isDark(r, c));
    m.push(row);
  }
  return m;
}
function inFinder(r, c, n) {
  return (r < 7 && c < 7) || (r < 7 && c >= n - 7) || (r >= n - 7 && c < 7);
}

// ---------------------------------------------------------------- heights
function hash3(a, b, s) {
  let h = (a * 374761393 + b * 668265263 + s * 2246822519) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
function heightFor(r, c, n, maxH, module) {
  const cx = (n - 1) / 2;
  const d = Math.hypot(r - cx, c - cx) / (Math.hypot(cx, cx) || 1); // 0 centre .. 1 corner
  const rnd = hash3(r + 1, c + 1, state.seed);
  let f;
  if (state.style === 'centre') {
    f = 0.32 + 0.68 * Math.pow(1 - d, 1.35) + (rnd - 0.5) * 0.10;
  } else if (state.style === 'wave') {
    const w = 0.5 + 0.5 * Math.sin((c / Math.max(1, n - 1)) * Math.PI * 3 + (r / Math.max(1, n - 1)) * Math.PI * 1.2);
    f = 0.34 + 0.60 * w + (rnd - 0.5) * 0.08;
  } else {
    f = 0.30 + 0.70 * rnd;
  }
  f = Math.max(0.22, Math.min(1, f));
  // Quantise to 0.2 mm layers for clean slicing.
  const h = Math.max(module * 0.9, Math.round((maxH * f) / 0.2) * 0.2);
  return h;
}

// ---------------------------------------------------------------- geometry helpers (Z-up, mm)
function box(w, d, h, x, y, zBottom) {
  const g = new THREE.BoxGeometry(w, d, h);
  g.translate(x, y, zBottom + h / 2);
  return g;
}

// Building with optional relief "window" bands. All parts stay inside the module footprint.
function buildingParts(module, h, x, y, baseZ, windows, out) {
  if (!windows || h < module * 2.2) {
    out.push(box(module, module, h, x, y, baseZ));
    return;
  }
  const inset = Math.min(0.35, module * 0.14);
  const band = Math.max(0.2, Math.round(module * 0.28 / 0.2) * 0.2);
  const gap = Math.max(0.4, module * 0.45);
  const topMargin = Math.max(0.4, module * 0.35);
  // Core shaft slightly inset; window bands are full-footprint slabs -> raised relief frames.
  out.push(box(module - 2 * inset, module - 2 * inset, h, x, y, baseZ));
  // Solid cap keeps the top face a crisp full-size dark square.
  const cap = Math.max(0.4, module * 0.3);
  out.push(box(module, module, cap, x, y, baseZ + h - cap));
  let z = baseZ + Math.max(0.6, module * 0.5);
  while (z + band <= baseZ + h - cap - topMargin + 0.001) {
    out.push(box(module, module, band, x, y, z));
    z += band + gap;
  }
}

function landmarkParts(module, h, x, y, baseZ, out) {
  // Uniform landmark tower with a flat full-footprint top, so finder squares stay razor-sharp from above.
  out.push(box(module, module, h, x, y, baseZ));
}

// ---------------------------------------------------------------- model build
let current = null; // { group, exportGeoms, stats, matrix }

function buildModel() {
  const text = payload();
  const err = $('stage-error');
  if (!text) {
    err.hidden = false;
    err.textContent = state.mode === 'wifi' ? '請輸入 Wi-Fi 名稱（SSID）' : '請輸入內容以生成 QR 城市';
    $('download').disabled = true;
    if (current) { scene.remove(current.group); disposeGroup(current.group); current = null; }
    $('stat-modules').textContent = '–';
    $('stat-grams').textContent = '–';
    $('stat-time').textContent = '–';
    return;
  }
  let matrix;
  try {
    matrix = buildMatrix(text, state.ec);
  } catch (e) {
    err.hidden = false;
    err.textContent = '內容太長，未能生成 QR code，請縮短內容或改用容錯 M';
    $('download').disabled = true;
    return;
  }
  err.hidden = true;
  $('download').disabled = false;

  const n = matrix.length;
  const total = n + 2 * state.quiet;
  const module = state.size / total;
  const half = state.size / 2;
  const baseZ = state.base;

  const baseGeom = box(state.size, state.size, state.base, 0, 0, 0);
  const darkGeoms = [];
  const landmarkGeoms = [];
  let darkCount = 0;

  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (!matrix[r][c]) continue;
      const x = -half + (state.quiet + c + 0.5) * module;
      const y = half - (state.quiet + r + 0.5) * module;
      darkCount++;
      if (inFinder(r, c, n)) {
        // Finder modules follow the same height style as the rest of the city so the
        // corner blocks blend into the skyline instead of towering over it.
        landmarkParts(module, heightFor(r, c, n, state.tower, module), x, y, baseZ - 0.01, landmarkGeoms);
      } else {
        const h = heightFor(r, c, n, state.tower, module);
        buildingParts(module, h, x, y, baseZ - 0.01, state.windows, darkGeoms);
      }
    }
  }

  const group = new THREE.Group();
  const baseMesh = new THREE.Mesh(baseGeom, mats.base);
  const darkMerged = mergeGeometries(darkGeoms.concat(landmarkGeoms), false);
  const cityMesh = new THREE.Mesh(darkMerged, mats.city);
  baseMesh.castShadow = false;
  baseMesh.receiveShadow = true;
  cityMesh.castShadow = true;
  cityMesh.receiveShadow = true;
  group.add(baseMesh, cityMesh);

  // Export geometry: base + all buildings, already Z-up.
  const exportGeom = mergeGeometries([baseGeom.clone(), darkMerged.clone()], false);

  const vol = volumeMm3(exportGeom);
  const stats = estimatePrint(vol, darkCount, module);

  if (current) { scene.remove(current.group); disposeGroup(current.group); }
  scene.add(group);
  current = { group, exportGeom, stats, matrix, module, n };

  $('stat-modules').textContent = n + ' × ' + n;
  $('stat-grams').textContent = Math.round(stats.grams) + ' g';
  $('stat-time').textContent = formatTime(stats.minutes);

  fitShadow(state.size, state.base + state.tower);
  if (!userMoved && viewMode === 'side') frameView('side', false);
  setFlat(viewMode === 'top' && !anim);
  requestRender();
}

function disposeGroup(g) {
  g.traverse((o) => { if (o.geometry) o.geometry.dispose(); });
}

function volumeMm3(geom) {
  const pos = geom.getAttribute('position');
  const idx = geom.getIndex();
  const triCount = idx ? idx.count / 3 : pos.count / 3;
  let v = 0;
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  for (let t = 0; t < triCount; t++) {
    const i0 = idx ? idx.getX(t * 3) : t * 3;
    const i1 = idx ? idx.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;
    a.fromBufferAttribute(pos, i0); b.fromBufferAttribute(pos, i1); c.fromBufferAttribute(pos, i2);
    v += a.dot(b.clone().cross(c)) / 6;
  }
  return Math.abs(v);
}

// PLA 1.24 g/cm3; 2 walls (0.84 mm) + 4 top/bottom layers (0.8 mm) solid, 20% infill elsewhere.
function estimatePrint(volMm3, darkCount, module) {
  const size = state.size;
  const baseVol = size * size * state.base;
  const tb = Math.min(state.base, 1.6);
  let baseMat = size * size * tb + size * size * Math.max(0, state.base - tb) * 0.2;
  baseMat += 4 * size * state.base * 0.84;
  const bVol = Math.max(0, volMm3 - baseVol);
  const avgH = bVol / Math.max(1e-6, darkCount * module * module);
  const inner = Math.max(0, module - 1.68);
  const wallArea = module * module - inner * inner;
  const per = module * module * Math.min(avgH, 0.8)
    + inner * inner * Math.max(0, avgH - 0.8) * 0.2
    + wallArea * Math.max(0, avgH - 0.8);
  const material = Math.min(volMm3, baseMat + per * darkCount);
  const grams = (material / 1000) * 1.24;
  // Rough estimate for a Bambu Lab printer at 0.2 mm layers, including travel.
  const minutes = Math.max(8, ((material / 1000) / 15) * 60 + 8);
  return { grams, minutes, volMm3, material };
}
function formatTime(min) {
  const m = Math.round(min);
  const h = Math.floor(m / 60);
  return h > 0 ? h + ' h ' + (m % 60) + ' m' : m + ' m';
}

// ---------------------------------------------------------------- three scene
let sceneReady = false;
let scene, cameraP, cameraO, renderer, controls, mats, sun, hemi, ground, shadowCatcher;
let viewMode = 'side';
let userMoved = false;
let anim = null;
let needsRender = true;
const stage = $('stage');
const canvas = $('canvas');

function requestRender() { needsRender = true; }

function initScene() {
  scene = new THREE.Scene();
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NoToneMapping;

  cameraP = new THREE.PerspectiveCamera(32, 1, 1, 4000);
  cameraP.up.set(0, 0, 1);
  cameraO = new THREE.OrthographicCamera(-100, 100, 100, -100, 1, 4000);
  cameraO.up.set(0, 1, 0);

  hemi = new THREE.HemisphereLight(0xffffff, 0x8a8f99, 1.6);
  hemi.position.set(0, 0, 1);
  scene.add(hemi);
  sun = new THREE.DirectionalLight(0xffffff, 2.2);
  sun.position.set(-90, -120, 220);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.6;
  scene.add(sun, sun.target);

  mats = {
    base: new THREE.MeshStandardMaterial({ color: 0xf4f5f7, roughness: 0.85, metalness: 0 }),
    city: new THREE.MeshStandardMaterial({ color: 0x161b26, roughness: 0.7, metalness: 0 }),
    baseFlat: new THREE.MeshBasicMaterial({ color: 0xf4f5f7 }),
    cityFlat: new THREE.MeshBasicMaterial({ color: 0x161b26 }),
  };

  controls = new OrbitControls(cameraP, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.minDistance = 40;
  controls.maxDistance = 1200;
  controls.maxPolarAngle = Math.PI * 0.495;
  controls.addEventListener('start', () => { userMoved = true; anim = null; });
  controls.addEventListener('change', () => { requestRender(); syncZoomFromCamera(); });
  controls.enableZoom = true;

  new ResizeObserver(resize).observe(stage);
  sceneReady = true;
  updateSceneTheme();
  resize();
}

function updateSceneTheme() {
  const dark = root.dataset.theme === 'dark';
  scene.background = new THREE.Color(dark ? 0x111722 : 0xe3e6eb);
  hemi.intensity = dark ? 1.25 : 1.6;
  sun.intensity = dark ? 2.0 : 2.2;
  requestRender();
}

function fitShadow(size, height) {
  const s = size * 0.9;
  const cam = sun.shadow.camera;
  cam.left = -s; cam.right = s; cam.top = s; cam.bottom = -s; cam.near = 10; cam.far = 900;
  cam.updateProjectionMatrix();
  sun.target.position.set(0, 0, 0);
}

function resize() {
  const w = stage.clientWidth, h = stage.clientHeight;
  if (!w || !h) return;
  renderer.setSize(w, h, false);
  cameraP.aspect = w / h;
  cameraP.updateProjectionMatrix();
  const aspect = w / h;
  const span = state.size * 1.12;
  if (aspect >= 1) { cameraO.top = span / 2; cameraO.bottom = -span / 2; cameraO.left = (-span * aspect) / 2; cameraO.right = (span * aspect) / 2; }
  else { cameraO.left = -span / 2; cameraO.right = span / 2; cameraO.top = span / 2 / aspect; cameraO.bottom = -span / 2 / aspect; }
  cameraO.updateProjectionMatrix();
  if (!userMoved && viewMode === 'side') frameView('side', false);
  if (viewMode === 'side' && !userMoved) applyZoomSide();
  updateOrthoZoom();
  requestRender();
}

function sidePose() {
  const d = state.size * 2.35;
  const az = -Math.PI / 2 - Math.PI / 5.2; // front-right
  const el = Math.PI / 6.2;
  return new THREE.Vector3(Math.cos(el) * Math.cos(az) * d, Math.cos(el) * Math.sin(az) * d, Math.sin(el) * d + state.tower * 0.2);
}
function topPose() {
  return new THREE.Vector3(0, 0, state.size * 3);
}

// ---------------------------------------------------------------- zoom (50%..200%)
let zoomPct = 100;
function sideBaseDistance() {
  const target = new THREE.Vector3(0, 0, state.base + state.tower * 0.35);
  return sidePose().distanceTo(target);
}
function updateZoomUI() {
  const el = $('zoom');
  el.value = String(Math.round(zoomPct));
  $('zoom-out-label').textContent = Math.round(zoomPct) + '%';
  setPct(el);
  $('zoom-out').disabled = zoomPct <= 50;
  $('zoom-in').disabled = zoomPct >= 200;
}
function applyZoomSide() {
  const base = sideBaseDistance();
  const dir = cameraP.position.clone().sub(controls.target);
  if (dir.lengthSq() < 1e-6) dir.set(0, -1, 0.5);
  dir.setLength(base * 100 / zoomPct);
  cameraP.position.copy(controls.target).add(dir);
  controls.update();
  requestRender();
}
function updateOrthoZoom() {
  cameraO.zoom = zoomPct / 100;
  cameraO.updateProjectionMatrix();
  requestRender();
}
function setZoom(pct) {
  zoomPct = Math.max(50, Math.min(200, pct));
  if (viewMode === 'top') updateOrthoZoom();
  else applyZoomSide();
  updateZoomUI();
}
function syncZoomFromCamera() {
  if (viewMode !== 'side' || anim) return;
  const d = cameraP.position.distanceTo(controls.target);
  if (d <= 0) return;
  const pct = Math.max(50, Math.min(200, (sideBaseDistance() / d) * 100));
  if (Math.abs(pct - zoomPct) > 0.5) { zoomPct = pct; updateZoomUI(); }
}

function frameView(mode, animate) {
  const target = new THREE.Vector3(0, 0, (state.base + state.tower * 0.35) * (mode === 'top' ? 0 : 1));
  const to = mode === 'top' ? topPose() : sidePose();
  if (!animate) {
    cameraP.position.copy(to);
    controls.target.copy(target);
    cameraP.lookAt(target);
    controls.update();
    anim = null;
  } else {
    anim = {
      t0: performance.now(),
      dur: 650,
      from: cameraP.position.clone(),
      to,
      fromT: controls.target.clone(),
      toT: target,
      fromUp: cameraP.up.clone(),
      toUp: mode === 'top' ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1),
      mode,
    };
  }
  viewMode = mode;
  $('view-side').setAttribute('aria-pressed', String(mode === 'side'));
  $('view-top').setAttribute('aria-pressed', String(mode === 'top'));
  $('scan-hint').hidden = mode !== 'top';
  setFlat(mode === 'top' && !animate);
  if (!animate) {
    if (mode === 'side') applyZoomSide();
    else updateOrthoZoom();
  }
  updateZoomUI();
  requestRender();
}

function setFlat(flat) {
  if (!current) return;
  const [b, c] = current.group.children;
  b.material = flat ? mats.baseFlat : mats.base;
  c.material = flat ? mats.cityFlat : mats.city;
  sun.castShadow = !flat;
  requestRender();
}

function activeCamera() {
  return viewMode === 'top' && !anim ? cameraO : cameraP;
}

function tick(now) {
  requestAnimationFrame(tick);
  if (anim) {
    const k = Math.min(1, (now - anim.t0) / anim.dur);
    const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
    cameraP.position.lerpVectors(anim.from, anim.to, e);
    controls.target.lerpVectors(anim.fromT, anim.toT, e);
    cameraP.up.lerpVectors(anim.fromUp, anim.toUp, e).normalize();
    cameraP.lookAt(controls.target);
    if (k >= 1) {
      const mode = anim.mode;
      anim = null;
      setFlat(mode === 'top');
      if (mode === 'side') applyZoomSide();
      else updateOrthoZoom();
      cameraP.up.copy(mode === 'top' ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1));
      controls.enabled = mode !== 'top';
    }
    needsRender = true;
  } else if (viewMode === 'side') {
    if (controls.update()) needsRender = true;
  }
  if (needsRender && sceneReady) {
    needsRender = false;
    if (viewMode === 'top' && !anim) {
      cameraO.position.copy(topPose());
      cameraO.up.set(0, 1, 0);
      cameraO.lookAt(0, 0, 0);
      renderer.render(scene, cameraO);
    } else {
      renderer.render(scene, cameraP);
    }
  }
}

canvas.addEventListener('wheel', (e) => {
  if (viewMode !== 'top' || anim) return;
  e.preventDefault();
  setZoom(zoomPct * (e.deltaY > 0 ? 0.92 : 1.08));
}, { passive: false });

$('zoom').addEventListener('input', (e) => setZoom(parseFloat(e.target.value)));
$('zoom-out').addEventListener('click', () => setZoom(Math.round(zoomPct / 5) * 5 - 10));
$('zoom-in').addEventListener('click', () => setZoom(Math.round(zoomPct / 5) * 5 + 10));
setPct($('zoom'));

// ---------------------------------------------------------------- UI wiring
function setPct(el) {
  const p = ((el.value - el.min) / (el.max - el.min)) * 100;
  el.style.setProperty('--pct', p + '%');
}
function bindSlider(id, key, fmt) {
  const el = $(id);
  const out = $(id + '-out');
  const sync = () => {
    state[key] = parseFloat(el.value);
    out.textContent = fmt(state[key]);
    setPct(el);
  };
  el.addEventListener('input', () => { sync(); if (id === 'tower') updateWarns(); rebuildSoon(); });
  sync();
}
let rebuildTimer = 0;
function rebuildSoon() {
  clearTimeout(rebuildTimer);
  rebuildTimer = setTimeout(() => buildModel(), 60);
}
function updateWarns() {
  $('tower-warn').hidden = !(state.tower > 30);
  $('windows-warn').hidden = !state.windows;
}

function radioGroup(containerId, attr, cb) {
  const rootEl = $(containerId);
  rootEl.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
    rootEl.querySelectorAll('button').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
    cb(b.dataset[attr]);
  }));
}

document.querySelectorAll('.segmented[role="tablist"] button').forEach((b) => b.addEventListener('click', () => {
  state.mode = b.dataset.mode;
  document.querySelectorAll('.segmented[role="tablist"] button').forEach((x) => x.setAttribute('aria-selected', String(x === b)));
  document.querySelectorAll('[data-mode-panel]').forEach((p) => { p.hidden = p.dataset.modePanel !== state.mode; });
  buildModel();
}));
$('url-input').addEventListener('input', (e) => { state.url = e.target.value; rebuildSoon(); });
$('wifi-ssid').addEventListener('input', (e) => { state.ssid = e.target.value; rebuildSoon(); });
$('wifi-pass').addEventListener('input', (e) => { state.pass = e.target.value; rebuildSoon(); });
$('text-input').addEventListener('input', (e) => { state.text = e.target.value; rebuildSoon(); });
document.querySelectorAll('[data-clear]').forEach((b) => b.addEventListener('click', () => {
  const inp = $(b.dataset.clear);
  inp.value = '';
  inp.dispatchEvent(new Event('input'));
  inp.focus();
}));
$('wifi-toggle').addEventListener('click', () => {
  const inp = $('wifi-pass');
  const show = inp.type === 'password';
  inp.type = show ? 'text' : 'password';
  $('wifi-toggle').textContent = show ? '隱藏' : '顯示';
  $('wifi-toggle').setAttribute('aria-pressed', String(show));
});
radioGroup('wifi-enc', 'enc', (v) => {
  state.enc = v;
  $('wifi-pass').closest('.input-wrap').style.display = v === 'nopass' ? 'none' : '';
  buildModel();
});
radioGroup('style', 'style', (v) => { state.style = v; $('reseed').disabled = v !== 'random'; buildModel(); });
radioGroup('ec', 'ec', (v) => { state.ec = v; buildModel(); });
$('reseed').addEventListener('click', () => { state.seed = (state.seed * 1103515245 + 12345) % 2147483647 || 1; state.style = 'random';
  $('style').querySelectorAll('button').forEach((x) => x.setAttribute('aria-checked', String(x.dataset.style === 'random')));
  $('reseed').disabled = false; buildModel(); });
$('windows').addEventListener('click', () => {
  state.windows = !state.windows;
  $('windows').setAttribute('aria-checked', String(state.windows));
  updateWarns();
  buildModel();
});

bindSlider('size', 'size', (v) => v + ' mm');
bindSlider('tower', 'tower', (v) => v + ' mm');
bindSlider('base', 'base', (v) => (Math.round(v * 10) / 10) + ' mm');
bindSlider('quiet', 'quiet', (v) => v + ' 格');

$('view-side').addEventListener('click', () => { userMoved = false; controls.enabled = true; frameView('side', true); });
$('view-top').addEventListener('click', () => { userMoved = false; frameView('top', true); });

$('download').addEventListener('click', () => {
  if (!current) return;
  const exporter = new STLExporter();
  const mesh = new THREE.Mesh(current.exportGeom);
  mesh.updateMatrixWorld(true);
  const data = exporter.parse(mesh, { binary: true });
  const blob = new Blob([data], { type: 'model/stl' });
  const a = document.createElement('a');
  const name = 'qr-city-' + Math.round(state.size) + 'mm.stl';
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  $('status').textContent = '已下載 ' + name;
});

// Debug/verification hook (read-only state).
window.__qrcity = {
  get payload() { return payload(); },
  get matrix() { return current ? current.matrix : null; },
  get stats() { return current ? current.stats : null; },
  get view() { return viewMode; },
  get zoom() { return zoomPct; },
  get animating() { return !!anim; },
};

// ---------------------------------------------------------------- boot
applyAppearance(root.dataset.appearance || 'system');
try {
  initScene();
  updateWarns();
  buildModel();
  requestAnimationFrame(tick);
} catch (e) {
  const err = $('stage-error');
  err.hidden = false;
  err.textContent = '3D 預覽未能啟動：' + (e && e.message ? e.message : e);
  throw e;
}
