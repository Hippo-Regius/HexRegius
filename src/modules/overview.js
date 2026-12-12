// Overview page: the file at a glance, shown with each new file (files.js).
// - ECU identification and whether File 1 and File 2 match;
// - key numbers (bytes changed, maps raised / lowered, average change), or
//   the size and the maps found for a single file;
// - where the changes (or the maps) are across the file; a click opens the
//   Hex there;
// - the maps as cards with a thumbnail colored by value (same scale as the
//   3D); a click opens the map.
// layout.js shows it in place of the views (setOverview).

import { state } from './state.js';
import { escapeHtml, fmtBytes, fmtHex, mapValueBytes } from './utils.js';
import { ensurePaneVisible, isOverviewShown, openSidePanel, setOverview } from './layout.js';
import { setCursorOffset } from './hex-view.js';
import { countMapKinds, selectMap } from './explorer.js';
import { defTitle, getMapDef } from './map-defs.js';
import { themeColor, themeRgba } from './theme.js';

const MAX_CARDS = 48;
// Value scale of the 3D surface: blue, cyan, green, yellow, red.
const HEAT = [
  [29, 78, 216],
  [6, 182, 212],
  [34, 197, 94],
  [234, 179, 8],
  [239, 68, 68],
];

let summaryRef = null;
let ecuRef = null;
let sortBy = 'change';
let thumbsStale = false; // edits since the thumbnails were drawn

const n = (v) => Number(v).toLocaleString('en-US');

/** "▲ +8.4 %" / "▼ −4.0 %": the arrow and the sign carry the direction. */
export function fmtPct(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  if (v > 0) return `▲ +${v.toFixed(1)} %`;
  if (v < 0) return `▼ −${Math.abs(v).toFixed(1)} %`;
  return '0.0 %';
}

/** Direction of a changed map: its average change, else raised vs lowered. */
function mapDirection(m) {
  if (Number.isFinite(m.mean_diff_pct) && m.mean_diff_pct !== 0) return Math.sign(m.mean_diff_pct);
  return Math.sign((m.raised || 0) - (m.lowered || 0));
}

function fileLength() {
  return Math.max(state.baseBytes.length, state.activeBytes.length);
}

// --- ECU ------------------------------------------------------------------------
function renderEcu() {
  const el = document.getElementById('ov-ecu');
  if (!el) return;
  const f1 = summaryRef?.file1_ecu;
  const f2 = summaryRef?.file2_ecu;
  const main = f1 && (f1.ecu_type || f1.hw || f1.sw) ? f1 : f2 || f1;
  let badge = '';
  if (!state.isSingleMode && ecuRef) {
    badge = ecuRef.mismatch
      ? '<span class="ov-badge warn">⚠ F1 and F2 differ</span>'
      : '<span class="ov-badge ok">✓ F1 and F2 match</span>';
  }
  const ref = (label, v) =>
    `<div><div class="ov-lbl">${label}</div><div class="ov-ref mono">${v ? escapeHtml(v) : '—'}</div></div>`;
  el.innerHTML = `<div class="ov-ecu-head"><span class="ov-lbl">ECU</span>${badge}</div>
    <div class="ov-ecu-type">${escapeHtml(main?.ecu_type || 'Unknown ECU')}</div>
    <div class="ov-ecu-refs">${ref('Hardware', main?.hw)}${ref('Software', main?.sw)}</div>`;
  el.title = 'Open the ECU panel';
}

// --- Key numbers ----------------------------------------------------------------
function setStat(i, label, value, sub, valueClass = '') {
  const el = document.getElementById(`ov-stat-${i}`);
  if (!el) return;
  el.classList.toggle('hidden', label === null);
  if (label === null) return;
  el.innerHTML = `<span class="ov-lbl">${label}</span>
    <span class="ov-big ${valueClass}">${value}</span>
    <span class="ov-sub">${sub}</span>`;
}

