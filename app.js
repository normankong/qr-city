import * as THREE from './vendor/qr-city-vendor.js';
import { OrbitControls, STLExporter, mergeGeometries, qrcode, Font, TextGeometry } from './vendor/qr-city-vendor.js';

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
  quiet: 4,
  style: 'random',
  seed: 7,
  windows: false,
  ec: 'M',
  label: 'SCAN ME',
  frame: true,
  stand: true,
  angle: 15,
  rfid: false,
  rfidSize: 25,
  labelPad: 12,
  standPad: 12,
  standDepth: 44,
  standHeight: 10,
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
  if (state.style === 'fixed') {
    // Uniform height for every dark module, snapped to 0.2 mm layers.
    return Math.max(0.2, Math.round(maxH / 0.2) * 0.2);
  }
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
  const g = new THREE.BoxGeometry(w, d, h).toNonIndexed();
  g.deleteAttribute('uv');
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

// ---------------------------------------------------------------- plaque extras: label, frame, stand
let boldFont = null;
const fontReady = fetch('fonts/helvetiker_bold.typeface.json')
  .then((r) => r.json())
  .then((json) => { boldFont = new Font(json); })
  .catch(() => { boldFont = null; });

const LABEL_TOP_GAP = 4.5; // breathing room between the QR quiet zone and the top of the text
function labelTextHeight() {
  return Math.round(9 * Math.max(0.8, Math.min(1.3, state.size / 100)) * 10) / 10;
}
// Bottom spacing actually used: never less than the slider, and with the stand on never less than
// the insertion length plus the frame bar, so the text always sits above the stand and the frame.
function effectiveLabelPad() {
  if (!state.stand) return state.labelPad;
  const need = insertionLength() + (state.frame ? frameWidth() : 0) + 2;
  return Math.max(state.labelPad, Math.ceil(need));
}
function labelStripHeight() {
  return Math.round((LABEL_TOP_GAP + labelTextHeight() + effectiveLabelPad()) * 10) / 10;
}
function frameWidth() { return 2.5; }

function cleanGeom(g) {
  const ng = g.index ? g.toNonIndexed() : g.clone();
  for (const name of Object.keys(ng.attributes)) if (name !== 'position' && name !== 'normal') ng.deleteAttribute(name);
  if (!ng.getAttribute('normal')) ng.computeVertexNormals();
  ng.clearGroups();
  return ng;
}

// Length of plaque (along its face) that sits inside the stand slot, plus 0.5 mm clearance.
function insertionLength() {
  const a = (state.angle * Math.PI) / 180;
  return standDims().slotDepthV / Math.cos(a) + 0.5;
}
function frameParts(w, yMin, yMax, z0, out) {
  const fw = frameWidth();
  const fh = 2.2;
  // With the stand on, keep the insertion tongue free of the raised frame so it fits the slot.
  const yBot = state.stand ? yMin + insertionLength() : yMin;
  const d = yMax - yBot;
  const ym = (yBot + yMax) / 2;
  out.push(box(w, fw, fh, 0, yMax - fw / 2, z0));
  out.push(box(w, fw, fh, 0, yBot + fw / 2, z0));
  out.push(box(fw, d - 2 * fw, fh, -w / 2 + fw / 2, ym, z0));
  out.push(box(fw, d - 2 * fw, fh, w / 2 - fw / 2, ym, z0));
}

function fontSupports(text) {
  if (!boldFont) return false;
  const glyphs = boldFont.data && boldFont.data.glyphs;
  if (!glyphs) return false;
  for (const ch of text) if (ch !== ' ' && !glyphs[ch]) return false;
  return true;
}

