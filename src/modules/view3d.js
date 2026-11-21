// Vue 3D des cartographies (Three.js) : surface, axes, infobulle.

import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { state } from './state.js';
import { fmtHex, setStatus } from './utils.js';
import { ensurePaneVisible } from './layout.js';
import { selRange, setCursorOffset } from './hex-view.js';
import { isEditedAt } from './edits.js';
import { readSampleValue } from './view2d.js';

let scene3d, camera3d, renderer3d, controls3d, mesh3d;
let group3d = null;
let hoverMarker3d = null;
let cell3d = null;
let hover3dRaf = null;
let hover3dEvent = null;
let raf3dId = null;
const raycaster3d = new THREE.Raycaster();
const ndc3d = new THREE.Vector2();

function isPane3DVisible() {
  const pane = document.getElementById('pane-3d');
  const canvas = document.getElementById('map3d-canvas');
  const wrap = canvas?.parentElement;
  if (!pane || pane.classList.contains('hidden-pane')) return false;
  if (!wrap || wrap.clientWidth === 0 || wrap.clientHeight === 0) return false;
  return true;
}

export function start3DLoop() {
  if (raf3dId !== null || !renderer3d) return;
  const canvas = document.getElementById('map3d-canvas');
  const wrap = canvas?.parentElement;

  const animate = () => {
    if (!isPane3DVisible()) {
      raf3dId = null;
      return;
    }
    raf3dId = requestAnimationFrame(animate);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.floor(wrap.clientWidth * dpr);
    const h = Math.floor(wrap.clientHeight * dpr);
    if (canvas.width !== w || canvas.height !== h) {
      renderer3d.setPixelRatio(1);
      renderer3d.setSize(w, h, false);
      camera3d.aspect = w / h;
      camera3d.updateProjectionMatrix();
    }
    controls3d.update();
    renderer3d.render(scene3d, camera3d);
  };

  raf3dId = requestAnimationFrame(animate);
}

export function stop3DLoop() {
  if (raf3dId !== null) {
    cancelAnimationFrame(raf3dId);
    raf3dId = null;
  }
}

function isChecked3D(id, fallback) {
  const el = document.getElementById(id);
  return el ? el.checked : fallback;
}

function fmt3DValue(v, mode) {
  if (mode === 'diff_pct') return `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`;
  if (mode === 'diff_abs') return `${v >= 0 ? '+' : ''}${Math.round(v)}`;
  return String(Math.round(v));
}

function disposeObject3D(obj) {
  obj.traverse((o) => {
    if (o.geometry && o.geometry.dispose) o.geometry.dispose();
    const m = o.material;
    if (m) {
      (Array.isArray(m) ? m : [m]).forEach((mm) => {
        if (mm.map && mm.map.dispose) mm.map.dispose();
        if (mm.dispose) mm.dispose();
      });
    }
  });
}

export function clear3DGroup() {
  mesh3d = null;
  cell3d = null;
  hideTooltip3D();
  if (!group3d) return;
  const children = [...group3d.children];
  for (const obj of children) {
    group3d.remove(obj);
    disposeObject3D(obj);
  }
}

function makeTextSprite(text, opts = {}) {
  const color = opts.color || '#cbd5e1';
  const size = opts.size || 0.7;
  const font = 'bold 40px Consolas, "Cascadia Code", monospace';
  const cv = document.createElement('canvas');
  const measure = cv.getContext('2d');
  measure.font = font;
  const w = Math.ceil(measure.measureText(text).width) + 16;
  const h = 56;
  cv.width = w;
  cv.height = h;
  const ctx = cv.getContext('2d');
  ctx.font = font;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineWidth = 6;
  ctx.strokeStyle = 'rgba(7, 11, 17, 0.9)';
  ctx.strokeText(text, w / 2, h / 2);
  ctx.fillStyle = color;
  ctx.fillText(text, w / 2, h / 2);

  const tex = new THREE.CanvasTexture(cv);
  tex.minFilter = THREE.LinearFilter;
  const mat = new THREE.SpriteMaterial({
    map: tex,
    transparent: true,
    depthTest: false,
    depthWrite: false,
  });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set((size * w) / h, size, 1);
  sprite.renderOrder = 10;
  return sprite;
}