function renderStats() {
  if (state.isSingleMode) {
    const len = state.activeBytes.length;
    const kinds = countMapKinds();
    setStat(1, 'File size', fmtBytes(len), `${n(len)} bytes`);
    setStat(2, 'Maps detected', n(kinds.detected), `+ ${n(kinds.potential)} potential`);
    setStat(3, null);
    return;
  }
  const len = fileLength() || 1;
  const total = summaryRef?.total_diff_bytes ?? 0;
  const share = (total / len) * 100;
  // A few bytes in a big file: not "0.00 %", which reads as no change.
  const shareTxt = total > 0 && share < 0.01 ? '< 0.01' : share.toFixed(2);
  setStat(1, 'Bytes changed', n(total), `${shareTxt} % of the file · ${n(state.blocksTotal)} blocks`);

  const maps = state.maps;
  const up = maps.filter((m) => mapDirection(m) > 0).length;
  const down = maps.filter((m) => mapDirection(m) < 0).length;
  setStat(2, 'Maps changed', n(maps.length), `▲ ${n(up)} raised · ▼ ${n(down)} lowered`);

  const withPct = maps.filter((m) => Number.isFinite(m.mean_diff_pct));
  if (!withPct.length) {
    setStat(3, 'Average change', '—', maps.length ? 'no percentage: the values changed from 0' : 'no map changed');
    return;
  }
  const avg = withPct.reduce((s, m) => s + m.mean_diff_pct, 0) / withPct.length;
  const big = withPct.reduce((a, b) => (Math.abs(b.mean_diff_pct) > Math.abs(a.mean_diff_pct) ? b : a));
  setStat(3, 'Average on changed maps', fmtPct(avg), `biggest: ${fmtHex(big.offset)} ${fmtPct(big.mean_diff_pct)}`);
}

// --- Where the changes are --------------------------------------------------------
function renderStrip() {
  const canvas = document.getElementById('ov-strip');
  if (!canvas) return;
  const compare = !state.isSingleMode;
  document.getElementById('ov-where-title').textContent = compare ? 'Where the changes are' : 'Where the maps are';
  const len = fileLength();
  document.getElementById('ov-where-sub').textContent = len ? `${fmtBytes(len)} · click to open the Hex there` : '';
  const axis = document.getElementById('ov-axis');
  if (axis) {
    axis.innerHTML = [0, 0.25, 0.5, 0.75, 1]
      .map((f) => `<span>${fmtHex(Math.max(0, Math.round(f * len) - (f === 1 ? 1 : 0)))}</span>`)
      .join('');
  }

  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(100, Math.floor(canvas.clientWidth));
  const h = Math.max(20, Math.floor(canvas.clientHeight));
  canvas.width = Math.floor(w * dpr);
  canvas.height = Math.floor(h * dpr);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  if (!len) return;

  // Maps: thin marks at the bottom (accent).
  ctx.fillStyle = themeRgba('accent-rgb', compare ? 0.55 : 0.8);
  for (const m of state.maps) {
    const x = (m.offset / len) * w;
    const mw = Math.max(2, (m.length / len) * w);
    if (compare) ctx.fillRect(x, h - 5, mw, 4);
    else ctx.fillRect(x, 4, mw, h - 8);
  }
  if (!compare) return;

  // Differences: density of every changed byte (File 2 color).
  const bins = state.diffBins;
  const f2 = themeColor('f2-rgb');
  if (bins.length) {
    const bw = w / bins.length;
    bins.forEach((v, k) => {
      if (!v) return;
      ctx.fillStyle = `rgba(${f2}, ${(0.35 + (0.65 * v) / 255).toFixed(3)})`;
      ctx.fillRect(k * bw, 4, Math.max(2, bw), h - 12);
    });
  } else {
    ctx.fillStyle = `rgba(${f2}, 0.8)`;
    for (const b of state.blocks) ctx.fillRect((b.offset / len) * w, 4, Math.max(2, (b.length / len) * w), h - 12);
  }
}