function labelParts(text, w, yMin, strip, z0, out) {
  const relief = 1.8;
  const fw = state.frame ? frameWidth() : 0;
  const margin = fw + Math.max(3, w * 0.04);
  const availW = w - 2 * margin;
  const availH = strip - 2 * (fw + 1.2);
  const cy = yMin + strip / 2;
  const hint = $('label-hint');
  if (fontSupports(text)) {
    hint.hidden = true;
    let size = Math.min(labelTextHeight() * 1.35, w * 0.11);
    const mk = (sz) => {
      const g = new TextGeometry(text, { font: boldFont, size: sz, depth: relief, curveSegments: 6, bevelEnabled: false });
      g.computeBoundingBox();
      return g;
    };
    let g = mk(size);
    let bb = g.boundingBox;
    const k = Math.min(1, availW / Math.max(bb.max.x - bb.min.x, 0.01), labelTextHeight() / Math.max(bb.max.y - bb.min.y, 0.01));
    if (k < 1) { size *= k; g.dispose(); g = mk(size); bb = g.boundingBox; }
    const cx = (bb.min.x + bb.max.x) / 2;
    g.translate(-cx, (yMin + effectiveLabelPad()) - bb.min.y, z0);
    out.push(cleanGeom(g));
    return;
  }
  // Fallback for CJK / unsupported glyphs: canvas raster -> merged relief runs.
  hint.hidden = false;
  const px = 4;
  const cw = Math.max(8, Math.round(availW * px));
  const ch = Math.max(8, Math.round(labelTextHeight() * px));
  const cv = document.createElement('canvas');
  cv.width = cw; cv.height = ch;
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, cw, ch);
  const fam = '"PingFang HK", "Noto Sans CJK HK", "Noto Sans TC", "Microsoft JhengHei", sans-serif';
  let fsz = Math.floor(ch * 0.9);
  ctx.font = '700 ' + fsz + 'px ' + fam;
  const m = ctx.measureText(text).width;
  if (m > cw) { fsz = Math.max(4, Math.floor(fsz * cw / m)); ctx.font = '700 ' + fsz + 'px ' + fam; }
  ctx.fillStyle = '#fff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, cw / 2, ch / 2);
  const data = ctx.getImageData(0, 0, cw, ch).data;
  const cell = 1 / px;
  let inkBottom = -1;
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
    if (data[(y * cw + x) * 4] > 110) { inkBottom = y; break; }
  }
  const inkBottomY = cy + availH / 2 - (inkBottom + 1) * cell;
  const dy = inkBottom >= 0 ? (yMin + effectiveLabelPad()) - inkBottomY : 0;
  for (let y = 0; y < ch; y++) {
    let x = 0;
    while (x < cw) {
      if (data[(y * cw + x) * 4] > 110) {
        let x2 = x;
        while (x2 + 1 < cw && data[(y * cw + x2 + 1) * 4] > 110) x2++;
        const runW = (x2 - x + 1) * cell;
        const bx = -availW / 2 + (x + (x2 - x + 1) / 2) * cell;
        const by = cy + availH / 2 - (y + 0.5) * cell + dy;
        out.push(box(runW, cell, relief, bx, by, z0));
        x = x2 + 1;
      } else x++;
    }
  }
}

// Stand: side profile (depth Y, height Z) with angled slot cut from the top, extruded along width X.
function standDims() {
  const width = state.size + state.standPad;
  const H = state.standHeight;
  const depth = state.standDepth;
  const slotW = state.base + 0.35;
  // Always leave at least 4 mm of solid floor under the slot.
  const slotDepthV = Math.min(H - 4.0, Math.max(4.5, H * 0.55));
  return { width, H, depth, slotW, slotDepthV };
}
function buildStandGeometry() {
  const { width, H, depth, slotW, slotDepthV } = standDims();
  const a = -(state.angle * Math.PI) / 180; // mirrored so the slot leans back, matching the plaque
  const D = depth / 2;
  const ax = Math.sin(a), ay = -Math.cos(a); // slot axis, downward + backward
  const px = Math.cos(a), py = Math.sin(a);  // perpendicular
  const L = slotDepthV / Math.cos(a);
  const hw = slotW / 2;
  const bcU = ax * L, bcV = H + ay * L;
  const b1 = [bcU + px * hw, bcV + py * hw];
  const b2 = [bcU - px * hw, bcV - py * hw];
  const hitTop = (pt) => {
    const t = (H - pt[1]) / -ay;
    return [pt[0] + t * -ax, H];
  };
  const t1 = hitTop(b1), t2 = hitTop(b2);
  const backIsB1 = b1[0] > b2[0];
  const backBot = backIsB1 ? b1 : b2;
  const frontBot = backIsB1 ? b2 : b1;
  const backTop = backIsB1 ? t1 : t2;
  const frontTop = backIsB1 ? t2 : t1;
  const shape = new THREE.Shape();
  shape.moveTo(-D, 0);
  shape.lineTo(D, 0);
  shape.lineTo(D, H);
  shape.lineTo(backTop[0], H);
  shape.lineTo(backBot[0], backBot[1]);
  shape.lineTo(frontBot[0], frontBot[1]);
  shape.lineTo(frontTop[0], H);
  shape.lineTo(-D, H);
  shape.closePath();
  const g = new THREE.ExtrudeGeometry(shape, { depth: width, bevelEnabled: false });
  // (x=depth, y=height, z=width) -> (width, depth, height): cyclic permutation, det +1
  const m = new THREE.Matrix4().set(
    0, 0, 1, 0,
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 0, 1,
  );
  g.applyMatrix4(m);
  g.translate(-width / 2, 0, 0);
  return cleanGeom(g);
}

let standMesh = null;
const plaqueRoot = new THREE.Group();

