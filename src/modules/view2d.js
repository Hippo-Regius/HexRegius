// Vue 2D (courbes File 1 / File 2), minimap, navigation entre differences.

import { state } from './state.js';
import { fmtHex, setStatus } from './utils.js';
import { ensurePaneVisible } from './layout.js';
import { selRange, setCursorOffset } from './hex-view.js';
import { isDiffAt } from './edits.js';
import { follow3DToDiff } from './view3d.js';

export function readSampleValue(buf, offset, width, endian) {
  if (!buf || offset < 0 || offset >= buf.length) return null;
  const le = endian === 'LoHi';
  if (width === '8-bit') return buf[offset];
  if (width === '16-bit') {
    if (offset + 1 >= buf.length) return null;
    return le ? buf[offset] | (buf[offset + 1] << 8) : (buf[offset] << 8) | buf[offset + 1];
  }
  if (width === '32-bit') {
    if (offset + 3 >= buf.length) return null;
    const dv = new DataView(buf.buffer, buf.byteOffset + offset, 4);
    return dv.getUint32(0, le);
  }
  return buf[offset];
}

function get2DStepBytes() {
  if (state.view2d.width === '16-bit') return 2;
  if (state.view2d.width === '32-bit') return 4;
  return 1;
}

function get2DVisibleSampleCount(canvasWidth) {
  const baseSamples = Math.max(32, Math.floor(canvasWidth / 4));
  return Math.max(16, Math.floor((baseSamples * 100) / state.view2d.zoomPct));
}

export function render2DMinimap() {
  const canvas = document.getElementById('map2d-minimap-canvas');
  if (!canvas) return;
  const rect = canvas.parentElement.getBoundingClientRect();
  const w = Math.max(100, Math.floor(rect.width));
  const h = Math.max(24, Math.floor(rect.height));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }

  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, w, h);

  const totalLen = state.activeBytes.length;
  if (!totalLen) return;

  ctx.fillStyle = 'rgba(56, 189, 248, 0.35)';
  for (const m of state.maps) {
    const x = (m.offset / totalLen) * w;
    const mw = Math.max(2, (m.length / totalLen) * w);
    // Cartos potentielles en plus discret que les cartos detectees.
    ctx.fillStyle = m.confidence === 'potential' ? 'rgba(251, 191, 36, 0.22)' : 'rgba(56, 189, 248, 0.45)';
    ctx.fillRect(x, 2, mw, h - 4);
  }

  if (!state.isSingleMode && state.blocks.length) {
    ctx.fillStyle = 'rgba(244, 63, 94, 0.65)';
    for (const b of state.blocks) {
      const x = (b.offset / totalLen) * w;
      const bw = Math.max(2, (b.length / totalLen) * w);
      ctx.fillRect(x, h - 8, bw, 6);
    }
  }

  const mainCanvas = document.getElementById('map2d-canvas');
  const visBytes = get2DVisibleSampleCount(mainCanvas?.width || 600) * get2DStepBytes();
  const vx = (state.view2d.startOffset / totalLen) * w;
  const vw = Math.max(6, Math.min(w - vx, (visBytes / totalLen) * w));
  ctx.strokeStyle = '#fbbf24';
  ctx.lineWidth = 1.5;
  ctx.strokeRect(vx, 1, vw, h - 2);
}

document.getElementById('map2d-minimap-canvas')?.addEventListener('mousedown', (e) => {
  if (!state.activeBytes.length) return;
  const rect = e.target.getBoundingClientRect();
  const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  state.view2d.startOffset = Math.floor(ratio * state.activeBytes.length);
  render2DView();
  render2DMinimap();
});

