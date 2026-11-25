// Sidebar: difference blocks table and map cards.

import { state } from './state.js';
import { escapeHtml, fmtHex } from './utils.js';
import { ensurePaneVisible } from './layout.js';
import { setCursorOffset } from './hex-view.js';
import { render2DMinimap, render2DView } from './view2d.js';
import { follow3DToDiff, render3DMap } from './view3d.js';
import { defTitle, getMapDef } from './map-defs.js';

export function renderBlocksTable() {
  const tbody = document.getElementById('blocks-tbody');
  document.getElementById('block-count').textContent = String(state.blocks.length);

  if (state.blocks.length === 0) {
    tbody.innerHTML = `<tr><td colspan="4" class="empty-cell">${
      state.isSingleMode
        ? 'Single-file mode active. Open the <strong>Maps</strong> panel to browse auto-detected maps.'
        : 'No differences detected between File 1 and File 2.'
    }</td></tr>`;
    return;
  }

  tbody.innerHTML = state.blocks
    .map((b, idx) => {
      const f1Hex = (b.file1_preview || []).slice(0, 3).map((x) => x.toString(16).toUpperCase().padStart(2, '0')).join(' ');
      const f2Hex = (b.file2_preview || []).slice(0, 3).map((x) => x.toString(16).toUpperCase().padStart(2, '0')).join(' ');
      return `<tr data-idx="${idx}" class="${idx === state.selectedBlockIdx ? 'selected' : ''}">
        <td class="cyan">${fmtHex(b.offset)}</td>
        <td>${b.length} B</td>
        <td>${f1Hex}</td>
        <td class="amber">${f2Hex}</td>
      </tr>`;
    })
    .join('');

  tbody.querySelectorAll('tr[data-idx]').forEach((tr) => {
    tr.addEventListener('click', () => {
      const idx = Number(tr.dataset.idx);
      state.selectedBlockIdx = idx;
      renderBlocksTable();
      const blk = state.blocks[idx];
      if (blk) {
        setCursorOffset(blk.offset, true);
        state.view2d.startOffset = Math.max(0, blk.offset - 32);
        render2DView();
        render2DMinimap();
        follow3DToDiff(blk.offset, blk);
      }
    });
  });
}

// Map confidence (computed by the engine, see engine.rs):
// "detected" = header found or very smooth surface; "potential" = guessed shape
// or irregular surface. None are removed: the filter picks what is shown.
const MAP_KIND_KEY = 'hexregius.mapKindFilter';
let mapKindFilter = 'all';
try {
  mapKindFilter = localStorage.getItem(MAP_KIND_KEY) || 'all';
} catch {
  /* storage unavailable */
}

const mapKind = (m) => (m.confidence === 'potential' ? 'potential' : 'detected');

/** Number of detected / potential maps. */
export function countMapKinds() {
  const potential = state.maps.filter((m) => mapKind(m) === 'potential').length;
  return { detected: state.maps.length - potential, potential, all: state.maps.length };
}

function getFilteredMaps() {
  const q = (document.getElementById('map-search')?.value || '').trim().toLowerCase();
  const minSize = document.getElementById('map-size-filter')?.value || 'all';

  return state.maps
    .map((m, idx) => ({ ...m, _origIdx: idx }))
    .filter((m) => {
      if (mapKindFilter !== 'all' && mapKind(m) !== mapKindFilter) return false;
      if (minSize !== 'all' && m.length < Number(minSize)) return false;
      if (!q) return true;
      const offStr = fmtHex(m.offset).toLowerCase();
      const dimStr = `${m.rows}x${m.cols}`;
      const name = defTitle(getMapDef(m.offset)).toLowerCase();
      return offStr.includes(q) || dimStr.includes(q) || name.includes(q) || (m.label || '').toLowerCase().includes(q);
    });
}