function buildSurfaceGeometry(values, rows, cols, cell, W, D, minZ, maxZ, H) {
  const count = rows * cols;
  const pos = new Float32Array(count * 3);
  const col = new Float32Array(count * 3);
  const color = new THREE.Color();
  const span = maxZ - minZ || 1;

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      const norm = (values[i] - minZ) / span;
      pos[i * 3] = c * cell - W / 2;
      pos[i * 3 + 1] = norm * H;
      pos[i * 3 + 2] = r * cell - D / 2;
      color.setHSL((1 - norm) * 0.65, 0.85, 0.52);
      col[i * 3] = color.r;
      col[i * 3 + 1] = color.g;
      col[i * 3 + 2] = color.b;
    }
  }

  const idx = new Uint32Array((rows - 1) * (cols - 1) * 6);
  let k = 0;
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols - 1; c++) {
      const a = r * cols + c;
      const b = a + 1;
      const d = a + cols;
      const e = d + 1;
      idx[k++] = a;
      idx[k++] = d;
      idx[k++] = b;
      idx[k++] = b;
      idx[k++] = d;
      idx[k++] = e;
    }
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geom.setAttribute('color', new THREE.BufferAttribute(col, 3));
  geom.setIndex(new THREE.BufferAttribute(idx, 1));
  geom.computeVertexNormals();
  return geom;
}

function buildGridLines(values, rows, cols, cell, W, D, minZ, maxZ, H, lift, hex, opacity) {
  const span = maxZ - minZ || 1;
  const px = (c) => c * cell - W / 2;
  const pz = (r) => r * cell - D / 2;
  const py = (r, c) => ((values[r * cols + c] - minZ) / span) * H + lift;
  const arr = [];

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols - 1; c++) {
      arr.push(px(c), py(r, c), pz(r), px(c + 1), py(r, c + 1), pz(r));
    }
  }
  for (let c = 0; c < cols; c++) {
    for (let r = 0; r < rows - 1; r++) {
      arr.push(px(c), py(r, c), pz(r), px(c), py(r + 1, c), pz(r + 1));
    }
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
  return new THREE.LineSegments(
    g,
    new THREE.LineBasicMaterial({ color: hex, transparent: true, opacity })
  );
}

function tickIndexes(n) {
  const stride = Math.max(1, Math.ceil(n / 12));
  const out = [];
  for (let i = 0; i < n; i += stride) out.push(i);
  const last = n - 1;
  if (out[out.length - 1] !== last && last - out[out.length - 1] >= stride / 2) out.push(last);
  return out;
}

function addAxes3D(d) {
  const { rows, cols, cell, W, D, H, minZ, maxZ, zMode } = d;
  const x0 = -W / 2 - 0.9;
  const zFront = D / 2 + 0.9;
  const zBack = -D / 2 - 0.9;
  const seg = [];

  seg.push(-W / 2, 0, zFront, W / 2, 0, zFront);
  seg.push(x0, 0, -D / 2, x0, 0, D / 2);
  seg.push(x0, 0, zBack, x0, H, zBack);

  const colTicks = tickIndexes(cols);
  const rowTicks = tickIndexes(rows);

  for (const c of colTicks) {
    const x = c * cell - W / 2;
    seg.push(x, 0, zFront, x, 0, zFront + 0.3);
    const s = makeTextSprite(String(c), { color: '#38bdf8', size: 0.62 });
    s.position.set(x, 0, zFront + 0.95);
    group3d.add(s);
  }
  for (const r of rowTicks) {
    const z = r * cell - D / 2;
    seg.push(x0, 0, z, x0 - 0.3, 0, z);
    const s = makeTextSprite(String(r), { color: '#fbbf24', size: 0.62 });
    s.position.set(x0 - 0.95, 0, z);
    group3d.add(s);
  }

  const colTitle = makeTextSprite('COL', { color: '#38bdf8', size: 0.7 });
  colTitle.position.set(W / 2 + 1.8, 0, zFront + 0.95);
  group3d.add(colTitle);
  const rowTitle = makeTextSprite('ROW', { color: '#fbbf24', size: 0.7 });
  rowTitle.position.set(x0 - 0.95, 0, D / 2 + 1.5);
  group3d.add(rowTitle);

  for (let t = 0; t <= 4; t++) {
    const frac = t / 4;
    const y = frac * H;
    seg.push(x0, y, zBack, x0 + 0.3, y, zBack);
    const s = makeTextSprite(fmt3DValue(minZ + frac * (maxZ - minZ), zMode), {
      color: '#e2e8f0',
      size: 0.62,
    });
    s.position.set(x0 - 1.5, y, zBack);
    group3d.add(s);
  }

  const lg = new THREE.BufferGeometry();
  lg.setAttribute('position', new THREE.Float32BufferAttribute(seg, 3));
  group3d.add(
    new THREE.LineSegments(lg, new THREE.LineBasicMaterial({ color: 0x64748b, transparent: true, opacity: 0.9 }))
  );

  if ((zMode === 'diff_abs' || zMode === 'diff_pct') && minZ < 0 && maxZ > 0) {
    const y0 = ((0 - minZ) / (maxZ - minZ)) * H;
    const plane = new THREE.Mesh(
      new THREE.PlaneGeometry(W, D),
      new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.07,
        side: THREE.DoubleSide,
        depthWrite: false,
      })
    );
    plane.rotation.x = -Math.PI / 2;
    plane.position.y = y0;
    group3d.add(plane);
    const zl = makeTextSprite('0', { color: '#ffffff', size: 0.7 });
    zl.position.set(x0 - 1.5, y0, zBack + 1.2);
    group3d.add(zl);
  }
}

