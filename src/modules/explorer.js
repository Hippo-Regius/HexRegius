// Sidebar: difference blocks table and map cards.

import { state } from './state.js';
import { escapeHtml, fmtHex } from './utils.js';
import { ensurePaneVisible } from './layout.js';
import { setCursorOffset } from './hex-view.js';
import { render2DMinimap, render2DView } from './view2d.js';
import { applyMapFormat, follow3DToDiff, render3DMap } from './view3d.js';
import { defTitle, getMapDef } from './map-defs.js';

/**
 * Rows drawn in the differences table. Two different software versions can
 * give tens of thousands of blocks: drawn all at once (and redrawn on every
 * click), they froze the window. The others are reached with ◀ Diff / Diff ▶.
 */
const MAX_BLOCK_ROWS = 2000;

export function renderBlocksTable() {
  const tbody = document.getElementById('blocks-tbody');
  document.getElementById('block-count').textContent = state.blocksTotal.toLocaleString('en-US');

  if (state.blocks.length === 0) {
    tbody.innerHTML = `<tr><td colspan="4" class="empty-cell">${
      state.isSingleMode
        ? 'Single-file mode active. Open the <strong>Maps</strong> panel to browse auto-detected maps.'
        : 'No differences detected between File 1 and File 2.'
    }</td></tr>`;
    return;
  }

  const shown = state.blocks.length > MAX_BLOCK_ROWS ? state.blocks.slice(0, MAX_BLOCK_ROWS) : state.blocks;
  const more = Math.max(state.blocks.length, state.blocksTotal) - shown.length;
  tbody.innerHTML =
    shown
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
      .join('') +
    (more
      ? `<tr><td colspan="4" class="empty-cell">${more.toLocaleString('en-US')} more difference block(s): browse them with ◀ Diff / Diff ▶ (2D view).</td></tr>`
      : '');
}

/** Highlights the selected row, without redrawing the table. */
function markSelectedBlock() {
  const tbody = document.getElementById('blocks-tbody');
  tbody?.querySelector('tr.selected')?.classList.remove('selected');
  tbody?.querySelector(`tr[data-idx="${state.selectedBlockIdx}"]`)?.classList.add('selected');
}

// One listener for all the rows (the table is redrawn on every analysis).
document.getElementById('blocks-tbody')?.addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-idx]');
  const blk = tr ? state.blocks[Number(tr.dataset.idx)] : null;
  if (!blk) return;
  state.selectedBlockIdx = Number(tr.dataset.idx);
  markSelectedBlock();
  setCursorOffset(blk.offset, true);
  state.view2d.startOffset = Math.max(0, blk.offset - 32);
  render2DView();
  render2DMinimap();
  follow3DToDiff(blk.offset, blk);
});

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

/** Tag of a name given by an imported file: tells it from the maps HexRegius detected and the user's names. */
function sourceTag(def) {
  if (def?.fromXdf) return ' <span class="src-tag xdf" title="Name and scaling from the XDF (read only)">XDF</span>';
  if (def?.fromA2l) return ' <span class="src-tag a2l" title="Name and scaling from the A2L">A2L</span>';
  return '';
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
            ${def ? `<span class="map-name">${escapeHtml(defTitle(def))}</span>${sourceTag(def)}` : `${escapeHtml(kindLabel)}${score ? ` · ${score}` : ''}`}
          </span>
          <span>${compare && m.changed_bytes ? `<span class="pink" title="Bytes changed between File 1 and File 2${m.axes_changed ? ` (${m.axes_changed} in the header / axes: breakpoints changed)` : ''}${m.max_diff_pct != null ? ` — max ${m.max_diff_pct}%` : m.changed_bytes > (m.axes_changed || 0) ? ' — no % (values changed from 0)' : ''}">Δ ${m.changed_bytes} B${m.axes_changed ? ' · axes' : ''}</span> · ` : ''}${m.length} B</span>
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

const METHOD_LABEL = {
  header: 'Found by its header (dimensions + axes): exact size and position',
  table: 'Found through the address table of the ECU: exact position and size, shape from the axis lengths',
  blind: 'Shape guessed from the data (no header found)',
  diff: 'Difference block with a map-like size',
};

/** Card tooltip: detection method, smoothness, byte order. */
function mapTooltip(m, score) {
  const lines = [METHOD_LABEL[m.method] || ''];
  if (score) lines.push(`Surface smoothness: ${score}`);
  if (m.big_endian) lines.push('Byte order: HiLo');
  if (m.signed) lines.push('Values: signed 16-bit');
  return escapeHtml(lines.filter(Boolean).join('\n'));
}

export function selectMap(idx, open3d = true) {
  const m = state.maps[idx];
  if (!m) return;
  state.selectedMapIdx = idx;
  renderMapCards();

  // The 2D, 3D and table adopt the map's format (8 / 16-bit, byte order): a
  // HiLo map read as LoHi, or as the 8-bit of an A2L map shown before, would
  // show (and get written) wrong values.
  applyMapFormat(m);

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
