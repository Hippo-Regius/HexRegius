// Barre laterale : tableau des blocs de differences et cartes des cartographies.

import { state } from './state.js';
import { escapeHtml, fmtHex } from './utils.js';
import { ensurePaneVisible } from './layout.js';
import { setCursorOffset } from './hex-view.js';
import { render2DMinimap, render2DView } from './view2d.js';
import { follow3DToDiff, render3DMap } from './view3d.js';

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

function getFilteredMaps() {
  const q = (document.getElementById('map-search')?.value || '').trim().toLowerCase();
  const minSize = document.getElementById('map-size-filter')?.value || 'all';

  return state.maps
    .map((m, idx) => ({ ...m, _origIdx: idx }))
    .filter((m) => {
      if (minSize !== 'all' && m.length < Number(minSize)) return false;
      if (!q) return true;
      const offStr = fmtHex(m.offset).toLowerCase();
      const dimStr = `${m.rows}x${m.cols}`;
      return offStr.includes(q) || dimStr.includes(q) || (m.label || '').toLowerCase().includes(q);
    });
}

export function renderMapCards() {
  const container = document.getElementById('map-cards');
  const filtered = getFilteredMaps();
  document.getElementById('filtered-map-count').textContent = String(filtered.length);

  if (filtered.length === 0) {
    container.innerHTML = `<div class="empty-state compact"><span class="empty-sub">No maps match current filter.</span></div>`;
    return;
  }

  container.innerHTML = filtered
    .map((m) => {
      const isAct = m._origIdx === state.selectedMapIdx;
      return `<div class="map-card ${isAct ? 'active' : ''}" data-map-idx="${m._origIdx}">
        <div class="map-card-top">
          <span class="cyan">${fmtHex(m.offset)}</span>
          <span class="amber">${m.rows}×${m.cols} (${m.data_width || '16U'})</span>
        </div>
        <div class="map-card-sub">
          <span>${escapeHtml(m.label || 'Map Candidate')}</span>
          <span>${m.length} B</span>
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

export function selectMap(idx, open3d = true) {
  const m = state.maps[idx];
  if (!m) return;
  state.selectedMapIdx = idx;
  renderMapCards();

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