function fitCamera3D() {
  if (!cell3d || !camera3d || !controls3d) return;
  const reach = Math.max(cell3d.W, cell3d.D, cell3d.H) * 1.15 + 4;
  camera3d.position.set(reach, reach * 0.85, reach);
  controls3d.target.set(0, cell3d.H * 0.35, 0);
  controls3d.autoRotate = true;
  controls3d.autoRotateSpeed = 1.8;
  controls3d.update();
}

// --- Selection et curseur affiches en 3D --------------------------------------
let sel3dObject = null;

function disposeSel3D() {
  if (!sel3dObject) return;
  sel3dObject.parent?.remove(sel3dObject);
  disposeObject3D(sel3dObject);
  sel3dObject = null;
}

/** Cellules selectionnees (violet) et cellule du curseur (cyan) sur la surface 3D. */
function updateSelection3D() {
  disposeSel3D();
  if (!cell3d || !group3d) return;
  const { rows, cols, step, baseOff, z, minZ, maxZ, H, cell, W, D } = cell3d;
  const span = maxZ - minZ || 1;
  const sel = selRange();
  const pos = (i, lift) => {
    const r = Math.floor(i / cols);
    const c = i % cols;
    return [c * cell - W / 2, ((z[i] - minZ) / span) * H + lift, r * cell - D / 2];
  };

  const obj = new THREE.Group();
  if (sel) {
    const pts = [];
    for (let i = 0; i < rows * cols; i++) {
      const a = baseOff + i * step;
      if (a + step - 1 >= sel[0] && a <= sel[1]) pts.push(...pos(i, 0.3));
    }
    if (pts.length) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
      const p = new THREE.Points(g, new THREE.PointsMaterial({ color: 0xa78bfa, size: 11, sizeAttenuation: false, depthTest: false }));
      p.renderOrder = 11;
      obj.add(p);
    }
  }
  const ci = Math.floor((state.cursorOffset - baseOff) / step);
  if (ci >= 0 && ci < rows * cols) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos(ci, 0.35), 3));
    const p = new THREE.Points(g, new THREE.PointsMaterial({ color: 0x22d3ee, size: 14, sizeAttenuation: false, depthTest: false }));
    p.renderOrder = 12;
    obj.add(p);
  }
  if (obj.children.length) {
    sel3dObject = obj;
    group3d.add(obj);
  }
}

// Synchronisation : la 3D suit le curseur (voir follow3DToCursor) et affiche la
// selection commune a chaque deplacement du curseur, d'ou qu'il vienne.
window.addEventListener('hexregius:cursor', () => {
  updateSelection3D();
  follow3DToCursor();
});

function hideTooltip3D() {
  document.getElementById('map3d-tooltip')?.classList.add('hidden');
  if (hoverMarker3d) hoverMarker3d.visible = false;
}

function pickCell3D(clientX, clientY) {
  if (!cell3d || !mesh3d) return null;
  const canvas = document.getElementById('map3d-canvas');
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;

  ndc3d.set(((clientX - rect.left) / rect.width) * 2 - 1, -(((clientY - rect.top) / rect.height) * 2 - 1));
  raycaster3d.setFromCamera(ndc3d, camera3d);
  const hit = raycaster3d.intersectObject(mesh3d, false)[0];
  if (!hit) return null;

  const c = Math.min(cell3d.cols - 1, Math.max(0, Math.round((hit.point.x + cell3d.W / 2) / cell3d.cell)));
  const r = Math.min(cell3d.rows - 1, Math.max(0, Math.round((hit.point.z + cell3d.D / 2) / cell3d.cell)));
  return { r, c, i: r * cell3d.cols + c };
}