export function render2DView() {
  const canvas = document.getElementById('map2d-canvas');
  const empty = document.getElementById('map2d-empty');
  if (!canvas) return;

  const rect = canvas.parentElement.getBoundingClientRect();
  const w = Math.max(120, Math.floor(rect.width));
  const h = Math.max(100, Math.floor(rect.height));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }

  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, w, h);

  if (!state.activeBytes.length) {
    empty?.classList.remove('hidden');
    return;
  }
  empty?.classList.add('hidden');

  const step = get2DStepBytes();
  const sampleCount = get2DVisibleSampleCount(w);
  const start = Math.max(0, Math.min(state.activeBytes.length - step, state.view2d.startOffset));
  state.view2d.startOffset = start;

  const navInput = document.getElementById('nav2d-offset');
  if (navInput && document.activeElement !== navInput) {
    navInput.value = fmtHex(start);
  }

  const pts1 = [];
  const pts2 = [];
  let minV = Infinity;
  let maxV = -Infinity;

  for (let i = 0; i < sampleCount; i++) {
    const off = start + i * step;
    if (off >= state.activeBytes.length) break;
    const v1 = readSampleValue(state.baseBytes, off, state.view2d.width, state.view2d.endian);
    const v2 = readSampleValue(state.activeBytes, off, state.view2d.width, state.view2d.endian);
    pts1.push({ off, val: v1 });
    pts2.push({ off, val: v2 });
    if (v1 !== null) {
      if (v1 < minV) minV = v1;
      if (v1 > maxV) maxV = v1;
    }
    if (v2 !== null) {
      if (v2 < minV) minV = v2;
      if (v2 > maxV) maxV = v2;
    }
  }

  state.view2d.lastPtsCount = pts2.length;

  if (!Number.isFinite(minV)) {
    minV = 0;
    maxV = 255;
  }
  if (minV === maxV) maxV = minV + 1;

  if (state.view2d.autoScale) {
    document.getElementById('y-min-2d').value = String(minV);
    document.getElementById('y-max-2d').value = String(maxV);
  } else {
    minV = Number(document.getElementById('y-min-2d').value) || 0;
    maxV = Number(document.getElementById('y-max-2d').value) || 65535;
    if (maxV <= minV) maxV = minV + 1;
  }

  ctx.strokeStyle = 'rgba(148, 163, 184, 0.1)';
  ctx.lineWidth = 1;
  for (let g = 1; g < 4; g++) {
    const gy = (h / 4) * g;
    ctx.beginPath();
    ctx.moveTo(0, gy);
    ctx.lineTo(w, gy);
    ctx.stroke();
  }

  const padY = 14;
  const plotH = h - padY * 2;
  const toY = (v) => padY + plotH - ((v - minV) / (maxV - minV)) * plotH;
  const toX = (i) => (pts2.length > 1 ? (i / (pts2.length - 1)) * w : 0);

  // Selection commune (Hex / 2D / 3D) : bande violette sous les courbes.
  const sel = selRange();
  if (sel && pts2.length) {
    const a = Math.max(sel[0], start);
    const b = Math.min(sel[1], start + pts2.length * step - 1);
    if (a <= b) {
      const x1 = toX(Math.floor((a - start) / step));
      const x2 = toX(Math.floor((b - start) / step));
      ctx.fillStyle = 'rgba(139, 92, 246, 0.2)';
      ctx.fillRect(x1 - 2, 0, Math.max(4, x2 - x1 + 4), h);
      ctx.strokeStyle = 'rgba(167, 139, 250, 0.75)';
      ctx.lineWidth = 1;
      ctx.strokeRect(x1 - 2, 0.5, Math.max(4, x2 - x1 + 4), h - 1);
    }
  }

  if (!state.isSingleMode && (state.view2d.curve === 'file1' || state.view2d.curve === 'both')) {
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    pts1.forEach((p, i) => {
      if (p.val === null) return;
      const x = toX(i);
      const y = toY(p.val);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  }

  if (state.isSingleMode || state.view2d.curve === 'file2' || state.view2d.curve === 'both') {
    ctx.strokeStyle = state.isSingleMode ? '#38bdf8' : '#f472b6';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    pts2.forEach((p, i) => {
      if (p.val === null) return;
      const x = toX(i);
      const y = toY(p.val);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  }

  if (state.cursorOffset >= start && state.cursorOffset <= start + pts2.length * step) {
    const idx = Math.floor((state.cursorOffset - start) / step);
    const cx = toX(idx);
    ctx.strokeStyle = 'rgba(251, 191, 36, 0.75)';
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(cx, 0);
    ctx.lineTo(cx, h);
    ctx.stroke();
    ctx.setLineDash([]);
  }
}

document.getElementById('map2d-canvas')?.addEventListener('mousemove', (e) => {
  if (!state.activeBytes.length) return;
  const canvas = e.currentTarget;
  const rect = canvas.getBoundingClientRect();
  const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  const step = get2DStepBytes();
  const ptsCount = state.view2d.lastPtsCount || get2DVisibleSampleCount(canvas.width);
  const idx = Math.round(ratio * Math.max(0, ptsCount - 1));
  const off = state.view2d.startOffset + idx * step;
  if (off >= state.activeBytes.length) return;

  const v1 = readSampleValue(state.baseBytes, off, state.view2d.width, state.view2d.endian);
  const v2 = readSampleValue(state.activeBytes, off, state.view2d.width, state.view2d.endian);
  document.getElementById('info-2d-offset').textContent = fmtHex(off);
  document.getElementById('info-2d-f1').textContent = v1 !== null ? String(v1) : '—';
  document.getElementById('info-2d-f2').textContent = v2 !== null ? String(v2) : '—';
  document.getElementById('info-2d-delta').textContent = v1 !== null && v2 !== null ? String(v2 - v1) : '0';
});

/** Offset (octet) sous la souris dans la courbe 2D. */
function offsetAt2DPointer(e) {
  const canvas = document.getElementById('map2d-canvas');
  const rect = canvas.getBoundingClientRect();
  const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  const step = get2DStepBytes();
  const ptsCount = state.view2d.lastPtsCount || get2DVisibleSampleCount(canvas.width);
  const idx = Math.round(ratio * Math.max(0, ptsCount - 1));
  return state.view2d.startOffset + idx * step;
}

// Clic = curseur ; glisser ou Maj+clic = selection (partagee avec Hex et 3D).
let drag2dAnchor = null;

document.getElementById('map2d-canvas')?.addEventListener('mousedown', (e) => {
  if (!state.activeBytes.length || e.button !== 0) return;
  e.preventDefault();
  const off = offsetAt2DPointer(e);
  if (e.shiftKey) {
    setCursorOffset(off, true, true);
  } else {
    setCursorOffset(off, true);
    drag2dAnchor = state.cursorOffset;
  }
});

document.getElementById('map2d-canvas')?.addEventListener('mousemove', (e) => {
  if (drag2dAnchor === null || !(e.buttons & 1)) return;
  // Fin de la valeur survolee (8/16/32 bits) incluse dans la selection.
  const off = offsetAt2DPointer(e);
  const end = off >= drag2dAnchor ? off + get2DStepBytes() - 1 : off;
  if (end === state.cursorOffset) return;
  state.selAnchor = drag2dAnchor;
  setCursorOffset(end, true, true);
});

window.addEventListener('mouseup', () => {
  drag2dAnchor = null;
});

// Molette : defilement horizontal de la courbe (~1/8 de la fenetre par cran,
// Maj = rapide) ; Ctrl+molette = zoom.
function on2DWheel(e) {
  if (!state.activeBytes.length) return;
  e.preventDefault();
  if (e.ctrlKey) {
    const z = state.view2d.zoomPct;
    state.view2d.zoomPct = e.deltaY < 0 ? Math.min(800, z * 2) : Math.max(25, Math.floor(z / 2));
    const sel = document.getElementById('zoom-2d-select');
    if (sel) sel.value = String(state.view2d.zoomPct);
  } else {
    const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
    if (!delta) return;
    const step = get2DStepBytes();
    const visible = (state.view2d.lastPtsCount || 64) * step;
    const notch = Math.max(step, Math.floor(visible / 8 / step) * step) * (e.shiftKey ? 8 : 1);
    const max = Math.max(0, state.activeBytes.length - step);
    const next = state.view2d.startOffset + Math.sign(delta) * notch;
    state.view2d.startOffset = Math.max(0, Math.min(max, next));
  }
  render2DView();
  render2DMinimap();
}
document.getElementById('map2d-canvas')?.addEventListener('wheel', on2DWheel, { passive: false });
document.getElementById('map2d-minimap-canvas')?.addEventListener('wheel', on2DWheel, { passive: false });

// Synchronisation : la fenetre 2D suit le curseur s'il sort de l'ecran, et la
// bande de selection est redessinee.
let sync2dRaf = null;
window.addEventListener('hexregius:cursor', () => {
  if (sync2dRaf) return;
  sync2dRaf = requestAnimationFrame(() => {
    sync2dRaf = null;
    if (!state.activeBytes.length) return;
    const step = get2DStepBytes();
    const visible = (state.view2d.lastPtsCount || 64) * step;
    const cur = state.cursorOffset;
    if (drag2dAnchor === null && (cur < state.view2d.startOffset || cur >= state.view2d.startOffset + visible)) {
      state.view2d.startOffset = Math.max(0, cur - Math.floor(visible / 4)) & ~(step - 1);
    }
    render2DView();
    render2DMinimap();
  });
});

document.querySelectorAll('#width-2d-group .seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#width-2d-group .seg-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.view2d.width = btn.dataset.width;
    render2DView();
  });
});