document.getElementById('ov-strip')?.addEventListener('click', (e) => {
  const len = fileLength();
  if (!len) return;
  const rect = e.currentTarget.getBoundingClientRect();
  const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  const off = Math.min(len - 1, Math.floor(ratio * len));
  ensurePaneVisible('pane-hex');
  setCursorOffset(off - (off % 16), true);
});

// --- Maps ----------------------------------------------------------------------------
function sortedMaps() {
  const list = state.maps.map((m, idx) => ({ m, idx }));
  const change = (m) => (Number.isFinite(m.mean_diff_pct) ? Math.abs(m.mean_diff_pct) : -1);
  if (sortBy === 'address') list.sort((a, b) => a.m.offset - b.m.offset);
  else if (sortBy === 'size') list.sort((a, b) => b.m.length - a.m.length || a.m.offset - b.m.offset);
  else if (state.isSingleMode) list.sort((a, b) => (b.m.map_score || 0) - (a.m.map_score || 0));
  else list.sort((a, b) => change(b.m) - change(a.m) || (b.m.changed_bytes || 0) - (a.m.changed_bytes || 0));
  return list;
}

function cardHtml({ m, idx }) {
  const name = defTitle(getMapDef(m.offset));
  const kind = m.confidence === 'potential' ? 'Potential' : m.method === 'diff' ? 'Changed zone' : 'Detected';
  let delta;
  let counts;
  if (state.isSingleMode) {
    delta = Number.isFinite(m.map_score) && m.map_score > 0 ? `${Math.round(m.map_score)} %` : '';
    counts = '';
  } else {
    delta = Number.isFinite(m.mean_diff_pct) ? fmtPct(m.mean_diff_pct) : `Δ ${n(m.changed_bytes || 0)} B`;
    counts = `▲${n(m.raised || 0)} ▼${n(m.lowered || 0)}`;
  }
  const title = `${fmtHex(m.offset)} — ${m.rows}×${m.cols} ${m.data_width}${name ? ` — ${name}` : ''}`;
  return `<button type="button" class="ov-map" data-idx="${idx}" title="${escapeHtml(title)}">
      <canvas class="ov-thumb" data-idx="${idx}"></canvas>
      <span class="ov-map-top"><span class="mono ov-addr">${fmtHex(m.offset)}</span><span class="mono ov-delta">${delta}</span></span>
      ${name ? `<span class="ov-map-name">${escapeHtml(name)}</span>` : ''}
      <span class="ov-map-sub"><span>${m.rows}×${m.cols} · ${m.data_width} · ${kind}</span><span>${counts}</span></span>
    </button>`;
}

/** Thumbnail of a map: one pixel per value, scaled up by CSS, colored by value. */
export function drawThumb(canvas, m) {
  const cols = Math.max(1, m.cols || 1);
  const rows = Math.max(1, m.rows || 1);
  const buf = state.activeBytes;
  const step = mapValueBytes(m);
  const vals = [];
  for (let i = 0; i < rows * cols; i++) {
    const k = m.offset + i * step;
    if (k + step > buf.length) break;
    if (step === 1) {
      vals.push(buf[k]);
      continue;
    }
    let v = m.big_endian ? (buf[k] << 8) | buf[k + 1] : buf[k] | (buf[k + 1] << 8);
    if (m.signed && v > 0x7fff) v -= 0x10000;
    vals.push(v);
  }
  if (!vals.length) return;
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of vals) {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  const span = hi - lo || 1;
  canvas.width = cols;
  canvas.height = rows;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(cols, rows);
  vals.forEach((v, i) => {
    const t = ((v - lo) / span) * (HEAT.length - 1);
    const s = Math.min(HEAT.length - 2, Math.floor(t));
    const u = t - s;
    const a = HEAT[s];
    const b = HEAT[s + 1];
    img.data[i * 4] = a[0] + (b[0] - a[0]) * u;
    img.data[i * 4 + 1] = a[1] + (b[1] - a[1]) * u;
    img.data[i * 4 + 2] = a[2] + (b[2] - a[2]) * u;
    img.data[i * 4 + 3] = 255;
  });
  ctx.putImageData(img, 0, 0);
}