export function renderMapCards() {
  const container = document.getElementById('map-cards');
  const filtered = getFilteredMaps();
  // When comparing, the panel only shows maps modified between File 1 and File 2.
  const compare = !state.isSingleMode && state.activeBytes.length > 0;
  const title = compare ? 'Modified maps' : 'Detected maps';
  const titleEl = document.getElementById('maps-title');
  if (titleEl) titleEl.textContent = title;
  document.querySelector('.side-tab-btn[data-side="side-maps"]')?.setAttribute('title', title);
  document.getElementById('filtered-map-count').textContent = String(filtered.length);
  const counts = countMapKinds();
  for (const k of ['all', 'detected', 'potential']) {
    const el = document.getElementById(`map-count-${k}`);
    if (el) el.textContent = String(counts[k]);
  }

  if (filtered.length === 0) {
    const msg =
      compare && state.maps.length === 0
        ? 'No modified map: the differences between File 1 and File 2 are outside the detected maps (switches, small tables, code). See the <strong>Diffs</strong> panel.'
        : 'No maps match current filter.';
    container.innerHTML = `<div class="empty-state compact"><span class="empty-sub">${msg}</span></div>`;
    return;
  }

  container.innerHTML = filtered
    .map((m) => {
      const isAct = m._origIdx === state.selectedMapIdx;
      const kind = mapKind(m);
      const score = Number.isFinite(m.map_score) && m.map_score > 0 ? `${Math.round(m.map_score)}%` : '';
      const def = getMapDef(m.offset);
      const kindLabel = m.label || (kind === 'potential' ? 'Potential map' : 'Detected map');
      return `<div class="map-card ${kind} ${isAct ? 'active' : ''}" data-map-idx="${m._origIdx}">
        <div class="map-card-top">
          <span class="cyan">${fmtHex(m.offset)}</span>
          <span class="amber">${m.rows}×${m.cols} (${m.data_width || '16U'})</span>
        </div>
        <div class="map-card-sub">
          <span class="map-kind ${kind}" title="${mapTooltip(m, score)}">
            ${def ? `<span class="map-name">${escapeHtml(defTitle(def))}</span>` : `${escapeHtml(kindLabel)}${score ? ` · ${score}` : ''}`}
          </span>
          <span>${compare && m.changed_bytes ? `<span class="pink" title="Bytes changed between File 1 and File 2${m.max_diff_pct ? ` — max ${m.max_diff_pct}%` : ''}">Δ ${m.changed_bytes} B</span> · ` : ''}${m.length} B</span>
        </div>
      </div>`;
    })
    .join('');

  container.querySelectorAll('.map-card').forEach((card) => {
    card.addEventListener('click', () => {
      selectMap(Number(card.dataset.mapIdx), true);
    });
  });
}

document.getElementById('map-search')?.addEventListener('input', renderMapCards);
document.getElementById('map-size-filter')?.addEventListener('change', renderMapCards);

// All / Detected / Potential filter (remembered)
function syncMapKindButtons() {
  document.querySelectorAll('#map-kind-group .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.kind === mapKindFilter));
}
document.querySelectorAll('#map-kind-group .seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    mapKindFilter = btn.dataset.kind;
    try {
      localStorage.setItem(MAP_KIND_KEY, mapKindFilter);
    } catch {
      /* storage unavailable */
    }
    syncMapKindButtons();
    renderMapCards();
  });
});
syncMapKindButtons();

/** Sets the 2D (LoHi / HiLo) and the 3D (16-bit format) to the given byte order. */
function applyMapEndianness(bigEndian) {
  const endian = bigEndian ? 'HiLo' : 'LoHi';
  state.view2d.endian = endian;
  document.querySelectorAll('#endian-2d-group .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.endian === endian));
  const bitMode = document.getElementById('bit-mode');
  if (bitMode && bitMode.value.startsWith('16-bit')) bitMode.value = `16-bit ${endian}`;
}

const METHOD_LABEL = {
  header: 'Found by its header (dimensions + axes): exact size and position',
  blind: 'Shape guessed from the data (no header found)',
  diff: 'Difference block with a map-like size',
};

/** Card tooltip: detection method, smoothness, byte order. */
function mapTooltip(m, score) {
  const lines = [METHOD_LABEL[m.method] || ''];
  if (score) lines.push(`Surface smoothness: ${score}`);
  if (m.big_endian) lines.push('Byte order: HiLo');
  return escapeHtml(lines.filter(Boolean).join('\n'));
}

export function selectMap(idx, open3d = true) {
  const m = state.maps[idx];
  if (!m) return;
  state.selectedMapIdx = idx;
  renderMapCards();

  // The 2D and 3D adopt the byte order detected for this map: a HiLo map
  // read as LoHi would look distorted.
  if (typeof m.big_endian === 'boolean') applyMapEndianness(m.big_endian);

  setCursorOffset(m.offset, true);
  state.view2d.startOffset = Math.max(0, m.offset - 16);
  const infoMap = document.getElementById('info-2d-map');
  if (infoMap) infoMap.textContent = `${fmtHex(m.offset)} (${m.rows}×${m.cols})`;

  render2DView();
  render2DMinimap();

  state.view3d = {
    offset: m.offset,
    length: m.length,
    cols: m.cols || 16,
    rows: m.rows || Math.max(1, Math.floor(m.length / 32)),
    label: `${fmtHex(m.offset)} • ${m.rows}×${m.cols}`,
  };
  document.getElementById('cols-input').value = String(state.view3d.cols);
  if (open3d) ensurePaneVisible('pane-3d');
  render3DMap();
}