document.querySelectorAll('#endian-2d-group .seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#endian-2d-group .seg-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.view2d.endian = btn.dataset.endian;
    render2DView();
  });
});

document.querySelectorAll('#curve-2d-group .seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#curve-2d-group .seg-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.view2d.curve = btn.dataset.curve;
    render2DView();
  });
});

document.getElementById('btn-2d-auto')?.addEventListener('click', (e) => {
  state.view2d.autoScale = !state.view2d.autoScale;
  e.currentTarget.classList.toggle('active', state.view2d.autoScale);
  render2DView();
});

['y-min-2d', 'y-max-2d'].forEach((id) => {
  document.getElementById(id)?.addEventListener('change', () => {
    state.view2d.autoScale = false;
    document.getElementById('btn-2d-auto')?.classList.remove('active');
    render2DView();
  });
});

document.getElementById('zoom-2d-select')?.addEventListener('change', (e) => {
  state.view2d.zoomPct = Number(e.target.value) || 100;
  render2DView();
  render2DMinimap();
});

document.getElementById('btn-2d-zoom-in')?.addEventListener('click', () => {
  state.view2d.zoomPct = Math.min(800, state.view2d.zoomPct * 2);
  document.getElementById('zoom-2d-select').value = String(state.view2d.zoomPct);
  render2DView();
  render2DMinimap();
});