function showTooltip3D(pick, clientX, clientY) {
  const tip = document.getElementById('map3d-tooltip');
  const canvas = document.getElementById('map3d-canvas');
  if (!tip || !canvas || !cell3d) return;

  const { step, baseOff, v1, v2, marks, z, minZ, maxZ, H, cell, W, D } = cell3d;
  const i = pick.i;
  const off = baseOff + i * step;
  const a = v1[i];
  const b = v2[i];
  const delta = b - a;
  const pct = a !== 0 ? (delta / a) * 100 : 0;
  const hex = (v) => '0x' + Math.round(v).toString(16).toUpperCase().padStart(step * 2, '0');

  const lines = [`<span class="cyan">${fmtHex(off)}</span> • R${pick.r} C${pick.c}`];
  if (state.isSingleMode) {
    lines.push(`Val ${Math.round(b)} (${hex(b)})`);
    if (a !== b) lines.push(`<span class="amber">Orig ${Math.round(a)} (${hex(a)})</span>`);
  } else {
    lines.push(`F1 ${Math.round(a)} (${hex(a)})`);
    lines.push(`<span class="amber">F2 ${Math.round(b)} (${hex(b)})</span>`);
    lines.push(`Δ ${delta >= 0 ? '+' : ''}${Math.round(delta)} (${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%)`);
  }
  if (marks[i] === 2) lines.push('<span class="amber">edited</span>');
  tip.innerHTML = lines.join('<br>');
  tip.classList.remove('hidden');

  const wrap = canvas.parentElement;
  const wr = wrap.getBoundingClientRect();
  let left = clientX - wr.left + 14;
  let top = clientY - wr.top + 14;
  if (left + tip.offsetWidth > wr.width - 4) left = clientX - wr.left - tip.offsetWidth - 14;
  if (top + tip.offsetHeight > wr.height - 4) top = clientY - wr.top - tip.offsetHeight - 14;
  tip.style.left = `${Math.max(4, left)}px`;
  tip.style.top = `${Math.max(4, top)}px`;

  if (hoverMarker3d) {
    const span = maxZ - minZ || 1;
    hoverMarker3d.position.set(
      pick.c * cell - W / 2,
      ((z[i] - minZ) / span) * H,
      pick.r * cell - D / 2
    );
    hoverMarker3d.visible = true;
  }
}