function updateStandPreview() {
  if (!sceneReady || !mats) return;
  if (standMesh) { scene.remove(standMesh); standMesh.geometry.dispose(); standMesh = null; }
  if (plaqueRoot.parent !== scene) scene.add(plaqueRoot);
  if (current && current.group.parent !== plaqueRoot) plaqueRoot.add(current.group);
  plaqueRoot.rotation.set(0, 0, 0);
  plaqueRoot.position.set(0, 0, 0);
  const showStand = state.stand && viewMode === 'side' && current;
  if (showStand) {
    standMesh = new THREE.Mesh(buildStandGeometry(), mats.stand);
    standMesh.castShadow = true;
    standMesh.receiveShadow = false; // avoid upside-down QR/text shadows projected onto the stand back
    scene.add(standMesh);
    const a = (state.angle * Math.PI) / 180;
    plaqueRoot.rotation.x = Math.PI / 2 - a;
    const { H, slotDepthV } = standDims();
    const L = slotDepthV / Math.cos(a);
    // Reference: centre of the plaque's bottom edge on its back face (local z = 0).
    const ref = new THREE.Vector3(0, current.yMin, 0).applyEuler(plaqueRoot.rotation);
    const slotBottom = new THREE.Vector3(0, -Math.sin(a) * L, H - Math.cos(a) * L);
    plaqueRoot.position.copy(slotBottom).sub(ref);
    // centre the plaque thickness in the slot
    const shift = (state.base + 0.35) / 2 - state.base / 2;
    plaqueRoot.position.y += Math.cos(a) * (state.base / 2) ;
    plaqueRoot.position.z -= Math.sin(a) * (state.base / 2);
  }
  requestRender();
}

function pocketDepth() {
  return Math.max(0.2, Math.min(1.0, state.base - 1.0));
}
function pocketRadius() {
  return Math.min(state.rfidSize / 2 + 0.4, state.size / 2 - 4);
}
// Base plate with a circular flush recess on the back face (z = 0), centred behind the QR area.
function basePlateWithPocket(w, yMin, yMax, thickness) {
  const pd = pocketDepth();
  const r = pocketRadius();
  const x0 = -w / 2, x1 = w / 2;
  const N = 96;
  const pos = [];
  const tri = (a, b, c) => { pos.push(...a, ...b, ...c); };
  const quad = (a, b, c, d) => { tri(a, b, c); tri(a, c, d); };
  const ring = [];
  for (let i = 0; i < N; i++) {
    const t = (i / N) * Math.PI * 2;
    ring.push([r * Math.cos(t), r * Math.sin(t)]);
  }
  // Back face (z = 0): rectangle with circular hole, normal -Z.
  const shape = new THREE.Shape();
  shape.moveTo(x0, yMin); shape.lineTo(x1, yMin); shape.lineTo(x1, yMax); shape.lineTo(x0, yMax); shape.closePath();
  const hole = new THREE.Path();
  hole.moveTo(ring[0][0], ring[0][1]);
  for (let i = N - 1; i > 0; i--) hole.lineTo(ring[i][0], ring[i][1]);
  hole.closePath();
  shape.holes.push(hole);
  const sg = new THREE.ShapeGeometry(shape, 1);
  const sp = sg.getAttribute('position');
  const idx = sg.index;
  const count = idx ? idx.count : sp.count;
  for (let i = 0; i < count; i += 3) {
    const ids = [0, 1, 2].map((k) => (idx ? idx.getX(i + k) : i + k));
    const v = ids.map((j) => [sp.getX(j), sp.getY(j), 0]);
    // ensure normal -Z
    const ux = v[1][0] - v[0][0], uy = v[1][1] - v[0][1];
    const vx = v[2][0] - v[0][0], vy = v[2][1] - v[0][1];
    if (ux * vy - uy * vx > 0) tri(v[0], v[2], v[1]); else tri(v[0], v[1], v[2]);
  }
  sg.dispose();
  // Pocket ceiling (z = pd), normal -Z.
  for (let i = 0; i < N; i++) {
    const a = ring[i], b = ring[(i + 1) % N];
    tri([0, 0, pd], [b[0], b[1], pd], [a[0], a[1], pd]);
  }
  // Pocket wall, normals facing the axis.
  for (let i = 0; i < N; i++) {
    const a = ring[i], b = ring[(i + 1) % N];
    quad([a[0], a[1], 0], [a[0], a[1], pd], [b[0], b[1], pd], [b[0], b[1], 0]);
  }
  // Front face (z = thickness), normal +Z.
  quad([x0, yMin, thickness], [x1, yMin, thickness], [x1, yMax, thickness], [x0, yMax, thickness]);
  // Outer walls, continuous from z = 0 to thickness.
  const T = thickness;
  quad([x0, yMin, 0], [x0, yMin, T], [x1, yMin, T], [x1, yMin, 0]);
  quad([x1, yMin, 0], [x1, yMin, T], [x1, yMax, T], [x1, yMax, 0]);
  quad([x1, yMax, 0], [x1, yMax, T], [x0, yMax, T], [x0, yMax, 0]);
  quad([x0, yMax, 0], [x0, yMax, T], [x0, yMin, T], [x0, yMin, 0]);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  return g;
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
    if (current) { current.group.removeFromParent(); disposeGroup(current.group); current = null; }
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
  const module = (state.size - (state.frame ? 2 * frameWidth() : 0)) / total;
  const half = state.size / 2;
  const baseZ = state.base;

  const label = state.label.trim();
  // No bottom text but stand on: add a 7.5 mm insertion margin so the QR + quiet zone stay above the slot.
  // Outer frame: reserve its width OUTSIDE the QR area so the QR code keeps its full quiet zone
  // (4 modules by default) of white on the left, right, top and bottom, inside the frame opening.
  const fw = state.frame ? frameWidth() : 0;
  const totalW = (n + 2 * state.quiet) * module;
  let labelStrip = label ? labelStripHeight() : (state.stand ? Math.max(7.5, Math.ceil(insertionLength() + 2)) : 0);
  // With the frame on, always leave room below the quiet zone for the bottom frame bar
  // (plus the stand insertion tongue), even when there is no bottom text.
  if (state.frame) labelStrip = Math.max(labelStrip, fw + (state.stand ? insertionLength() : 0));
  const qrBottom = half - fw - totalW; // bottom edge of the QR quiet zone
  const yMin = qrBottom - labelStrip;
  const yMax = half;
  const depth = yMax - yMin;
  const yMid = (yMin + yMax) / 2;

  const baseGeom = state.rfid
    ? basePlateWithPocket(state.size, yMin, yMax, state.base)
    : box(state.size, depth, state.base, 0, yMid, 0);
  const darkGeoms = [];
  const landmarkGeoms = [];
  let darkCount = 0;

  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (!matrix[r][c]) continue;
      const x = -half + fw + (state.quiet + c + 0.5) * module;
      const y = half - fw - (state.quiet + r + 0.5) * module;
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

  const extraDark = [];
  if (state.frame) frameParts(state.size, yMin, yMax, baseZ - 0.01, extraDark);
  if (label) labelParts(label, state.size, yMin, labelStrip, baseZ - 0.01, extraDark);
  let darkAll = darkMerged;
  if (extraDark.length) {
    darkAll = mergeGeometries([darkMerged].concat(extraDark), false);
    cityMesh.geometry = darkAll;
  }

  // Export geometry: base + all buildings, already Z-up.
  const exportGeom = mergeGeometries([baseGeom.clone(), darkAll.clone()], false);

  const vol = volumeMm3(exportGeom);
  const stats = estimatePrint(vol, darkCount, module);

  if (current) { current.group.removeFromParent(); disposeGroup(current.group); }
  plaqueRoot.add(group);
  const frameGeom = extraDark.length ? mergeGeometries(extraDark, false) : null;
  current = { group, exportGeom, stats, matrix, module, n, yMin, yMax, depth, yMid, labelStrip, qrBottom, fw, baseGeom, cityGeom: darkMerged, frameGeom };
  updateStandPreview();

  $('stat-modules').textContent = n + ' × ' + n;
  $('stat-grams').textContent = Math.round(stats.grams) + ' g';
  $('stat-time').textContent = formatTime(stats.minutes);

  fitShadow(state.size, state.base + state.tower);
  resize();
  if (!userMoved && viewMode === 'side') frameView('side', false);
  if (viewMode === 'side') applyZoomSide();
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
    stand: new THREE.MeshStandardMaterial({ color: 0x3a4458, roughness: 0.75, metalness: 0 }),
  };

  controls = new OrbitControls(cameraP, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.minDistance = 40;
  controls.maxDistance = 6000;
  controls.maxPolarAngle = Math.PI * 0.495;
  controls.addEventListener('start', () => { userMoved = true; anim = null; });
  controls.addEventListener('change', () => { requestRender(); if (!programmaticCam) syncZoomFromCamera(); });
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
  const depth = current ? current.depth : state.size;
  const halfW = state.size / 2;
  const halfH = depth / 2;
  const half = Math.max(halfW / aspect, halfH) * 1.2;
  cameraO.top = half; cameraO.bottom = -half; cameraO.left = -half * aspect; cameraO.right = half * aspect;
  cameraO.updateProjectionMatrix();
  if (!userMoved && viewMode === 'side') frameView('side', false);
  if (viewMode === 'side') applyZoomSide();
  if (viewMode === 'side' && !userMoved) applyZoomSide();
  updateOrthoZoom();
  requestRender();
}