function renderMaps() {
  const grid = document.getElementById('ov-grid');
  if (!grid) return;
  thumbsStale = false;
  const compare = !state.isSingleMode;
  document.getElementById('ov-maps-title').textContent = compare ? 'Changed maps' : 'Maps found';
  const sortChange = document.querySelector('#ov-sort [data-sort="change"]');
  if (sortChange) sortChange.textContent = compare ? 'Biggest change' : 'Best score';
  document.getElementById('ov-maps-count').textContent = n(state.maps.length);

  const list = sortedMaps();
  if (!list.length) {
    grid.innerHTML = `<div class="ov-empty">${compare ? 'No map changed between File 1 and File 2.' : 'No map found in this file.'}</div>`;
  } else {
    const shown = list.slice(0, MAX_CARDS);
    grid.innerHTML = shown.map(cardHtml).join('');
    grid.querySelectorAll('canvas.ov-thumb').forEach((cv) => drawThumb(cv, state.maps[Number(cv.dataset.idx)]));
  }
  const more = document.getElementById('ov-more');
  if (more) {
    more.classList.toggle('hidden', list.length <= MAX_CARDS);
    more.textContent = `Show all ${n(list.length)} maps in the Maps panel`;
  }
}

document.getElementById('ov-grid')?.addEventListener('click', (e) => {
  const card = e.target.closest('.ov-map[data-idx]');
  if (!card) return;
  // Back to the views first, so that the Hex scrolls to the map while visible.
  setOverview(false);
  selectMap(Number(card.dataset.idx), true);
});
document.getElementById('ov-more')?.addEventListener('click', () => openSidePanel('side-maps'));
document.getElementById('ov-ecu')?.addEventListener('click', () => openSidePanel('side-ecu'));
document.querySelectorAll('#ov-sort .seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    sortBy = btn.dataset.sort;
    document.querySelectorAll('#ov-sort .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
    renderMaps();
  });
});

// A map, a difference, a bookmark or an ECU reference picked in the side
// panel: leave the Overview first (capture phase, before the item's own
// handler), so that the views are visible when they move to it.
document.getElementById('pane-sidebar')?.addEventListener(
  'click',
  (e) => {
    if (!isOverviewShown()) return;
    const pick = '#map-cards .map-card, #a2l-list .map-card, #blocks-tbody tr[data-idx], #bookmark-list .map-card, .ecu-field[data-ecu-off]';
    if (e.target.closest(pick) && !e.target.closest('.bm-del-btn')) setOverview(false);
  },
  true
);

// --- Entry points ---------------------------------------------------------------------
function render() {
  if (!state.activeBytes.length) return;
  renderEcu();
  renderStats();
  renderMaps();
  // The strip measures its width: draw it once the page is laid out.
  requestAnimationFrame(renderStrip);
}

/** Fills the Overview for the files just analyzed (ecuCmp: from renderEcuInfo). */
export function renderOverview(summary, ecuCmp) {
  summaryRef = summary;
  ecuRef = ecuCmp || null;
  render();
}

window.addEventListener('themechange', render);
// Edits (or Ctrl+Z on this page): the thumbnails show the edited bytes, drawn
// again now if the page is shown, else when it is opened.
window.addEventListener('hexregius:edited', () => {
  if (!state.activeBytes.length) return;
  if (isOverviewShown()) renderMaps();
  else thumbsStale = true;
});
document.getElementById('tab-overview')?.addEventListener('click', () => {
  if (thumbsStale && state.activeBytes.length) renderMaps();
});
window.addEventListener('resize', () => {
  if (isOverviewShown()) renderStrip();
});