function init3DScene() {
  const canvas = document.getElementById('map3d-canvas');
  if (!canvas || renderer3d) {
    if (renderer3d && isPane3DVisible()) start3DLoop();
    return;
  }

  scene3d = new THREE.Scene();
  camera3d = new THREE.PerspectiveCamera(45, 1, 0.1, 1000);
  camera3d.position.set(18, 16, 18);

  renderer3d = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  controls3d = new OrbitControls(camera3d, canvas);
  controls3d.enableDamping = true;
  controls3d.autoRotate = true;
  controls3d.autoRotateSpeed = 1.8;
  controls3d.addEventListener('start', () => {
    if (controls3d) controls3d.autoRotate = false;
  });

  scene3d.add(new THREE.AmbientLight(0xffffff, 0.65));
  const dir = new THREE.DirectionalLight(0xffffff, 0.9);
  dir.position.set(15, 25, 15);
  scene3d.add(dir);
  const dir2 = new THREE.DirectionalLight(0x93c5fd, 0.35);
  dir2.position.set(-15, 12, -10);
  scene3d.add(dir2);

  const grid = new THREE.GridHelper(40, 40, 0x1e293b, 0x131c2e);
  grid.position.y = -0.02;
  scene3d.add(grid);

  group3d = new THREE.Group();
  scene3d.add(group3d);

  hoverMarker3d = new THREE.Mesh(
    new THREE.SphereGeometry(0.22, 16, 12),
    new THREE.MeshBasicMaterial({ color: 0xfacc15, transparent: true, depthTest: false })
  );
  hoverMarker3d.visible = false;
  hoverMarker3d.renderOrder = 12;
  scene3d.add(hoverMarker3d);

  canvas.addEventListener('pointermove', (ev) => {
    hover3dEvent = { x: ev.clientX, y: ev.clientY, buttons: ev.buttons };
    if (hover3dRaf) return;
    hover3dRaf = requestAnimationFrame(() => {
      hover3dRaf = null;
      const e = hover3dEvent;
      if (!e) return;
      if (e.buttons) {
        hideTooltip3D();
        return;
      }
      const pick = pickCell3D(e.x, e.y);
      if (pick) showTooltip3D(pick, e.x, e.y);
      else hideTooltip3D();
    });
  });
  canvas.addEventListener('pointerleave', () => {
    hover3dEvent = null;
    hideTooltip3D();
  });

  // Clic = curseur. Maj+clic = selection depuis le curseur. Maj+glisser = selection
  // de cellule a cellule (la rotation est suspendue pendant le glisser).
  let down = null;
  let sel3dDrag = null;
  const cellOffset = (pick) => cell3d.baseOff + pick.i * cell3d.step;

  canvas.addEventListener('pointerdown', (ev) => {
    down = { x: ev.clientX, y: ev.clientY };
    if (!ev.shiftKey || ev.button !== 0 || !cell3d) return;
    const pick = pickCell3D(ev.clientX, ev.clientY);
    if (!pick) return;
    controls3d.enabled = false;
    sel3dDrag = { start: cellOffset(pick), from: state.selAnchor ?? state.cursorOffset, moved: false };
    // Phase de capture : coupe la rotation (OrbitControls) avant qu'elle ne demarre.
  }, { capture: true });
  canvas.addEventListener('pointermove', (ev) => {
    if (!sel3dDrag || !(ev.buttons & 1)) return;
    const pick = pickCell3D(ev.clientX, ev.clientY);
    if (!pick) return;
    const off = cellOffset(pick);
    if (off === sel3dDrag.start && !sel3dDrag.moved) return;
    sel3dDrag.moved = true;
    // La selection couvre les valeurs entieres (8 ou 16 bits) des deux cellules.
    const a = Math.min(sel3dDrag.start, off);
    const b = Math.max(sel3dDrag.start, off) + cell3d.step - 1;
    state.selAnchor = off >= sel3dDrag.start ? a : b;
    setCursorOffset(off >= sel3dDrag.start ? b : a, true, true);
  });
  canvas.addEventListener('pointerup', (ev) => {
    const drag = sel3dDrag;
    sel3dDrag = null;
    if (controls3d) controls3d.enabled = true;
    if (!down) return;
    const moved = Math.hypot(ev.clientX - down.x, ev.clientY - down.y);
    down = null;
    if (!cell3d) return;
    if (drag) {
      if (!drag.moved) {
        // Maj+clic : de l'ancien curseur (ou debut de selection) a cette cellule.
        const end = drag.start >= drag.from ? drag.start + cell3d.step - 1 : drag.start;
        state.selAnchor = drag.from;
        setCursorOffset(end, true, true);
      }
      const sel = selRange();
      if (sel) setStatus(`3D selection ${fmtHex(sel[0])} – ${fmtHex(sel[1])} (${sel[1] - sel[0] + 1} bytes)`, 'ready');
      return;
    }
    if (moved > 4) return;
    const pick = pickCell3D(ev.clientX, ev.clientY);
    if (!pick) return;
    const off = cellOffset(pick);
    setCursorOffset(off, true);
    setStatus(`3D cell R${pick.r} C${pick.c} → hex cursor ${fmtHex(off)}`, 'ready');
  });

  if (isPane3DVisible()) {
    start3DLoop();
  }
}