document.getElementById('btn-2d-zoom-out')?.addEventListener('click', () => {
  state.view2d.zoomPct = Math.max(25, Math.floor(state.view2d.zoomPct / 2));
  document.getElementById('zoom-2d-select').value = String(state.view2d.zoomPct);
  render2DView();
  render2DMinimap();
});

document.getElementById('btn-2d-step-back')?.addEventListener('click', () => {
  state.view2d.startOffset = Math.max(0, state.view2d.startOffset - 16);
  render2DView();
  render2DMinimap();
});
document.getElementById('btn-2d-step-fwd')?.addEventListener('click', () => {
  state.view2d.startOffset += 16;
  render2DView();
  render2DMinimap();
});
document.getElementById('btn-2d-big-back')?.addEventListener('click', () => {
  state.view2d.startOffset = Math.max(0, state.view2d.startOffset - 256);
  render2DView();
  render2DMinimap();
});
document.getElementById('btn-2d-big-fwd')?.addEventListener('click', () => {
  state.view2d.startOffset += 256;
  render2DView();
  render2DMinimap();
});

// Navigation Diffs 2D (◀ Diff / Diff ▶)
/**
 * Debut de la zone de differences suivante (direction > 0) ou precedente,
 * en partant de `from` et en faisant le tour du fichier. null si aucune.
 * On navigue de zone en zone (debut de chaque suite d'octets differents),
 * sinon chaque clic n'avancerait que d'un octet a l'interieur d'une zone.
 * Parcours direct des buffers : rien n'est stocke en memoire.
 */
function findDiffRunStart(from, direction) {
  const maxLen = Math.max(state.baseBytes.length, state.activeBytes.length);
  if (!maxLen) return null;
  const isRunStart = (i) => isDiffAt(i) && !isDiffAt(i - 1);
  for (let k = 1; k <= maxLen; k++) {
    const i = (((from + direction * k) % maxLen) + maxLen) % maxLen;
    if (isRunStart(i)) return i;
  }
  return null;
}

function jumpTo2DDiff(direction) {
  if (!state.activeBytes.length || state.isSingleMode) return;
  const target = findDiffRunStart(state.view2d.startOffset, direction > 0 ? 1 : -1);
  if (target === null) {
    setStatus('No differences found', 'idle');
    return;
  }

  state.view2d.startOffset = Math.max(0, Math.min(state.activeBytes.length - 1, target));
  setCursorOffset(target, true);
  render2DView();
  render2DMinimap();
  // La 3D suit aussi (grille complete si la difference est une cartographie).
  const block = state.blocks.find((b) => target >= b.offset && target < b.offset + b.length);
  follow3DToDiff(target, block || null);
  setStatus(`2D jumped to diff ${fmtHex(target)}`, 'ready');
}

document.getElementById('btn-2d-prev-diff')?.addEventListener('click', () => jumpTo2DDiff(-1));
document.getElementById('btn-2d-next-diff')?.addEventListener('click', () => jumpTo2DDiff(1));

// Validation manuelle de #nav2d-offset
function applyNav2DOffsetInput() {
  const inp = document.getElementById('nav2d-offset');
  if (!inp || !state.activeBytes.length) return;
  const raw = inp.value.trim();
  if (!raw) {
    inp.value = fmtHex(state.view2d.startOffset);
    return;
  }
  const isHex = /^0x/i.test(raw) || (/^[0-9a-fA-F]+$/.test(raw) && !/^\d+$/.test(raw));
  const val = isHex ? parseInt(raw.replace(/^0x/i, ''), 16) : parseInt(raw, 10);
  if (!Number.isNaN(val)) {
    const clamped = Math.max(0, Math.min(state.activeBytes.length - 1, val));
    state.view2d.startOffset = clamped;
    render2DView();
    render2DMinimap();
  } else {
    inp.value = fmtHex(state.view2d.startOffset);
  }
}

document.getElementById('nav2d-offset')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    applyNav2DOffsetInput();
    e.currentTarget.blur();
  }
});
document.getElementById('nav2d-offset')?.addEventListener('change', applyNav2DOffsetInput);

document.getElementById('btn-sync-cursor-to-2d')?.addEventListener('click', () => {
  ensurePaneVisible('pane-2d');
  state.view2d.startOffset = Math.max(0, state.cursorOffset - 64);
  render2DView();
  render2DMinimap();
});