// Fit the 100% view so the whole visible assembly (plaque incl. label strip + desk stand)
// fits inside both the horizontal and vertical viewport with ~15-20% breathing room,
// regardless of window aspect ratio.
function contentBox() {
  const box = new THREE.Box3();
  const add = (obj) => { if (!obj) return; obj.updateMatrixWorld(true); const b = new THREE.Box3().setFromObject(obj); if (!b.isEmpty()) box.union(b); };
  if (current) add(plaqueRoot);
  if (standMesh) add(standMesh);
  return box;
}
function fitSidePose() {
  const fallbackTarget = new THREE.Vector3(0, 0, state.base + state.tower * 0.35);
  const pose = sidePose();
  const box = contentBox();
  if (box.isEmpty()) return { pose, target: fallbackTarget };
  const sphere = box.getBoundingSphere(new THREE.Sphere());
  const target = sphere.center.clone();
  const dir = pose.clone().sub(fallbackTarget).normalize();
  const vFov = THREE.MathUtils.degToRad(cameraP.fov);
  const aspect = cameraP.aspect || 1;
  const hFov = 2 * Math.atan(Math.tan(vFov / 2) * aspect);
  const baseDist = (sphere.radius / Math.sin(Math.min(vFov, hFov) / 2)) * 1.18;
  return { pose: target.clone().addScaledVector(dir, baseDist), target };
}
function topCentre() {
  return current ? current.yMid : 0;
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

// ---------------------------------------------------------------- zoom (25%..200%)
let zoomPct = 100;
let programmaticCam = false;
function sideBaseDistance() {
  const fit = fitSidePose();
  return fit.pose.distanceTo(fit.target);
}
function updateZoomUI() {
  const el = $('zoom');
  el.value = String(Math.round(zoomPct));
  $('zoom-out-label').textContent = Math.round(zoomPct) + '%';
  setPct(el);
  $('zoom-out').disabled = zoomPct <= 25;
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
  zoomPct = Math.max(25, Math.min(200, pct));
  if (viewMode === 'top') updateOrthoZoom();
  else applyZoomSide();
  updateZoomUI();
}
function syncZoomFromCamera() {
  if (viewMode !== 'side' || anim) return;
  const d = cameraP.position.distanceTo(controls.target);
  if (d <= 0) return;
  const pct = Math.max(25, Math.min(200, (sideBaseDistance() / d) * 100));
  if (Math.abs(pct - zoomPct) > 0.5) { zoomPct = pct; updateZoomUI(); }
}

function frameView(mode, animate) {
  let target = new THREE.Vector3(0, 0, (state.base + state.tower * 0.35) * (mode === 'top' ? 0 : 1));
  let to;
  if (mode === 'top') {
    target = new THREE.Vector3(0, topCentre(), 0);
    to = topPose().add(new THREE.Vector3(0, topCentre(), 0));
  } else {
    const fit = fitSidePose();
    to = fit.pose;
    target = fit.target;
  }
  if (!animate) {
    programmaticCam = true;
    cameraP.position.copy(to);
    controls.target.copy(target);
    cameraP.lookAt(target);
    controls.update();
    programmaticCam = false;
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
      cameraO.position.copy(topPose()).add(new THREE.Vector3(0, topCentre(), 0));
      cameraO.up.set(0, 1, 0);
      cameraO.lookAt(0, topCentre(), 0);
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
bindSlider('labelPad', 'labelPad', (v) => v + ' mm');
bindSlider('standPad', 'standPad', (v) => v + ' mm');
bindSlider('standDepth', 'standDepth', (v) => v + ' mm');
bindSlider('standHeight', 'standHeight', (v) => v + ' mm');
function updateLabelPadRow() { $('label-pad-row').hidden = !state.label.trim(); }
updateLabelPadRow();

$('view-side').addEventListener('click', () => { userMoved = false; controls.enabled = true; frameView('side', true); updateStandPreview(); });
$('view-top').addEventListener('click', () => { userMoved = false; frameView('top', true); updateStandPreview(); });

$('label-input').addEventListener('input', (e) => { state.label = e.target.value.slice(0, 28); updateLabelPadRow(); rebuildSoon(); });
$('frame').addEventListener('click', () => {
  state.frame = !state.frame;
  $('frame').setAttribute('aria-checked', String(state.frame));
  buildModel();
});
$('stand').addEventListener('click', () => {
  state.stand = !state.stand;
  $('stand').setAttribute('aria-checked', String(state.stand));
  $('stand-angle-row').hidden = !state.stand;
  $('stand-size-rows').hidden = !state.stand;
  userMoved = false;
  if (!state.label.trim() || state.frame) { buildModel(); return; }
  updateStandPreview();
  if (viewMode === 'side') frameView('side', false);
  if (viewMode === 'side') applyZoomSide();
});
radioGroup('stand-angle', 'angle', (v) => { state.angle = parseInt(v, 10); if (state.stand && state.frame) buildModel(); userMoved = false; updateStandPreview(); if (viewMode === 'side') { frameView('side', false); applyZoomSide(); } });

$('rfid').addEventListener('click', () => {
  state.rfid = !state.rfid;
  $('rfid').setAttribute('aria-checked', String(state.rfid));
  $('rfid-size-row').hidden = !state.rfid;
  buildModel();
});
radioGroup('rfid-size', 'rfid', (v) => { state.rfidSize = parseInt(v, 10); buildModel(); });

function downloadGeom(geom, name) {
  const exporter = new STLExporter();
  const mesh = new THREE.Mesh(geom);
  mesh.updateMatrixWorld(true);
  const data = exporter.parse(mesh, { binary: true });
  const blob = new Blob([data], { type: 'model/stl' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  $('status').textContent = '已下載 ' + name;
}
$('download-3mf').addEventListener('click', () => {
  if (!current) return;
  try {
    const { blob } = build3mf();
    const name = 'qr-city-' + Math.round(state.size) + 'mm-multicolor.3mf';
    saveBlob(blob, name);
    $('status').textContent = '已下載 ' + name;
    if (state.stand) {
      const standName = 'qr-city-stand-' + Math.round(state.size) + 'mm-' + state.angle + 'deg.3mf';
      setTimeout(() => {
        try {
          saveBlob(buildStand3mf().blob, standName);
          $('status').textContent = '已分開下載 ' + name + ' 及 ' + standName + '（牌與底座分盤，免 Prime Tower）';
        } catch (e2) {
          $('status').textContent = '底座 3MF 匯出失敗：' + (e2 && e2.message ? e2.message : e2);
        }
      }, 280);
    }
  } catch (e) {
    $('status').textContent = '3MF 匯出失敗：' + (e && e.message ? e.message : e);
  }
});

$('download').addEventListener('click', () => {
  if (!current) return;
  const plaqueName = 'qr-city-' + Math.round(state.size) + 'mm.stl';
  downloadGeom(current.exportGeom, plaqueName);
  if (state.stand) {
    const standName = 'qr-city-stand-' + Math.round(state.size) + 'mm-' + state.angle + 'deg.stl';
    setTimeout(() => {
      downloadGeom(buildStandGeometry(), standName);
      $('status').textContent = '已下載 ' + plaqueName + ' 及 ' + standName;
    }, 280);
  }
});

// Debug/verification hook (read-only state).
window.__qrcity = {
  get payload() { return payload(); },
  get matrix() { return current ? current.matrix : null; },
  get stats() { return current ? current.stats : null; },
  get view() { return viewMode; },
  get zoom() { return zoomPct; },
  get layout() { return current ? { module: current.module, n: current.n, quiet: state.quiet, fw: current.fw, size: state.size, yMin: current.yMin, yMax: current.yMax, qrBottom: current.qrBottom, labelStrip: current.labelStrip, insertion: state.stand ? insertionLength() : 0, frame: state.frame, stand: state.stand } : null; },
  get animating() { return !!anim; },
};



// ---------------------------------------------------------------- 3MF (multi-colour) export, client-side ZIP (STORE)
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function zipStore(files) {
  const enc = new TextEncoder();
  const chunks = [];
  const central = [];
  let offset = 0;
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  for (const f of files) {
    const name = enc.encode(f.name);
    const data = typeof f.data === 'string' ? enc.encode(f.data) : f.data;
    const crc = crc32(data);
    const lh = new Uint8Array(30 + name.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8 names
    lv.setUint16(8, 0, true); // stored
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, name.length, true);
    lv.setUint16(28, 0, true);
    lh.set(name, 30);
    chunks.push(lh, data);
    const ch = new Uint8Array(46 + name.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    ch.set(name, 46);
    central.push(ch);
    offset += lh.length + data.length;
  }
  const cdSize = central.reduce((s, c) => s + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  return new Blob([...chunks, ...central, eocd], { type: 'model/3mf' });
}
function xmlEsc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'); }
function fmtNum(v) { const r = Math.round(v * 10000) / 10000; return Object.is(r, -0) ? '0' : String(r); }
// Non-indexed geometry -> welded vertices + triangles.
function meshXml(geom) {
  const pos = geom.getAttribute('position');
  const map = new Map();
  const verts = [];
  const tris = [];
  const idx = (i) => {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const key = fmtNum(x) + ',' + fmtNum(y) + ',' + fmtNum(z);
    let id = map.get(key);
    if (id === undefined) { id = verts.length; map.set(key, id); verts.push(key); }
    return id;
  };
  for (let i = 0; i + 2 < pos.count; i += 3) {
    const a = idx(i), b = idx(i + 1), c = idx(i + 2);
    if (a === b || b === c || a === c) continue;
    tris.push('<triangle v1="' + a + '" v2="' + b + '" v3="' + c + '"/>');
  }
  return {
    vertices: verts.map((k) => { const [x, y, z] = k.split(','); return '<vertex x="' + x + '" y="' + y + '" z="' + z + '"/>'; }).join(''),
    triangles: tris.join(''),
    vcount: verts.length,
    tcount: tris.length,
  };
}
const MF_CONTENT_TYPES = '<?xml version="1.0" encoding="UTF-8"?>\n'
  + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
  + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
  + '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>'
  + '</Types>';
const MF_RELS = '<?xml version="1.0" encoding="UTF-8"?>\n'
  + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
  + '<Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>'
  + '</Relationships>';
function pack3mf(model) {
  return zipStore([
    { name: '[Content_Types].xml', data: MF_CONTENT_TYPES },
    { name: '_rels/.rels', data: MF_RELS },
    { name: '3D/3dmodel.model', data: model },
  ]);
}
// Plaque only (Base Plate + QR City + Frame & Label): white is only the base, black sits on top,
// so the plaque prints with a single colour swap and no prime tower.
function build3mf() {
  const parts = [];
  parts.push({ name: 'Base Plate', geom: current.baseGeom, pindex: 0 });
  parts.push({ name: 'QR City', geom: current.cityGeom, pindex: 1 });
  if (current.frameGeom) parts.push({ name: 'Frame & Label', geom: current.frameGeom, pindex: 2 });
  const objects = [];
  const comps = [];
  const stats = [];
  parts.forEach((p, i) => {
    const id = i + 2;
    const m = meshXml(p.geom);
    stats.push({ name: p.name, vertices: m.vcount, triangles: m.tcount });
    objects.push('<object id="' + id + '" name="' + xmlEsc(p.name) + '" type="model" pid="1" pindex="' + p.pindex + '"><mesh><vertices>' + m.vertices + '</vertices><triangles>' + m.triangles + '</triangles></mesh></object>');
    comps.push('<component objectid="' + id + '"/>');
  });
  const assemblyId = parts.length + 2;
  const model = '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">'
    + '<metadata name="Application">QR City</metadata>'
    + '<metadata name="Title">QR City ' + Math.round(state.size) + ' mm</metadata>'
    + '<resources>'
    + '<basematerials id="1">'
    + '<base name="White Base" displaycolor="#F4F5F7FF"/>'
    + '<base name="Black QR" displaycolor="#161B26FF"/>'
    + '<base name="Frame &amp; Text" displaycolor="#161B26FF"/>'
    + '</basematerials>'
    + objects.join('')
    + '<object id="' + assemblyId + '" name="QR City" type="model"><components>' + comps.join('') + '</components></object>'
    + '</resources>'
    + '<build><item objectid="' + assemblyId + '"/></build>'
    + '</model>';
  return { blob: pack3mf(model), stats };
}
// Desk stand as its own single-colour 3MF, printed on a separate plate (flat on the build plate).
function buildStand3mf() {
  const sg = buildStandGeometry();
  const m = meshXml(sg);
  sg.dispose();
  const model = '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">'
    + '<metadata name="Application">QR City</metadata>'
    + '<metadata name="Title">QR City Desk Stand ' + Math.round(state.size) + ' mm ' + state.angle + ' deg</metadata>'
    + '<resources>'
    + '<basematerials id="1"><base name="Desk Stand" displaycolor="#F4F5F7FF"/></basematerials>'
    + '<object id="2" name="Desk Stand" type="model" pid="1" pindex="0"><mesh><vertices>' + m.vertices + '</vertices><triangles>' + m.triangles + '</triangles></mesh></object>'
    + '</resources>'
    + '<build><item objectid="2"/></build>'
    + '</model>';
  return { blob: pack3mf(model), stats: { name: 'Desk Stand', vertices: m.vcount, triangles: m.tcount } };
}
function saveBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

// ---------------------------------------------------------------- share settings link (all settings, stored in the URL hash)
function shareParams() {
  const p = new URLSearchParams();
  p.set('mode', state.mode);
  if (state.mode === 'url') p.set('url', state.url);
  if (state.mode === 'text') p.set('text', state.text);
  if (state.mode === 'wifi') { p.set('ssid', state.ssid); p.set('enc', state.enc); p.set('pass', state.pass); }
  p.set('size', String(state.size));
  p.set('tower', String(state.tower));
  p.set('base', String(state.base));
  p.set('quiet', String(state.quiet));
  p.set('style', state.style);
  p.set('seed', String(state.seed));
  p.set('windows', state.windows ? '1' : '0');
  p.set('ec', state.ec);
  p.set('label', state.label);
  p.set('labelPad', String(state.labelPad));
  p.set('frame', state.frame ? '1' : '0');
  p.set('stand', state.stand ? '1' : '0');
  p.set('angle', String(state.angle));
  p.set('standPad', String(state.standPad));
  p.set('standDepth', String(state.standDepth));
  p.set('standHeight', String(state.standHeight));
  p.set('rfid', state.rfid ? '1' : '0');
  p.set('rfidSize', String(state.rfidSize));
  p.set('theme', root.dataset.appearance || 'system');
  p.set('zoom', String(Math.round(zoomPct)));
  return p;
}
function shareUrl() {
  const u = new URL(location.href);
  u.search = '';
  u.hash = shareParams().toString();
  return u.toString();
}
function numParam(p, key, min, max, step) {
  if (!p.has(key)) return null;
  let v = parseFloat(p.get(key));
  if (!Number.isFinite(v)) return null;
  v = Math.max(min, Math.min(max, v));
  if (step) v = Math.round((v - min) / step) * step + min;
  return Math.round(v * 1000) / 1000;
}
function boolParam(p, key) {
  if (!p.has(key)) return null;
  const v = p.get(key);
  if (v === '1' || v === 'true') return true;
  if (v === '0' || v === 'false') return false;
  return null;
}
function applyShareParams() {
  const p = new URLSearchParams(location.hash.length > 1 ? location.hash.slice(1) : location.search);
  if (![...p.keys()].length) return null;
  const mode = p.get('mode');
  if (['url', 'wifi', 'text'].includes(mode)) state.mode = mode;
  if (p.has('url')) state.url = p.get('url').slice(0, 500);
  if (p.has('text')) state.text = p.get('text').slice(0, 500);
  if (p.has('ssid')) state.ssid = p.get('ssid').slice(0, 64);
  if (p.has('pass')) state.pass = p.get('pass').slice(0, 128);
  if (['WPA', 'WEP', 'nopass'].includes(p.get('enc'))) state.enc = p.get('enc');
  const size = numParam(p, 'size', 60, 150, 1); if (size != null) state.size = size;
  const tower = numParam(p, 'tower', 2, 40, 1); if (tower != null) state.tower = tower;
  const base = numParam(p, 'base', 2, 4, 0.2); if (base != null) state.base = base;
  const quiet = numParam(p, 'quiet', 1, 4, 1); if (quiet != null) state.quiet = quiet;
  if (['random', 'centre', 'wave', 'fixed'].includes(p.get('style'))) state.style = p.get('style');
  const seed = numParam(p, 'seed', 1, 2147483646, 1); if (seed != null) state.seed = seed;
  const windows = boolParam(p, 'windows'); if (windows != null) state.windows = windows;
  if (['L', 'M', 'Q'].includes(p.get('ec'))) state.ec = p.get('ec');
  if (p.has('label')) state.label = p.get('label').slice(0, 28);
  const labelPad = numParam(p, 'labelPad', 6, 24, 1); if (labelPad != null) state.labelPad = labelPad;
  const frame = boolParam(p, 'frame'); if (frame != null) state.frame = frame;
  const stand = boolParam(p, 'stand'); if (stand != null) state.stand = stand;
  const standPad = numParam(p, 'standPad', 0, 24, 2); if (standPad != null) state.standPad = standPad;
  const standDepth = numParam(p, 'standDepth', 30, 60, 2); if (standDepth != null) state.standDepth = standDepth;
  const standHeight = numParam(p, 'standHeight', 8, 20, 1); if (standHeight != null) state.standHeight = standHeight;
  const angle = parseInt(p.get('angle'), 10); if ([15, 30, 45].includes(angle)) state.angle = angle;
  const rfid = boolParam(p, 'rfid'); if (rfid != null) state.rfid = rfid;
  const rs = parseInt(p.get('rfidSize'), 10); if ([25, 30].includes(rs)) state.rfidSize = rs;
  const theme = p.get('theme');
  if (['system', 'light', 'dark'].includes(theme)) applyAppearance(theme);
  const zoom = numParam(p, 'zoom', 25, 200, null);
  syncControlsFromState();
  return zoom;
}
function setRadio(containerId, attr, value) {
  $(containerId).querySelectorAll('button').forEach((b) => b.setAttribute('aria-checked', String(String(b.dataset[attr]) === String(value))));
}
function syncControlsFromState() {
  document.querySelectorAll('.segmented[role="tablist"] button').forEach((x) => x.setAttribute('aria-selected', String(x.dataset.mode === state.mode)));
  document.querySelectorAll('[data-mode-panel]').forEach((pn) => { pn.hidden = pn.dataset.modePanel !== state.mode; });
  $('url-input').value = state.url;
  $('wifi-ssid').value = state.ssid;
  $('wifi-pass').value = state.pass;
  $('text-input').value = state.text;
  setRadio('wifi-enc', 'enc', state.enc);
  $('wifi-pass').closest('.input-wrap').style.display = state.enc === 'nopass' ? 'none' : '';
  setRadio('style', 'style', state.style);
  $('reseed').disabled = state.style !== 'random';
  setRadio('ec', 'ec', state.ec);
  $('windows').setAttribute('aria-checked', String(state.windows));
  for (const k of ['size', 'tower', 'base', 'quiet']) { $(k).value = String(state[k]); $(k).dispatchEvent(new Event('input')); }
  $('label-input').value = state.label;
  $('labelPad').value = String(state.labelPad); $('labelPad').dispatchEvent(new Event('input'));
  updateLabelPadRow();
  $('frame').setAttribute('aria-checked', String(state.frame));
  $('stand').setAttribute('aria-checked', String(state.stand));
  $('stand-angle-row').hidden = !state.stand;
  setRadio('stand-angle', 'angle', state.angle);
  $('stand-size-rows').hidden = !state.stand;
  for (const k of ['standPad', 'standDepth', 'standHeight']) { $(k).value = String(state[k]); $(k).dispatchEvent(new Event('input')); }
  $('rfid').setAttribute('aria-checked', String(state.rfid));
  $('rfid-size-row').hidden = !state.rfid;
  setRadio('rfid-size', 'rfid', state.rfidSize);
}
let shareTimer = 0;
$('share-link').addEventListener('click', async () => {
  const url = shareUrl();
  let ok = false;
  try { await navigator.clipboard.writeText(url); ok = true; } catch (e) {
    const ta = document.createElement('textarea');
    ta.value = url; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
    ta.remove();
  }
  const btn = $('share-link');
  $('share-icon-link').hidden = ok;
  $('share-icon-ok').hidden = !ok;
  btn.title = ok ? '已複製連結' : '複製失敗';
  btn.setAttribute('aria-label', btn.title);
  clearTimeout(shareTimer);
  shareTimer = setTimeout(() => {
    $('share-icon-link').hidden = false;
    $('share-icon-ok').hidden = true;
    btn.title = '複製設定連結';
    btn.setAttribute('aria-label', '複製設定連結');
  }, 2000);
});

// ---------------------------------------------------------------- boot
applyAppearance(root.dataset.appearance || 'system');
try {
  initScene();
  updateWarns();
  const sharedZoom = applyShareParams();
  fontReady.then(() => {
    buildModel();
    if (sharedZoom != null) setZoom(sharedZoom);
  });
  requestAnimationFrame(tick);
} catch (e) {
  const err = $('stage-error');
  err.hidden = false;
  err.textContent = '3D 預覽未能啟動：' + (e && e.message ? e.message : e);
  throw e;
}