export function render3DMap() {
  init3DScene();
  const empty = document.getElementById('map3d-empty');
  const badge = document.getElementById('map3d-badge');
  const legend = document.getElementById('map3d-legend');

  if (!state.activeBytes.length) {
    empty?.classList.remove('hidden');
    return;
  }
  empty?.classList.add('hidden');
  clear3DGroup();

  const fmt = document.getElementById('bit-mode')?.value || '16-bit LoHi';
  const zModeEl = document.getElementById('z-mode');
  if (zModeEl && !state.userPicked3DZMode) {
    if (state.isSingleMode) {
      if (zModeEl.value !== 'file2') zModeEl.value = 'file2';
    } else {
      const hasBoth = Array.from(zModeEl.options).some((o) => o.value === 'both');
      if (hasBoth && zModeEl.value !== 'both') {
        zModeEl.value = 'both';
      }
    }
  }
  const zMode = zModeEl?.value || (state.isSingleMode ? 'file2' : 'both');
  const requestedCols = Math.max(2, Math.min(128, Number(document.getElementById('cols-input')?.value) || 16));
  const step = fmt.startsWith('16-bit') ? 2 : 1;
  const endian = fmt.includes('HiLo') ? 'HiLo' : 'LoHi';
  const sampleWidth = step === 2 ? '16-bit' : '8-bit';

  const baseOff = state.view3d.offset;
  const availSamples = Math.max(0, Math.floor((state.activeBytes.length - baseOff) / step));
  if (availSamples < 4) {
    empty?.classList.remove('hidden');
    if (badge) badge.classList.add('hidden');
    if (legend) legend.classList.add('hidden');
    document.getElementById('map3d-files')?.classList.add('hidden');
    return;
  }

  const totalSamples = Math.min(Math.floor(state.view3d.length / step), availSamples);
  const cols = Math.max(2, Math.min(requestedCols, Math.floor(totalSamples / 2)));
  const rows = Math.max(2, Math.min(256, Math.floor(totalSamples / cols)));
  const n = rows * cols;

  const showWire = isChecked3D('opt-wire', true);
  const showMarks = isChecked3D('opt-diffpts', false);
  const showValues = isChecked3D('opt-values', false);
  const heightScale = (Number(document.getElementById('z-scale')?.value) || 100) / 100;

  const v1 = new Float64Array(n);
  const v2 = new Float64Array(n);
  const marks = new Uint8Array(n);

  for (let i = 0; i < n; i++) {
    const off = baseOff + i * step;
    const a = readSampleValue(state.baseBytes, off, sampleWidth, endian) ?? 0;
    const b = readSampleValue(state.activeBytes, off, sampleWidth, endian) ?? 0;
    v1[i] = a;
    v2[i] = b;
    let edited = false;
    for (let k = 0; k < step; k++) {
      if (isEditedAt(off + k)) edited = true;
    }
    if (edited) marks[i] = 2;
    else if (!state.isSingleMode && a !== b) marks[i] = 1;
  }

  const z = new Float64Array(n);
  let zGhost = null;
  for (let i = 0; i < n; i++) {
    const a = v1[i];
    const b = v2[i];
    if (zMode === 'file1') z[i] = a;
    else if (zMode === 'diff_abs') z[i] = b - a;
    else if (zMode === 'diff_pct') z[i] = a !== 0 ? ((b - a) / a) * 100 : 0;
    else z[i] = b;
  }
  if (zMode === 'both') zGhost = v1;

  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < n; i++) {
    if (z[i] < minZ) minZ = z[i];
    if (z[i] > maxZ) maxZ = z[i];
    if (zGhost) {
      if (zGhost[i] < minZ) minZ = zGhost[i];
      if (zGhost[i] > maxZ) maxZ = zGhost[i];
    }
  }
  if (minZ === maxZ) maxZ = minZ + 1;

  const cell = 16 / (Math.max(cols, rows) - 1);
  const W = (cols - 1) * cell;
  const D = (rows - 1) * cell;
  const H = 7 * heightScale;
  const span = maxZ - minZ;

  const geom = buildSurfaceGeometry(z, rows, cols, cell, W, D, minZ, maxZ, H);
  const mat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.45,
    metalness: 0.15,
    side: THREE.DoubleSide,
  });
  mesh3d = new THREE.Mesh(geom, mat);
  mesh3d.renderOrder = 0;
  group3d.add(mesh3d);

  if (showWire) {
    const wire = buildGridLines(z, rows, cols, cell, W, D, minZ, maxZ, H, 0.015, 0x0b1220, 0.5);
    wire.renderOrder = 1;
    group3d.add(wire);
  }

  // Superposition F1 + F2 : la surface de File 1 (voile cyan) ne doit apparaitre
  // que la ou elle est REELLEMENT au-dessus de File 2. Auparavant, son quadrillage
  // etait dessine un peu plus haut que celui de File 2 et son voile a la meme
  // hauteur : partout ou les valeurs sont egales (la majorite d'une carto), File 1
  // passait devant File 2, et l'ordre de dessin variait selon l'angle de vue.
  if (zGhost) {
    const ghostGeom = buildSurfaceGeometry(zGhost, rows, cols, cell, W, D, minZ, maxZ, H);
    const ghost = new THREE.Mesh(
      ghostGeom,
      new THREE.MeshBasicMaterial({
        color: 0x38bdf8,
        transparent: true,
        opacity: 0.16,
        side: THREE.DoubleSide,
        depthWrite: false,
        // Repousse legerement le voile derriere File 2 la ou ils se confondent.
        polygonOffset: true,
        polygonOffsetFactor: 2,
        polygonOffsetUnits: 2,
      })
    );
    ghost.renderOrder = 2; // toujours apres la surface opaque de File 2
    group3d.add(ghost);
    // Quadrillage de File 1 legerement SOUS sa surface : cache par File 2 quand les
    // valeurs sont egales, visible seulement quand File 1 depasse.
    const ghostWire = buildGridLines(zGhost, rows, cols, cell, W, D, minZ, maxZ, H, -0.02, 0x38bdf8, 0.8);
    ghostWire.renderOrder = 3;
    group3d.add(ghostWire);
  }

  if (showMarks) {
    const diffPts = [];
    const editPts = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const i = r * cols + c;
        if (!marks[i]) continue;
        const p = [c * cell - W / 2, ((z[i] - minZ) / span) * H + 0.15, r * cell - D / 2];
        (marks[i] === 2 ? editPts : diffPts).push(...p);
      }
    }
    const addPoints = (arr, hex) => {
      if (!arr.length) return;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
      group3d.add(
        new THREE.Points(
          g,
          new THREE.PointsMaterial({ color: hex, size: 8, sizeAttenuation: false })
        )
      );
    };
    addPoints(diffPts, 0xf43f5e);
    addPoints(editPts, 0xfbbf24);
  }

  if (showValues && n <= 256) {
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const i = r * cols + c;
        const s = makeTextSprite(fmt3DValue(z[i], zMode), { color: '#f8fafc', size: 0.5 });
        s.position.set(c * cell - W / 2, ((z[i] - minZ) / span) * H + 0.6, r * cell - D / 2);
        group3d.add(s);
      }
    }
  }

  addAxes3D({ rows, cols, cell, W, D, H, minZ, maxZ, zMode });

  cell3d = { rows, cols, step, baseOff, v1, v2, z, marks, zMode, cell, W, D, H, minZ, maxZ };
  state.has3d = true;

  const fitKey = `${rows}x${cols}x${heightScale}`;
  if (state.view3dFitKey !== fitKey) {
    state.view3dFitKey = fitKey;
    fitCamera3D();
  }

  if (badge) {
    badge.classList.remove('hidden');
    const diffCount = marks.reduce((acc, m) => acc + (m === 1 ? 1 : 0), 0);
    const editCount = marks.reduce((acc, m) => acc + (m === 2 ? 1 : 0), 0);
    let text = `${state.view3d.label || fmtHex(baseOff)} • ${rows}×${cols}`;
    if (diffCount) text += ` • ${diffCount} diff`;
    if (editCount) text += ` • ${editCount} edited`;
    badge.textContent = text;
  }
  if (legend) {
    legend.classList.remove('hidden');
    document.getElementById('legend-min').textContent = fmt3DValue(minZ, zMode);
    document.getElementById('legend-max').textContent = fmt3DValue(maxZ, zMode);
  }
  render3DFileLegend(zMode);
  sel3dObject = null; // detruit par clear3DGroup
  updateSelection3D();
}

/**
 * Legende en bas a gauche de la 3D : quelle surface correspond a quel fichier,
 * avec son nom, selon le mode de hauteur choisi (evite de confondre F1 et F2,
 * surtout apres un echange des fichiers).
 */
function render3DFileLegend(zMode) {
  const box = document.getElementById('map3d-files');
  if (!box) return;
  // Version compacte : pastille de couleur + etiquette F1 / F2 (memes couleurs
  // que les fichiers dans la barre du haut).
  if (state.isSingleMode) {
    box.classList.add('hidden');
    return;
  }
  const item = (swatch, tag) =>
    `<span class="map3d-file-item"><span class="map3d-swatch ${swatch}"></span><span class="map3d-file-tag ${tag.toLowerCase()}">${tag}</span></span>`;

  let html;
  if (zMode === 'both') html = item('surface', 'F2') + item('veil', 'F1');
  else if (zMode === 'file1') html = item('surface', 'F1');
  else if (zMode === 'diff_abs' || zMode === 'diff_pct') {
    html = `${item('surface', 'F2')}<span class="map3d-file-op">−</span><span class="map3d-file-tag f1">F1</span>`;
  } else html = item('surface', 'F2');

  box.innerHTML = html;
  box.classList.remove('hidden');
}

export function schedule3DRefresh() {
  if (!state.has3d) return;
  const pane = document.getElementById('pane-3d');
  if (!pane || pane.classList.contains('hidden-pane')) return;
  clearTimeout(state.refresh3dTimer);
  state.refresh3dTimer = setTimeout(render3DMap, 120);
}

/**
 * Affiche en 3D une fenetre d'environ 256 valeurs a partir de `offset`
 * (meme decoupage que "Cursor 3D"). `prefix` sert au libelle du badge.
 */
function show3DWindowAt(offset, prefix) {
  const fmt = document.getElementById('bit-mode')?.value || '16-bit LoHi';
  const step = fmt.startsWith('16-bit') ? 2 : 1;
  const targetCols = Math.max(2, Math.min(128, Number(document.getElementById('cols-input')?.value) || 16));
  const availSamples = Math.max(0, Math.floor((state.activeBytes.length - offset) / step));
  const desiredSamples = Math.min(256, availSamples);
  const effCols = Math.max(2, Math.min(targetCols, Math.floor((desiredSamples || 4) / 2)));
  const effRows = Math.max(2, Math.min(16, Math.floor((desiredSamples || 4) / effCols)));

  state.view3d = {
    offset,
    length: Math.max(4, desiredSamples) * step,
    cols: effCols,
    rows: effRows,
    label: `${prefix} ${fmtHex(offset)} • ${effRows}×${effCols}`,
  };
  document.getElementById('cols-input').value = String(effCols);
  render3DMap();
}

function inspectCursorIn3D() {
  if (!state.activeBytes.length) return;
  ensurePaneVisible('pane-3d');
  show3DWindowAt(state.cursorOffset, 'Cursor');
}

let follow3DTimer = null;

/**
 * La 3D suit le curseur de l'editeur hex (clic, fleches, Page haut / bas) :
 * 1. curseur deja dans la zone affichee en 3D : rien ne bouge ;
 * 2. dans une cartographie detectee : sa grille complete ;
 * 3. dans un bloc de differences : comme un clic dans le volet Diffs ;
 * 4. sinon : la zone autour du curseur.
 * Leger delai : maintenir une fleche ne recalcule pas la 3D a chaque touche.
 */
export function follow3DToCursor() {
  clearTimeout(follow3DTimer);
  follow3DTimer = setTimeout(() => {
    if (!state.activeBytes.length) return;
    const off = state.cursorOffset;
    const v = state.view3d;
    if (state.has3d && off >= v.offset && off < v.offset + v.length) return;

    const map = state.maps.find((m) => off >= m.offset && off < m.offset + m.length);
    if (map) {
      const cols = map.cols || 16;
      const rows = map.rows || Math.max(1, Math.floor(map.length / 32));
      state.view3d = { offset: map.offset, length: map.length, cols, rows, label: `${fmtHex(map.offset)} • ${rows}×${cols}` };
      const colsInput = document.getElementById('cols-input');
      if (colsInput) colsInput.value = String(cols);
      render3DMap();
      return;
    }

    const block = state.blocks.find((b) => off >= b.offset && off < b.offset + b.length);
    if (block) {
      follow3DToDiff(off, block);
      return;
    }
    show3DWindowAt(Math.max(0, off - 32) & ~1, 'Cursor');
  }, 150);
}

/**
 * La 3D suit une difference cliquee (tableau des differences, ◀ Diff / Diff ▶) :
 * - bloc reconnu comme cartographie : sa grille complete ;
 * - sinon : la zone autour de la difference (un peu avant, pour voir le contexte).
 * La vue affichee ne change pas : si la 3D est visible, elle se met a jour.
 */
export function follow3DToDiff(offset, block = null) {
  if (!state.activeBytes.length) return;
  if (block?.is_map_candidate && block.cols >= 2 && block.rows >= 2) {
    state.view3d = {
      offset: block.offset,
      length: block.length,
      cols: block.cols,
      rows: block.rows,
      label: `Diff ${fmtHex(block.offset)} • ${block.rows}×${block.cols}`,
    };
    document.getElementById('cols-input').value = String(block.cols);
    render3DMap();
    return;
  }
  // Debut aligne sur 2 octets pour ne pas decaler les valeurs 16 bits.
  const start = Math.max(0, offset - 32) & ~1;
  show3DWindowAt(start, 'Diff');
}

document.getElementById('btn-sync-cursor-to-3d')?.addEventListener('click', inspectCursorIn3D);
document.getElementById('btn-inspect-cursor-3d')?.addEventListener('click', inspectCursorIn3D);
document.getElementById('z-mode')?.addEventListener('change', () => {
  state.userPicked3DZMode = true;
  render3DMap();
});
['bit-mode', 'cols-input'].forEach((id) =>
  document.getElementById(id)?.addEventListener('change', render3DMap)
);
['opt-wire', 'opt-diffpts', 'opt-values'].forEach((id) =>
  document.getElementById(id)?.addEventListener('change', render3DMap)
);
document.getElementById('z-scale')?.addEventListener('input', () => {
  clearTimeout(state.zScaleTimer);
  state.zScaleTimer = setTimeout(render3DMap, 40);
});
document.getElementById('btn-reset-3d')?.addEventListener('click', fitCamera3D);
