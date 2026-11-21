import { invoke } from '@tauri-apps/api/core';
import { open, save, ask, message } from '@tauri-apps/plugin-dialog';
import { getCurrentWindow } from '@tauri-apps/api/window';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import Split from 'split.js';
import { createIcons, icons } from 'lucide';

try {
  createIcons({ icons });
} catch (iconErr) {
  console.warn('Lucide icons init warning:', iconErr);
}

const BYTES_PER_ROW = 16;
const HEX_ROW_HEIGHT = 24;

const state = {
  file1Path: null,
  file2Path: null,
  file1Name: '',
  file2Name: '',
  isSingleMode: false,

  baseBytes: new Uint8Array(0),
  activeBytes: new Uint8Array(0),
  originalActiveBytes: new Uint8Array(0),
  // Nombre d'octets differents de originalActiveBytes (maintenu par writeByte).
  // Les octets modifies / differents ne sont plus stockes dans des Set : on
  // compare directement les buffers (aucune memoire en plus, meme si tout differe).
  editedCount: 0,
  // Debut de la selection hex (null = pas de selection). Fin = cursorOffset.
  selAnchor: null,
  undoStack: [],
  redoStack: [],

  blocks: [],
  maps: [],
  bookmarks: [],
  selectedBlockIdx: -1,
  selectedMapIdx: -1,

  cursorOffset: 0,
  cursorPane: 'hex',
  nibbleBuffer: '',
  findMatches: [],
  findMatchIdx: -1,

  view2d: {
    startOffset: 0,
    width: '16-bit',
    endian: 'LoHi',
    curve: 'both',
    autoScale: true,
    yMin: 0,
    yMax: 65535,
    zoomPct: 100,
    hoverOffset: null,
    lastPtsCount: 0,
  },

  view3d: {
    offset: 0,
    length: 256,
    cols: 16,
    rows: 16,
    label: '',
  },
};

// ============================================================================
// ADAPTATEURS : format renvoye par le moteur Rust -> format utilise par l'interface
// ============================================================================
function hexPreviewToBytes(str) {
  return String(str || '')
    .split(/\s+/)
    .filter((t) => /^[0-9A-Fa-f]{2}$/.test(t))
    .map((t) => parseInt(t, 16));
}

function normalizeBlock(b) {
  return {
    ...b,
    rows: b.rows ?? b.suggested_rows,
    cols: b.cols ?? b.suggested_cols,
    file1_preview: b.file1_preview ?? hexPreviewToBytes(b.file1_hex),
    file2_preview: b.file2_preview ?? hexPreviewToBytes(b.file2_hex),
  };
}

function normalizeMap(m) {
  return {
    ...m,
    rows: m.rows ?? m.suggested_rows,
    cols: m.cols ?? m.suggested_cols,
    data_width: m.data_width || '16U',
  };
}

function normalizeMaps(list) {
  return (list || []).map(normalizeMap);
}

function setStatus(text, stateType = 'idle') {
  const pill = document.getElementById('status-pill');
  const lbl = document.getElementById('status-text');
  if (pill) pill.dataset.state = stateType;
  if (lbl) lbl.textContent = text;
}

function fmtHex(val, pad = 6) {
  return '0x' + (val >>> 0).toString(16).toUpperCase().padStart(pad, '0');
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}

// ----------------------------------------------------------------------------
// Synchronisation avec le buffer Rust.
// L'interface (state.activeBytes) est la seule source de verite : edition,
// annuler/retablir, remplacer et remplir se font uniquement ici. Le buffer
// complet est envoye au Rust juste avant les operations qui le lisent
// (sauvegarde, re-analyse, export).
// ----------------------------------------------------------------------------
async function pushBufferToRust() {
  if (!state.activeBytes.length) return;
  await invoke('cmd_sync_target_buffer', state.activeBytes);
}

async function confirmDiscardEdits() {
  if (state.editedCount === 0) return true;
  try {
    return await ask(`${state.editedCount} edited byte(s) are not saved and will be lost. Continue?`, {
      title: 'Unsaved changes',
      kind: 'warning',
    });
  } catch {
    return true;
  }
}

// Fermeture de la fenetre : meme confirmation que lors d'un changement de fichier.
getCurrentWindow()
  .onCloseRequested(async (event) => {
    if (!(await confirmDiscardEdits())) event.preventDefault();
  })
  .catch((err) => console.error('Close handler registration failed:', err));

function isTextInput(el) {
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
}

// Convertit un texte en octets Latin-1. Renvoie null si un caractere ne tient
// pas sur un octet (ex. '€'), au lieu de chercher un octet tronque.
function latin1Bytes(text) {
  const out = [];
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code > 0xff) return null;
    out.push(code);
  }
  return out;
}

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

// ============================================================================
// FLUID SIDE-BY-SIDE SPLIT MANAGER (Split.js + rAF, Zero Stacking)
// ============================================================================
const PANE_ORDER = ['pane-sidebar', 'pane-hex', 'pane-2d', 'pane-3d'];
const DEFAULT_WEIGHTS = {
  'pane-sidebar': 20,
  'pane-hex': 44,
  'pane-2d': 36,
  'pane-3d': 30,
};

let splitInstance = null;
let maximizedPaneId = null;
let preMaximizeVisiblePanes = null;
let resizeRaf = null;

function notifyCanvasResize() {
  if (resizeRaf) cancelAnimationFrame(resizeRaf);
  resizeRaf = requestAnimationFrame(() => {
    window.dispatchEvent(new Event('resize'));
    renderHexViewport();
    render2DView();
    render2DMinimap();
  });
}

function rebuildFluidSplit(customSizes = null) {
  if (splitInstance) {
    splitInstance.destroy();
    splitInstance = null;
  }

  const visibleIds = PANE_ORDER.filter((id) => {
    const el = document.getElementById(id);
    return el && !el.classList.contains('hidden-pane');
  });

  document.querySelectorAll('.pane-toggle-btn').forEach((btn) => {
    const target = btn.dataset.pane;
    btn.classList.toggle('active', visibleIds.includes(target));
  });

  if (visibleIds.length === 0) {
    document.getElementById('pane-hex')?.classList.remove('hidden-pane');
    rebuildFluidSplit();
    return;
  }

  if (visibleIds.length === 1) {
    const singleEl = document.getElementById(visibleIds[0]);
    if (singleEl) singleEl.style.width = '100%';
    notifyCanvasResize();
    return;
  }

  const rawWeights = customSizes || visibleIds.map((id) => DEFAULT_WEIGHTS[id] || 25);
  const sum = rawWeights.reduce((a, b) => a + b, 0);
  const normalizedSizes = rawWeights.map((w) => (w / sum) * 100);

  try {
    splitInstance = Split(
      visibleIds.map((id) => `#${id}`),
      {
        sizes: normalizedSizes,
        minSize: visibleIds.map((id) => (id === 'pane-sidebar' ? 200 : 260)),
        gutterSize: 10,
        snapOffset: 0,
        dragInterval: 1,
        onDrag: () => notifyCanvasResize(),
        onDragEnd: () => notifyCanvasResize(),
      }
    );
  } catch (splitErr) {
    console.error('Split.js error:', splitErr);
    visibleIds.forEach((id, idx) => {
      const el = document.getElementById(id);
      if (el) el.style.width = `${normalizedSizes[idx]}%`;
    });
  }

  notifyCanvasResize();
}

function ensurePaneVisible(paneId) {
  const el = document.getElementById(paneId);
  if (!el) return;
  if (maximizedPaneId && maximizedPaneId !== paneId) {
    maximizedPaneId = null;
    preMaximizeVisiblePanes = null;
    document.querySelectorAll('.pane-expand-btn').forEach((b) => b.classList.remove('active'));
  }
  if (el.classList.contains('hidden-pane')) {
    el.classList.remove('hidden-pane');
    rebuildFluidSplit();
    if (paneId === 'pane-3d') {
      start3DLoop();
      if (state.has3d) setTimeout(render3DMap, 60);
    }
  }
}

document.querySelectorAll('.pane-toggle-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    maximizedPaneId = null;
    preMaximizeVisiblePanes = null;
    document.querySelectorAll('.pane-expand-btn').forEach((b) => b.classList.remove('active'));

    const paneId = btn.dataset.pane;
    const paneEl = document.getElementById(paneId);
    if (!paneEl) return;

    const currentlyVisible = PANE_ORDER.filter(
      (id) => !document.getElementById(id)?.classList.contains('hidden-pane')
    );

    if (!paneEl.classList.contains('hidden-pane') && currentlyVisible.length === 1) {
      return;
    }

    paneEl.classList.toggle('hidden-pane');
    rebuildFluidSplit();
    if (paneId === 'pane-3d') {
      if (!paneEl.classList.contains('hidden-pane')) {
        start3DLoop();
        if (state.has3d) setTimeout(render3DMap, 60);
      } else {
        stop3DLoop();
      }
    }
  });
});

document.querySelectorAll('.pane-expand-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const targetId = btn.dataset.expand;
    if (maximizedPaneId === targetId) {
      maximizedPaneId = null;
      btn.classList.remove('active');
      const restoreIds = preMaximizeVisiblePanes || ['pane-sidebar', 'pane-hex', 'pane-2d'];
      preMaximizeVisiblePanes = null;
      PANE_ORDER.forEach((id) => {
        document.getElementById(id)?.classList.toggle('hidden-pane', !restoreIds.includes(id));
      });
      rebuildFluidSplit();
      if (restoreIds.includes('pane-3d')) {
        start3DLoop();
        if (state.has3d) setTimeout(render3DMap, 60);
      } else {
        stop3DLoop();
      }
    } else {
      if (!maximizedPaneId) {
        preMaximizeVisiblePanes = PANE_ORDER.filter(
          (id) => !document.getElementById(id)?.classList.contains('hidden-pane')
        );
      }
      maximizedPaneId = targetId;
      document.querySelectorAll('.pane-expand-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      PANE_ORDER.forEach((id) => {
        document.getElementById(id)?.classList.toggle('hidden-pane', id !== targetId);
      });
      rebuildFluidSplit();
      if (targetId === 'pane-3d') {
        start3DLoop();
        if (state.has3d) setTimeout(render3DMap, 60);
      } else {
        stop3DLoop();
      }
    }
  });
});

document.getElementById('btn-reset-layout')?.addEventListener('click', () => {
  maximizedPaneId = null;
  preMaximizeVisiblePanes = null;
  document.querySelectorAll('.pane-expand-btn').forEach((b) => b.classList.remove('active'));
  ['pane-sidebar', 'pane-hex', 'pane-2d'].forEach((id) =>
    document.getElementById(id)?.classList.remove('hidden-pane')
  );
  document.getElementById('pane-3d')?.classList.add('hidden-pane');
  stop3DLoop();
  rebuildFluidSplit();
});

// ============================================================================
// RACCOURCIS CLAVIER GLOBAUX (Ctrl+F, Ctrl+G, Ctrl+S, Ctrl+Z, Ctrl+Y)
// ============================================================================
window.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
  const key = e.key.toLowerCase();

  if (key === 'z' || key === 'y') {
    // Dans un champ texte, on laisse l'annulation native du champ.
    if (isTextInput(e.target) || !state.activeBytes.length) return;
    e.preventDefault();
    if (key === 'y' || e.shiftKey) redoEdit();
    else undoEdit();
  } else if (key === 'f') {
    e.preventDefault();
    ensurePaneVisible('pane-hex');
    const drawer = document.getElementById('hex-tools-drawer');
    drawer?.classList.remove('hidden');
    const findInp = document.getElementById('hex-find-input');
    findInp?.focus();
    findInp?.select();
  } else if (key === 'g') {
    e.preventDefault();
    ensurePaneVisible('pane-hex');
    const gotoInp = document.getElementById('hex-goto-input');
    gotoInp?.focus();
    gotoInp?.select();
  } else if (key === 's') {
    e.preventDefault();
    const saveBtn = document.getElementById('btn-hex-save');
    if (saveBtn && !saveBtn.disabled) {
      saveBtn.click();
    }
  }
});

// ============================================================================
// SIDEBAR TABS
// ============================================================================
document.querySelectorAll('.side-tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.side-tab-btn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.side-pane').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    const pane = document.getElementById(btn.dataset.side);
    if (pane) pane.classList.add('active');
  });
});

// ============================================================================
// FILE LOADING & ANALYSIS (Synchronisé avec AppState Rust + buffer local)
// ============================================================================
function updateFileButtonsUI() {
  const b1 = document.getElementById('btn-file1');
  const l1 = document.getElementById('lbl-file1');
  const b2 = document.getElementById('btn-file2');
  const l2 = document.getElementById('lbl-file2');
  const clear2 = document.getElementById('btn-clear-file2');
  const analyzeBtn = document.getElementById('btn-analyze');
  const analyzeLbl = document.getElementById('lbl-analyze-btn');

  if (state.file1Path) {
    b1?.classList.add('loaded');
    if (l1) l1.textContent = state.file1Name;
    if (analyzeBtn) analyzeBtn.disabled = false;
  } else {
    b1?.classList.remove('loaded');
    if (l1) l1.textContent = 'Select File 1...';
    if (analyzeBtn) analyzeBtn.disabled = true;
  }

  if (state.file2Path) {
    b2?.classList.add('loaded');
    if (l2) l2.textContent = state.file2Name;
    clear2?.classList.remove('hidden');
    if (analyzeLbl) analyzeLbl.textContent = 'Compare Files';
  } else {
    b2?.classList.remove('loaded');
    if (l2) l2.textContent = 'Optional File 2...';
    clear2?.classList.add('hidden');
    if (analyzeLbl) analyzeLbl.textContent = state.file1Path ? 'Open File 1' : 'Open / Analyze';
  }
}

document.getElementById('btn-file1')?.addEventListener('click', async () => {
  try {
    const selected = await open({
      multiple: false,
      filters: [{ name: 'Binary / ECU Dumps', extensions: ['bin', 'ori', 'mod', 'hex', 'rom', 'ecu', '*'] }],
    });
    if (typeof selected === 'string') {
      if (state.analyzing || !(await confirmDiscardEdits())) return;
      const prev = { path: state.file1Path, name: state.file1Name };
      state.file1Path = selected;
      state.file1Name = selected.split(/[\\/]/).pop();
      updateFileButtonsUI();
      if (!(await runAnalysis()) && prev.path && state.activeBytes.length) {
        // Echec : l'ancien fichier est toujours celui qui est charge.
        state.file1Path = prev.path;
        state.file1Name = prev.name;
        updateFileButtonsUI();
      }
    }
  } catch (err) {
    console.error(err);
    setStatus(`Dialog error: ${err}`, 'error');
  }
});

document.getElementById('btn-file2')?.addEventListener('click', async () => {
  try {
    const selected = await open({
      multiple: false,
      filters: [{ name: 'Binary / ECU Dumps', extensions: ['bin', 'ori', 'mod', 'hex', 'rom', 'ecu', '*'] }],
    });
    if (typeof selected === 'string') {
      state.file2Path = selected;
      state.file2Name = selected.split(/[\\/]/).pop();
      updateFileButtonsUI();
      if (state.file1Path) {
        setStatus('File 2 selected — click Compare Files to run comparison', 'ready');
      }
    }
  } catch (err) {
    console.error(err);
    setStatus(`Dialog error: ${err}`, 'error');
  }
});

document.getElementById('btn-clear-file2')?.addEventListener('click', async () => {
  if (state.analyzing) return;
  if (state.file1Path && !(await confirmDiscardEdits())) return;
  const prev = { path: state.file2Path, name: state.file2Name };
  state.file2Path = null;
  state.file2Name = '';
  updateFileButtonsUI();
  if (state.file1Path && !(await runAnalysis()) && state.activeBytes.length) {
    state.file2Path = prev.path;
    state.file2Name = prev.name;
    updateFileButtonsUI();
  }
});

document.getElementById('btn-analyze')?.addEventListener('click', async () => {
  if (state.analyzing || !(await confirmDiscardEdits())) return;
  runAnalysis();
});

function setAnalyzing(busy) {
  state.analyzing = busy;
  ['btn-file1', 'btn-file2', 'btn-clear-file2', 'btn-analyze', 'btn-hex-sync'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.disabled = busy;
  });
  if (!busy) {
    ['btn-file1', 'btn-file2', 'btn-clear-file2'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.disabled = false;
    });
    updateFileButtonsUI();
    enableLoadedControls(state.activeBytes.length > 0);
  }
}

/** Charge et analyse les fichiers selectionnes. Renvoie true si tout s'est bien passe. */
async function runAnalysis() {
  if (!state.file1Path || state.analyzing) return false;
  setStatus('Analyzing binary file(s)...', 'busy');
  setAnalyzing(true);

  try {
    const summary = await invoke('cmd_load_binaries', {
      file1Path: state.file1Path,
      file2Path: state.file2Path || null,
    });

    const f1Raw = await invoke('cmd_get_loaded_buffer', { which: 'file1' });
    const f1Bytes = new Uint8Array(f1Raw);

    state.undoStack = [];
    state.redoStack = [];
    state.editedCount = 0;
    state.selAnchor = null;
    state.selectedBlockIdx = -1;
    state.selectedMapIdx = -1;
    state.findMatches = [];
    state.findMatchIdx = -1;
    state.userPicked3DZMode = false;
    state.view3dFitKey = null;
    state.has3d = false;
    const findSt = document.getElementById('hex-find-status');
    if (findSt) findSt.textContent = '';

    const modeBadge = document.getElementById('mode-badge');

    if (!state.file2Path) {
      state.isSingleMode = true;
      state.baseBytes = new Uint8Array(f1Bytes);
      state.activeBytes = new Uint8Array(f1Bytes);
      state.originalActiveBytes = new Uint8Array(f1Bytes);

      if (modeBadge) {
        modeBadge.textContent = 'Single File';
        modeBadge.className = 'mode-badge single';
      }

      state.blocks = [];
      state.maps = normalizeMaps(summary.map_candidates ?? summary.maps);

      document.getElementById('kpi-maps').textContent = String(state.maps.length);
      document.getElementById('kpi-bytes').textContent = '0 B';
      document.getElementById('kpi-sim').textContent = 'Single';
      document.getElementById('btn-export').disabled = true;

      setStatus(`Loaded ${state.file1Name} (${fmtBytes(f1Bytes.length)}) — ${state.maps.length} map candidates found`, 'ready');
    } else {
      state.isSingleMode = false;
      const f2Raw = await invoke('cmd_get_loaded_buffer', { which: 'file2' });
      const f2Bytes = new Uint8Array(f2Raw);

      state.baseBytes = f1Bytes;
      state.activeBytes = new Uint8Array(f2Bytes);
      state.originalActiveBytes = new Uint8Array(f2Bytes);

      if (modeBadge) {
        modeBadge.textContent = 'F1 vs F2';
        modeBadge.className = 'mode-badge compare';
      }

      state.blocks = (summary.blocks || []).map(normalizeBlock);
      state.maps = normalizeMaps(summary.map_candidates ?? summary.maps);

      document.getElementById('kpi-maps').textContent = String(state.maps.length);
      document.getElementById('kpi-bytes').textContent = fmtBytes(summary.total_diff_bytes ?? summary.diff_bytes ?? 0);
      document.getElementById('kpi-sim').textContent = `${(summary.similarity_pct ?? 100).toFixed(2)}%`;
      document.getElementById('btn-export').disabled = false;

      setStatus(
        `Compared ${state.file1Name} vs ${state.file2Name} — ${state.blocks.length} diff blocks, ${state.maps.length} maps`,
        'ready'
      );
    }

    enableLoadedControls(true);
    loadBookmarksForFile(state.file1Path, f1Bytes);
    const ecuCmp = renderEcuInfo(summary);
    renderBlocksTable();
    renderMapCards();
    initHexEditor();
    setCursorOffset(0, true);

    if (state.maps.length > 0) {
      selectMap(0, false);
    } else {
      const infoMap = document.getElementById('info-2d-map');
      if (infoMap) infoMap.textContent = 'No Map';
      clear3DGroup();
      document.getElementById('map3d-empty')?.classList.remove('hidden');
      document.getElementById('map3d-badge')?.classList.add('hidden');
      document.getElementById('map3d-legend')?.classList.add('hidden');
      render2DMinimap();
      render2DView();
    }

    if (ecuCmp?.mismatch) {
      // Ouvre l'onglet ECU (tableau F1 / F2) et previent par une fenetre.
      ensurePaneVisible('pane-sidebar');
      document.querySelector('.side-tab-btn[data-side="side-ecu"]')?.click();
      setStatus(`⚠ ECU mismatch between ${state.file1Name} and ${state.file2Name} — see the ECU tab`, 'error');
      showEcuMismatchDialog(ecuCmp);
    }
    return true;
  } catch (err) {
    console.error(err);
    setStatus(`Error: ${err}`, 'error');
    return false;
  } finally {
    setAnalyzing(false);
  }
}

function enableLoadedControls(enabled) {
  [
    'btn-hex-goto',
    'btn-hex-sync',
    'btn-sync-cursor-to-2d',
    'btn-sync-cursor-to-3d',
    'btn-inspect-cursor-3d',
    'btn-add-bookmark',
    'btn-hex-fill',
  ].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.disabled = !enabled;
  });
  updateEditBadges();
}

// ============================================================================
// ECU IDENTIFICATION (type, references HW / SW) — calculee par le Rust (ecu_id.rs)
// ============================================================================
const ECU_KIND_CLASS = { type: 'emerald', hw: 'cyan', sw: 'amber', info: '' };

function ecuSummaryCard(info, title, dotClass) {
  const row = (lbl, val, cls) =>
    `<dt>${lbl}</dt><dd class="${cls}">${val ? escapeHtml(val) : '<span class="ecu-chip-sep">not found</span>'}</dd>`;
  return `<div class="ecu-file-title"><span class="dot ${dotClass}"></span>${escapeHtml(title)}</div>
    <div class="map-card" style="cursor: default">
      <dl class="ecu-summary">
        ${row('ECU', info.ecu_type, 'emerald')}
        ${row('HW', info.hw, 'cyan')}
        ${row('SW', info.sw, 'amber')}
      </dl>
    </div>`;
}

function ecuFieldCards(info) {
  return (info.fields || [])
    .map(
      (f) => `<div class="map-card ecu-field" data-ecu-off="${f.offset}" title="Go to ${fmtHex(f.offset)} in the hex editor">
        <div class="map-card-top">
          <span class="${ECU_KIND_CLASS[f.kind] || ''}">${escapeHtml(f.value)}</span>
          <span class="cyan">${fmtHex(f.offset)}</span>
        </div>
        <div class="map-card-sub"><span>${escapeHtml(f.label)}</span></div>
      </div>`
    )
    .join('');
}

const ECU_COMPARE_FIELDS = [
  ['ecu_type', 'ECU'],
  ['hw', 'HW'],
  ['sw', 'SW'],
];

function normEcu(v) {
  return String(v || '').trim().replace(/\s+/g, ' ').toUpperCase();
}

/**
 * Compare l'identification des deux fichiers. Une ligne est "differente"
 * seulement si la valeur est trouvee des deux cotes et ne correspond pas
 * (une reference absente d'un cote n'est pas une preuve de difference).
 */
function compareEcu(f1, f2) {
  if (!f1 || !f2) return { rows: [], mismatch: false };
  const rows = ECU_COMPARE_FIELDS.map(([key, label]) => {
    const v1 = f1[key] || null;
    const v2 = f2[key] || null;
    const differs = !!v1 && !!v2 && normEcu(v1) !== normEcu(v2);
    return { label, v1, v2, differs };
  });
  return { rows, mismatch: rows.some((r) => r.differs) };
}

function ecuMismatchBanner(cmp) {
  const cell = (v, cls) => (v ? `<td class="${cls}">${escapeHtml(v)}</td>` : '<td class="ecu-missing">not found</td>');
  const rows = cmp.rows
    .map(
      (r) => `<tr class="${r.differs ? 'ecu-diff-row' : ''}">
        <th>${r.differs ? '⚠ ' : ''}${r.label}</th>${cell(r.v1, 'cyan')}${cell(r.v2, 'coral')}
      </tr>`
    )
    .join('');
  return `<div class="ecu-warning">
    <div class="ecu-warning-title">⚠ ECU mismatch between File 1 and File 2</div>
    <div class="ecu-warning-sub">The two dumps do not come from the same ECU / software version. Check before copying maps or flashing.</div>
    <table class="ecu-compare-table">
      <thead><tr><th></th><th class="cyan">File 1</th><th class="coral">File 2</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>`;
}

function showEcuMismatchDialog(cmp) {
  const lines = cmp.rows
    .filter((r) => r.differs)
    .map((r) => `${r.label}\n   File 1: ${r.v1}\n   File 2: ${r.v2}`)
    .join('\n\n');
  message(
    `The two files do not have the same ECU identification:\n\n${lines}\n\nCheck that the files match before copying maps or flashing.`,
    { title: 'ECU mismatch', kind: 'warning' }
  ).catch((err) => console.error('ECU mismatch dialog failed:', err));
}

function renderEcuInfo(summary) {
  const container = document.getElementById('ecu-info');
  const chip = document.getElementById('kpi-ecu-chip');
  const f1 = summary?.file1_ecu;
  const f2 = summary?.file2_ecu;
  if (!container) return;

  if (!f1) {
    container.innerHTML = `<div class="empty-state compact"><span class="empty-sub">Load a dump to read the ECU type and HW / SW references.</span></div>`;
    chip?.classList.add('hidden');
    return;
  }

  const cmp = compareEcu(f1, f2);
  let html = cmp.mismatch ? ecuMismatchBanner(cmp) : '';
  html += ecuSummaryCard(f1, state.isSingleMode ? state.file1Name : `File 1 — ${state.file1Name}`, 'dot-f1');
  html += ecuFieldCards(f1);
  if (f2) {
    html += ecuSummaryCard(f2, `File 2 — ${state.file2Name}`, 'dot-f2');
    html += ecuFieldCards(f2);
  }
  html += `<div class="ecu-note">Read from the ASCII strings of the dump (Bosch, VAG, PSA, Renault, Ford formats).
    Click a reference to check it in the hex editor.</div>`;
  container.innerHTML = html;

  container.querySelectorAll('.ecu-field[data-ecu-off]').forEach((card) => {
    card.addEventListener('click', () => {
      ensurePaneVisible('pane-hex');
      state.cursorPane = 'ascii';
      setCursorOffset(Number(card.dataset.ecuOff), true);
    });
  });

  // Resume dans la barre du haut : File 1 (reference), sinon File 2.
  const main = f1.ecu_type || f1.hw || f1.sw ? f1 : f2 || f1;
  const found = main.ecu_type || main.hw || main.sw;
  chip?.classList.toggle('hidden', !found);
  chip?.classList.toggle('ecu-chip-warn', cmp.mismatch);
  if (found) {
    document.getElementById('kpi-ecu-type').textContent = (cmp.mismatch ? '⚠ ' : '') + (main.ecu_type || 'ECU ?');
    document.getElementById('kpi-ecu-hw').textContent = main.hw || '—';
    document.getElementById('kpi-ecu-sw').textContent = main.sw || '—';
    if (chip) {
      chip.title = cmp.mismatch
        ? `ECU MISMATCH\n${cmp.rows
            .map((r) => `${r.differs ? '⚠ ' : ''}${r.label}: F1 ${r.v1 || '?'}  |  F2 ${r.v2 || '?'}`)
            .join('\n')}\n(see the ECU tab)`
        : `ECU: ${main.ecu_type || '?'}\nHW: ${main.hw || '?'}\nSW: ${main.sw || '?'}\n(see the ECU tab)`;
    }
  }
  return cmp;
}

document.getElementById('kpi-ecu-chip')?.addEventListener('click', () => {
  ensurePaneVisible('pane-sidebar');
  document.querySelector('.side-tab-btn[data-side="side-ecu"]')?.click();
});

// ============================================================================
// BLOCKS, MAPS & BOOKMARKS
// ============================================================================
function renderBlocksTable() {
  const tbody = document.getElementById('blocks-tbody');
  document.getElementById('block-count').textContent = String(state.blocks.length);

  if (state.blocks.length === 0) {
    tbody.innerHTML = `<tr><td colspan="4" class="empty-cell">${
      state.isSingleMode
        ? 'Single-file mode active. Switch to the <strong>Maps</strong> tab to browse auto-detected maps.'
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

function renderMapCards() {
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

function selectMap(idx, open3d = true) {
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

// --- Signets enregistres par fichier (stockage local de l'app) ---------------
// Chaque liste est enregistree sous deux cles : le chemin du Fichier 1 (garde
// les signets apres enregistrement des modifications au meme endroit) et une
// empreinte du contenu charge (garde les signets si le fichier est deplace /
// renomme). Au chargement, on prend la premiere cle trouvee.
const BOOKMARK_PREFIX = 'hexregius.bookmarks.';
const BOOKMARK_MAX_FILES = 300;

function fnv1a32(bytes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function bookmarkKeysFor(path, bytes) {
  return [`${BOOKMARK_PREFIX}path:${String(path || '').toLowerCase()}`, `${BOOKMARK_PREFIX}hash:${bytes.length}:${fnv1a32(bytes)}`];
}

function loadBookmarksForFile(path, bytes) {
  state.bookmarkKeys = bookmarkKeysFor(path, bytes);
  state.bookmarks = [];
  try {
    for (const key of state.bookmarkKeys) {
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const list = JSON.parse(raw)?.bookmarks;
      if (Array.isArray(list)) {
        state.bookmarks = list
          .filter((b) => Number.isInteger(b?.offset) && b.offset >= 0 && b.offset < bytes.length)
          .map((b) => ({ offset: b.offset, label: String(b.label ?? '').slice(0, 200) }));
        break;
      }
    }
  } catch (err) {
    console.warn('Bookmarks could not be loaded:', err);
  }
  renderBookmarks();
}

function saveBookmarks() {
  if (!state.bookmarkKeys) return;
  try {
    const value = JSON.stringify({ updated: Date.now(), bookmarks: state.bookmarks });
    for (const key of state.bookmarkKeys) {
      if (state.bookmarks.length) localStorage.setItem(key, value);
      else localStorage.removeItem(key);
    }
    pruneOldBookmarks();
  } catch (err) {
    setStatus(`Bookmarks could not be saved: ${err}`, 'error');
  }
}

/** Garde au plus BOOKMARK_MAX_FILES listes (les plus anciennes sont oubliees). */
function pruneOldBookmarks() {
  const entries = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith(BOOKMARK_PREFIX)) continue;
    let updated = 0;
    try {
      updated = JSON.parse(localStorage.getItem(key))?.updated || 0;
    } catch {
      /* entree illisible : supprimee en premier */
    }
    entries.push({ key, updated });
  }
  if (entries.length <= BOOKMARK_MAX_FILES * 2) return;
  entries.sort((a, b) => a.updated - b.updated);
  entries.slice(0, entries.length - BOOKMARK_MAX_FILES * 2).forEach((e) => localStorage.removeItem(e.key));
}

function renderBookmarks() {
  const list = document.getElementById('bookmark-list');
  document.getElementById('bookmark-count').textContent = String(state.bookmarks.length);
  if (state.bookmarks.length === 0) {
    list.innerHTML = `<div class="empty-state compact"><span class="empty-sub">Place the Hex cursor on an offset and click + Add.</span></div>`;
    return;
  }
  list.innerHTML = state.bookmarks
    .map(
      (bm, i) => `<div class="map-card" data-bm="${i}">
        <div class="map-card-top">
          <span class="cyan">${fmtHex(bm.offset)}</span>
          <button type="button" class="bm-del-btn" data-del="${i}" title="Remove">×</button>
        </div>
        <div class="map-card-sub"><span>${escapeHtml(bm.label)}</span></div>
      </div>`
    )
    .join('');

  list.querySelectorAll('.map-card').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('.bm-del-btn')) return;
      const bm = state.bookmarks[Number(card.dataset.bm)];
      if (bm) setCursorOffset(bm.offset, true);
    });
  });

  list.querySelectorAll('.bm-del-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.bookmarks.splice(Number(btn.dataset.del), 1);
      saveBookmarks();
      renderBookmarks();
    });
  });
}

document.getElementById('btn-add-bookmark')?.addEventListener('click', () => {
  if (!state.activeBytes.length) return;
  const inp = document.getElementById('bookmark-label-input');
  const label = (inp.value || '').trim() || `Offset ${fmtHex(state.cursorOffset)}`;
  state.bookmarks.push({ offset: state.cursorOffset, label });
  state.bookmarks.sort((a, b) => a.offset - b.offset);
  inp.value = '';
  saveBookmarks();
  renderBookmarks();
});

document.getElementById('bookmark-label-input')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') document.getElementById('btn-add-bookmark')?.click();
});

// ============================================================================
// VIRTUALIZED HEX & ASCII EDITOR (Side-by-Side File 1 [Bleu] vs File 2 [Rouge])
// ============================================================================
function initHexEditor() {
  const header = document.getElementById('hex-col-header');
  if (header) {
    if (state.isSingleMode) {
      header.className = 'hex-col-header single-mode';
      header.innerHTML =
        '<div class="hex-hdr-inner"><span class="hex-addr">Offset</span><span class="hex-hdr-single-hex">HEX</span><span class="hex-pane-divider">│</span><span class="hex-hdr-single-ascii">ASCII</span></div>';
    } else {
      header.className = 'hex-col-header side-by-side-mode';
      header.innerHTML =
        '<div class="hex-hdr-inner side-by-side">' +
        '<span class="hex-addr">Offset</span>' +
        '<span class="hex-hdr-pane hdr-f1">FILE 1 (ORI)</span>' +
        '<span class="hex-pane-divider">│</span>' +
        '<span class="hex-hdr-pane hdr-f2">FILE 2 (MOD)</span>' +
        '<span class="hex-pane-divider">│</span>' +
        '<span class="hex-hdr-ascii-pair"><span class="hdr-f1">ASCII F1</span><span class="hex-sep">/</span><span class="hdr-f2">ASCII F2</span></span>' +
        '</div>';
    }
  }
  const maxLen = state.isSingleMode
    ? state.activeBytes.length
    : Math.max(state.baseBytes.length, state.activeBytes.length);
  const totalRows = Math.ceil(maxLen / BYTES_PER_ROW);
  const spacer = document.getElementById('hex-spacer');
  if (spacer) spacer.style.height = `${totalRows * HEX_ROW_HEIGHT}px`;
  renderHexViewport();
  syncHexHeaderScroll();
  requestAnimationFrame(alignSideBySideHeader);
}

const hexScroller = document.getElementById('hex-scroller');
function alignSideBySideHeader() {
  const header = document.getElementById('hex-col-header');
  const viewport = document.getElementById('hex-viewport');
  if (!header || !viewport || !header.classList.contains('side-by-side-mode')) return;

  const firstRow = viewport.querySelector('.hex-row.side-by-side');
  if (!firstRow) return;

  const groups = firstRow.querySelectorAll('.hex-group');
  const dividers = firstRow.querySelectorAll('.hex-pane-divider');
  const asciiBlocks = firstRow.querySelectorAll('.ascii-block');
  if (groups.length < 4 || dividers.length < 2 || asciiBlocks.length < 2) return;

  const rowRect = firstRow.getBoundingClientRect();
  const f1Start = groups[0].getBoundingClientRect().left - rowRect.left;
  const f2Start = groups[2].getBoundingClientRect().left - rowRect.left;
  const asc1Start = asciiBlocks[0].getBoundingClientRect().left - rowRect.left;
  const asc2Start = asciiBlocks[1].getBoundingClientRect().left - rowRect.left;

  const addrEl = header.querySelector('.hex-addr');
  const hdrF1 = header.querySelector('.hdr-f1');
  const hdrF2 = header.querySelector('.hdr-f2');
  const hdrAscPair = header.querySelector('.hex-hdr-ascii-pair');
  const hdrAsc1 = hdrAscPair?.querySelector('.hdr-f1');
  const hdrAsc2 = hdrAscPair?.querySelector('.hdr-f2');

  if (addrEl) {
    addrEl.style.width = `${Math.max(56, Math.round(f1Start))}px`;
    addrEl.style.marginRight = '0px';
  }
  if (hdrF1 && f2Start > f1Start) {
    hdrF1.style.display = 'inline-block';
    hdrF1.style.width = `${Math.round(f2Start - f1Start)}px`;
  }
  if (hdrF2 && asc1Start > f2Start) {
    hdrF2.style.display = 'inline-block';
    hdrF2.style.width = `${Math.round(asc1Start - f2Start)}px`;
  }
  if (hdrAsc1 && asc2Start > asc1Start) {
    hdrAsc1.style.display = 'inline-block';
    hdrAsc1.style.width = `${Math.round(asc2Start - asc1Start)}px`;
  }
  if (hdrAsc2) {
    hdrAsc2.style.display = 'inline-block';
    hdrAsc2.style.minWidth = `${Math.round(asciiBlocks[1].getBoundingClientRect().width)}px`;
  }
}

function syncHexHeaderScroll() {
  const header = document.getElementById('hex-col-header');
  const inner = header?.querySelector('.hex-hdr-inner');
  if (inner && hexScroller) {
    inner.style.transform = `translateX(${-hexScroller.scrollLeft}px)`;
  }
  alignSideBySideHeader();
}

hexScroller?.addEventListener('scroll', () => {
  syncHexHeaderScroll();
  requestAnimationFrame(renderHexViewport);
});

function formatAsciiChar(b) {
  const ch = b >= 32 && b <= 126 ? String.fromCharCode(b) : '.';
  return ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '&' ? '&amp;' : ch;
}

function renderHexViewport() {
  const viewport = document.getElementById('hex-viewport');
  if (!viewport || !hexScroller) return;

  const len2 = state.activeBytes.length;
  const len1 = state.baseBytes.length;
  const maxLen = state.isSingleMode ? len2 : Math.max(len1, len2);
  if (maxLen === 0) return;

  const totalRows = Math.ceil(maxLen / BYTES_PER_ROW);
  const scrollTop = hexScroller.scrollTop;
  const viewH = hexScroller.clientHeight || 400;

  const startRow = Math.max(0, Math.floor(scrollTop / HEX_ROW_HEIGHT) - 3);
  const endRow = Math.min(totalRows, Math.ceil((scrollTop + viewH) / HEX_ROW_HEIGHT) + 4);

  viewport.style.transform = `translateY(${startRow * HEX_ROW_HEIGHT}px)`;

  const sel = selRange();
  const inSel = (off) => sel !== null && off >= sel[0] && off <= sel[1];

  let html = '';
  for (let r = startRow; r < endRow; r++) {
    const rowOff = r * BYTES_PER_ROW;
    const isCursorRow = Math.floor(state.cursorOffset / BYTES_PER_ROW) === r;

    if (state.isSingleMode) {
      let g1 = '';
      let g2 = '';
      let ascii = '';

      for (let c = 0; c < BYTES_PER_ROW; c++) {
        const off = rowOff + c;
        if (off >= len2) {
          const padSpan = '<span class="hb pad">  </span>';
          if (c < 8) g1 += padSpan;
          else g2 += padSpan;
          ascii += '<span class="ascii-cell"> </span>';
          continue;
        }

        const b = state.activeBytes[off];
        const hexStr = b.toString(16).toUpperCase().padStart(2, '0');
        const isCursor = off === state.cursorOffset;
        const isEdited = isEditedAt(off);

        let cls = 'hb';
        if (isEdited) cls += ' edited';
        if (inSel(off)) cls += ' sel';
        if (isCursor && state.cursorPane === 'hex') {
          cls += ' cursor';
          if (state.nibbleBuffer) cls += ' editing';
        }

        const span = `<span class="${cls}" data-off="${off}">${hexStr}</span>`;
        if (c < 8) g1 += span;
        else g2 += span;

        let aCls = 'ascii-cell';
        if (isEdited) aCls += ' edited';
        if (inSel(off)) aCls += ' sel';
        if (isCursor && state.cursorPane === 'ascii') aCls += ' cursor';
        ascii += `<span class="${aCls}" data-off="${off}">${formatAsciiChar(b)}</span>`;
      }

      html += `<div class="hex-row ${isCursorRow ? 'cursor-row' : ''}">
        <span class="hex-addr">${(rowOff >>> 0).toString(16).toUpperCase().padStart(8, '0')}</span>
        <span class="hex-group">${g1}</span>
        <span class="hex-sep"> </span>
        <span class="hex-group">${g2}</span>
        <span class="hex-sep">│</span>
        <span>${ascii}</span>
      </div>`;
    } else {
      // Mode Cote-a-Cote : File 1 (Bleu sur diff) | File 2 (Rouge sur diff, editable) | ASCII F1 / F2
      let f1g1 = '';
      let f1g2 = '';
      let f2g1 = '';
      let f2g2 = '';
      let ascii1 = '';
      let ascii2 = '';

      for (let c = 0; c < BYTES_PER_ROW; c++) {
        const off = rowOff + c;
        const has1 = off < len1;
        const has2 = off < len2;
        const b1 = has1 ? state.baseBytes[off] : null;
        const b2 = has2 ? state.activeBytes[off] : null;

        const isCursor = off === state.cursorOffset;
        const isEdited = isEditedAt(off);
        const isDiff = (has1 && has2 && b1 !== b2) || (has1 !== has2);

        // --- File 1 (Gauche - Bleu) ---
        if (!has1) {
          const pad1 = '<span class="hb pad">--</span>';
          if (c < 8) f1g1 += pad1;
          else f1g2 += pad1;
          ascii1 += '<span class="ascii-cell"> </span>';
        } else {
          const hex1 = b1.toString(16).toUpperCase().padStart(2, '0');
          let cls1 = 'hb f1-byte';
          if (isDiff) cls1 += ' diff-f1';
          if (inSel(off) && state.copySource === 'f1') cls1 += ' sel';
          if (isCursor) cls1 += ' cursor-mirror';
          const span1 = `<span class="${cls1}" data-off="${off}" data-src="f1" title="File 1: ${hex1}">${hex1}</span>`;
          if (c < 8) f1g1 += span1;
          else f1g2 += span1;

          let aCls1 = 'ascii-cell';
          if (isDiff) aCls1 += ' diff-f1';
          if (inSel(off) && state.copySource === 'f1') aCls1 += ' sel';
          if (isCursor) {
            aCls1 += state.cursorPane === 'ascii' ? ' cursor' : ' cursor-mirror';
          }
          ascii1 += `<span class="${aCls1}" data-off="${off}" data-src="f1">${formatAsciiChar(b1)}</span>`;
        }

        // --- File 2 (Droite - Rouge) ---
        if (!has2) {
          const pad2 = '<span class="hb pad">--</span>';
          if (c < 8) f2g1 += pad2;
          else f2g2 += pad2;
          ascii2 += '<span class="ascii-cell"> </span>';
        } else {
          const hex2 = b2.toString(16).toUpperCase().padStart(2, '0');
          let cls2 = 'hb f2-byte';
          if (isEdited) cls2 += ' edited';
          else if (isDiff) cls2 += ' diff-f2';
          if (inSel(off) && state.copySource !== 'f1') cls2 += ' sel';
          if (isCursor && state.cursorPane === 'hex') {
            cls2 += ' cursor';
            if (state.nibbleBuffer) cls2 += ' editing';
          }
          const span2 = `<span class="${cls2}" data-off="${off}" title="File 2: ${hex2}">${hex2}</span>`;
          if (c < 8) f2g1 += span2;
          else f2g2 += span2;

          let aCls2 = 'ascii-cell';
          if (isEdited) aCls2 += ' edited';
          else if (isDiff) aCls2 += ' diff-f2';
          if (inSel(off) && state.copySource !== 'f1') aCls2 += ' sel';
          if (isCursor) {
            aCls2 += state.cursorPane === 'ascii' ? ' cursor' : ' cursor-mirror';
          }
          ascii2 += `<span class="${aCls2}" data-off="${off}">${formatAsciiChar(b2)}</span>`;
        }
      }

      html += `<div class="hex-row side-by-side ${isCursorRow ? 'cursor-row' : ''}">
        <span class="hex-addr">${(rowOff >>> 0).toString(16).toUpperCase().padStart(8, '0')}</span>
        <span class="hex-group">${f1g1}</span>
        <span class="hex-sep"> </span>
        <span class="hex-group">${f1g2}</span>
        <span class="hex-pane-divider">│</span>
        <span class="hex-group">${f2g1}</span>
        <span class="hex-sep"> </span>
        <span class="hex-group">${f2g2}</span>
        <span class="hex-pane-divider">│</span>
        <span class="ascii-block">${ascii1}</span>
        <span class="hex-sep">/</span>
        <span class="ascii-block">${ascii2}</span>
      </div>`;
    }
  }

  viewport.innerHTML = html;
}

// --- Selection a la souris : clic = curseur, Maj+clic ou glisser = selection ---
let hexDragAnchor = null;

function hexCellFromEvent(e) {
  const cell = e.target.closest('.hb[data-off], .ascii-cell[data-off]');
  if (!cell) return null;
  return {
    off: Number(cell.dataset.off),
    pane: cell.classList.contains('hb') ? 'hex' : 'ascii',
    src: cell.dataset.src === 'f1' ? 'f1' : 'f2',
  };
}

document.getElementById('hex-viewport')?.addEventListener('mousedown', (e) => {
  const cell = hexCellFromEvent(e);
  if (!cell || e.button !== 0) return;
  e.preventDefault();
  state.cursorPane = cell.pane;
  if (e.shiftKey) {
    setCursorOffset(cell.off, false, true);
  } else {
    state.copySource = cell.src;
    setCursorOffset(cell.off, false);
    hexDragAnchor = state.cursorOffset;
  }
  hexScroller?.focus();
});

document.getElementById('hex-viewport')?.addEventListener('mousemove', (e) => {
  if (hexDragAnchor === null || !(e.buttons & 1)) return;
  const cell = hexCellFromEvent(e);
  if (!cell || cell.off === state.cursorOffset) return;
  state.selAnchor = hexDragAnchor;
  setCursorOffset(cell.off, false, true);
});

window.addEventListener('mouseup', () => {
  hexDragAnchor = null;
});

/** Plage selectionnee [debut, fin] (inclusive), ou null. */
function selRange() {
  if (state.selAnchor === null || state.selAnchor === state.cursorOffset) return null;
  return [Math.min(state.selAnchor, state.cursorOffset), Math.max(state.selAnchor, state.cursorOffset)];
}

function updateSelectionInfo() {
  const info = document.getElementById('hex-selection-info');
  const sel = selRange();
  if (info) {
    info.textContent = sel
      ? `│ Sel: ${fmtHex(sel[0], 8)} – ${fmtHex(sel[1], 8)} (${sel[1] - sel[0] + 1} bytes)`
      : '';
  }
  // Pre-remplit l'outil "Fill" avec la plage selectionnee.
  if (sel) {
    const from = document.getElementById('hex-fill-from');
    const to = document.getElementById('hex-fill-to');
    if (from) from.value = fmtHex(sel[0], 6);
    if (to) to.value = fmtHex(sel[1], 6);
  }
}

/**
 * Deplace le curseur. Avec `extendSelection`, la selection s'etend depuis
 * l'ancienne position (Maj+fleches, Maj+clic, glisser) ; sinon elle est annulee.
 */
function setCursorOffset(offset, scrollIntoView = false, extendSelection = false) {
  if (!state.activeBytes.length) return;
  const clamped = Math.max(0, Math.min(state.activeBytes.length - 1, offset));
  if (extendSelection) {
    if (state.selAnchor === null) state.selAnchor = state.cursorOffset;
  } else {
    state.selAnchor = null;
  }
  state.cursorOffset = clamped;
  state.nibbleBuffer = '';
  updateSelectionInfo();

  const hexInd = document.getElementById('hex-offset-indicator');
  const posInd = document.getElementById('hex-cursor-pos');
  const paneInd = document.getElementById('hex-cursor-pane');
  if (hexInd) hexInd.textContent = fmtHex(clamped, 8);
  if (posInd) posInd.textContent = `Cursor: ${fmtHex(clamped, 8)} (${clamped})`;
  if (paneInd) paneInd.textContent = `Pane: ${state.cursorPane.toUpperCase()}`;

  updateDataInspector(clamped);

  if (scrollIntoView && hexScroller) {
    const row = Math.floor(clamped / BYTES_PER_ROW);
    const targetTop = row * HEX_ROW_HEIGHT;
    const viewH = hexScroller.clientHeight || 400;
    if (targetTop < hexScroller.scrollTop || targetTop > hexScroller.scrollTop + viewH - HEX_ROW_HEIGHT * 2) {
      hexScroller.scrollTop = Math.max(0, targetTop - Math.floor(viewH / 2));
    }
  }

  renderHexViewport();
}

function updateDataInspector(off) {
  const buf = state.activeBytes;
  const rem = buf.length - off;
  if (rem <= 0) return;

  const dv = new DataView(buf.buffer, buf.byteOffset + off, Math.min(4, rem));
  const u8 = dv.getUint8(0);
  const i8 = dv.getInt8(0);

  document.getElementById('insp-u8').textContent = String(u8);
  document.getElementById('insp-i8').textContent = String(i8);
  document.getElementById('insp-u16le').textContent = rem >= 2 ? String(dv.getUint16(0, true)) : '—';
  document.getElementById('insp-u16be').textContent = rem >= 2 ? String(dv.getUint16(0, false)) : '—';
  document.getElementById('insp-u32le').textContent = rem >= 4 ? String(dv.getUint32(0, true)) : '—';
  document.getElementById('insp-u32be').textContent = rem >= 4 ? String(dv.getUint32(0, false)) : '—';
  document.getElementById('insp-bin').textContent = u8.toString(2).padStart(8, '0');
  document.getElementById('insp-ascii').textContent = u8 >= 32 && u8 <= 126 ? `'${String.fromCharCode(u8)}'` : '.';
}

/** Octet modifie par rapport a la version chargee / enregistree ? */
function isEditedAt(off) {
  return off < state.activeBytes.length && state.activeBytes[off] !== state.originalActiveBytes[off];
}

/** Octet different entre File 1 et File 2 (mode comparaison) ? */
function isDiffAt(off) {
  const len1 = state.baseBytes.length;
  const len2 = state.activeBytes.length;
  if (state.isSingleMode || off < 0 || off >= Math.max(len1, len2)) return false;
  return off >= len1 || off >= len2 || state.activeBytes[off] !== state.baseBytes[off];
}

/**
 * Point d'entree unique pour modifier un octet (edition, annuler, retablir,
 * remplacer, remplir, coller). Tient state.editedCount a jour.
 * Renvoie true si l'octet a change.
 */
function writeByte(off, val) {
  const old = state.activeBytes[off];
  if (old === val) return false;
  const orig = state.originalActiveBytes[off];
  state.editedCount += (val !== orig ? 1 : 0) - (old !== orig ? 1 : 0);
  state.activeBytes[off] = val;
  return true;
}

/** Ecrit une suite d'octets en un seul pas d'annulation. Renvoie le lot. */
function writeBytesBatch(startOff, values) {
  const batch = [];
  for (let j = 0; j < values.length; j++) {
    const off = startOff + j;
    if (off >= state.activeBytes.length) break;
    const oldVal = state.activeBytes[off];
    if (writeByte(off, values[j])) batch.push({ off, oldVal, newVal: values[j] });
  }
  if (batch.length) {
    state.undoStack.push(batch);
    state.redoStack = [];
    updateEditBadges();
  }
  return batch;
}

function applyByteEdit(off, newVal, recordUndo = true) {
  const oldVal = state.activeBytes[off];
  if (!writeByte(off, newVal)) return;
  if (recordUndo) {
    state.undoStack.push([{ off, oldVal, newVal }]);
    state.redoStack = [];
  }
  updateEditBadges();
}

function updateEditBadges() {
  schedule3DRefresh();
  const count = state.editedCount;
  const dirty = document.getElementById('hex-dirty-badge');
  const edited = document.getElementById('hex-edited-badge');
  const saveBtn = document.getElementById('btn-hex-save');
  const undoBtn = document.getElementById('btn-hex-undo');
  const redoBtn = document.getElementById('btn-hex-redo');

  if (dirty) dirty.classList.toggle('hidden', count === 0);
  if (edited) {
    edited.classList.toggle('hidden', count === 0);
    edited.textContent = `${count} edited`;
  }
  if (saveBtn) saveBtn.disabled = count === 0;
  if (undoBtn) undoBtn.disabled = state.undoStack.length === 0;
  if (redoBtn) redoBtn.disabled = state.redoStack.length === 0;
}

hexScroller?.addEventListener('keydown', (e) => {
  if (!state.activeBytes.length) return;
  // Ctrl+Z / Ctrl+Y sont geres par le raccourci global (window).
  const ctrl = e.ctrlKey || e.metaKey;

  if (ctrl && !e.altKey) {
    const key = e.key.toLowerCase();
    if (key === 'a') {
      e.preventDefault();
      state.selAnchor = 0;
      setCursorOffset(state.activeBytes.length - 1, false, true);
    } else if (key === 'c' || key === 'v') {
      // Pas de preventDefault : le navigateur declenche alors l'evenement
      // copy / paste (gere plus bas, sans permission). Secours si rien n'arrive.
      armClipboardFallback(key === 'c' ? 'copy' : 'paste');
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      setCursorOffset(e.key === 'Home' ? 0 : state.activeBytes.length - 1, true, e.shiftKey);
    }
    return;
  }

  // Deplacements : avec Maj, la selection s'etend.
  const rowStart = state.cursorOffset - (state.cursorOffset % BYTES_PER_ROW);
  const moves = {
    ArrowRight: state.cursorOffset + 1,
    ArrowLeft: state.cursorOffset - 1,
    ArrowDown: state.cursorOffset + BYTES_PER_ROW,
    ArrowUp: state.cursorOffset - BYTES_PER_ROW,
    PageDown: state.cursorOffset + BYTES_PER_ROW * 16,
    PageUp: state.cursorOffset - BYTES_PER_ROW * 16,
    Home: rowStart,
    End: rowStart + BYTES_PER_ROW - 1,
  };

  if (e.key in moves) {
    e.preventDefault();
    setCursorOffset(moves[e.key], true, e.shiftKey);
  } else if (e.key === 'Escape') {
    if (state.selAnchor !== null || state.nibbleBuffer) {
      e.preventDefault();
      setCursorOffset(state.cursorOffset, false);
    }
  } else if (e.key === 'Tab' && !e.shiftKey) {
    // Tab : bascule entre la colonne HEX et la colonne ASCII.
    e.preventDefault();
    state.cursorPane = state.cursorPane === 'hex' ? 'ascii' : 'hex';
    setCursorOffset(state.cursorOffset, false);
  } else if (state.cursorPane === 'hex' && /^[0-9a-fA-F]$/.test(e.key) && !e.ctrlKey && !e.metaKey) {
    e.preventDefault();
    state.nibbleBuffer += e.key.toUpperCase();
    if (state.nibbleBuffer.length === 2) {
      const val = parseInt(state.nibbleBuffer, 16);
      applyByteEdit(state.cursorOffset, val, true);
      state.nibbleBuffer = '';
      setCursorOffset(state.cursorOffset + 1, true);
      render2DView();
    } else {
      renderHexViewport();
    }
  } else if (state.cursorPane === 'ascii' && e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
    e.preventDefault();
    const code = e.key.charCodeAt(0);
    // Un caractere hors Latin-1 (ex. '€') ne tient pas sur un octet : on l'ignore
    // au lieu d'ecrire un octet tronque.
    if (code > 0xff) return;
    applyByteEdit(state.cursorOffset, code, true);
    setCursorOffset(state.cursorOffset + 1, true);
    render2DView();
  }
});

// ============================================================================
// COPIER / COLLER (Ctrl+C / Ctrl+V dans l'editeur hex)
// - colonne HEX   : copie "AA BB CC", colle des octets hex ("AABB", "AA BB", "0xAA,0xBB")
// - colonne ASCII : copie le texte (non imprimables -> '.'), colle du texte Latin-1
// Le collage ecrase les octets a partir du debut de la selection (ou du curseur) :
// la taille du fichier ne change jamais. Un seul pas d'annulation.
// ============================================================================
const MAX_COPY_BYTES = 4 * 1024 * 1024;

function bytesForCopy() {
  const sel = selRange() || [state.cursorOffset, state.cursorOffset];
  const src = !state.isSingleMode && state.copySource === 'f1' ? state.baseBytes : state.activeBytes;
  const end = Math.min(sel[1], src.length - 1, sel[0] + MAX_COPY_BYTES - 1);
  return { bytes: src.subarray(sel[0], end + 1), start: sel[0], truncated: end < sel[1] };
}

function clipboardTextForCopy() {
  const { bytes, start, truncated } = bytesForCopy();
  if (!bytes.length) return null;
  const parts = new Array(bytes.length);
  if (state.cursorPane === 'ascii') {
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      parts[i] = b >= 32 && b <= 126 ? String.fromCharCode(b) : '.';
    }
  } else {
    for (let i = 0; i < bytes.length; i++) parts[i] = bytes[i].toString(16).toUpperCase().padStart(2, '0');
  }
  const text = parts.join(state.cursorPane === 'ascii' ? '' : ' ');
  const from = !state.isSingleMode && state.copySource === 'f1' ? 'File 1' : state.isSingleMode ? '' : 'File 2';
  setStatus(
    `Copied ${bytes.length} byte(s) ${from ? `from ${from} ` : ''}at ${fmtHex(start)} as ${state.cursorPane.toUpperCase()}` +
      (truncated ? ` (limited to ${fmtBytes(MAX_COPY_BYTES)})` : ''),
    'ready'
  );
  return text;
}

function parseClipboardBytes(text) {
  if (state.cursorPane === 'ascii') {
    const bytes = latin1Bytes(text);
    return bytes ? { bytes } : { error: 'Paste: text contains characters that are not single-byte (Latin-1)' };
  }
  const cleaned = text.replace(/0x/gi, '').replace(/[\s,;:\-]/g, '');
  if (!cleaned.length) return { error: 'Paste: clipboard is empty' };
  if (/[^0-9a-fA-F]/.test(cleaned)) return { error: 'Paste: clipboard is not hex (switch to the ASCII column to paste text)' };
  if (cleaned.length % 2 !== 0) return { error: 'Paste: odd number of hex digits' };
  const bytes = new Uint8Array(cleaned.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(cleaned.substr(i * 2, 2), 16);
  return { bytes };
}

function pasteText(text) {
  if (!state.activeBytes.length) return;
  const { bytes, error } = parseClipboardBytes(text || '');
  if (error) {
    setStatus(error, 'error');
    return;
  }
  const sel = selRange();
  const start = sel ? sel[0] : state.cursorOffset;
  const room = state.activeBytes.length - start;
  const written = Math.min(bytes.length, room);
  const batch = writeBytesBatch(start, bytes.subarray ? bytes.subarray(0, written) : bytes.slice(0, written));

  setCursorOffset(Math.min(start + written - 1, state.activeBytes.length - 1), true);
  state.selAnchor = written > 1 ? start : null;
  updateSelectionInfo();
  renderHexViewport();
  render2DView();
  setStatus(
    `Pasted ${written} byte(s) at ${fmtHex(start)} (${batch.length} changed)` +
      (written < bytes.length ? ` — ${bytes.length - written} byte(s) beyond end of file ignored` : ''),
    written < bytes.length ? 'error' : 'ready'
  );
}

let pendingClipboardOp = null;

function armClipboardFallback(op) {
  pendingClipboardOp = op;
  setTimeout(async () => {
    if (pendingClipboardOp !== op) return; // l'evenement natif a ete traite
    pendingClipboardOp = null;
    try {
      if (op === 'copy') {
        const text = clipboardTextForCopy();
        if (text !== null) await navigator.clipboard.writeText(text);
      } else {
        pasteText(await navigator.clipboard.readText());
      }
    } catch (err) {
      setStatus(`Clipboard error: ${err}`, 'error');
    }
  }, 60);
}

document.addEventListener('copy', (e) => {
  if (document.activeElement !== hexScroller || !state.activeBytes.length) return;
  pendingClipboardOp = null;
  const text = clipboardTextForCopy();
  if (text === null) return;
  e.preventDefault();
  e.clipboardData.setData('text/plain', text);
});

document.addEventListener('paste', (e) => {
  if (document.activeElement !== hexScroller || !state.activeBytes.length) return;
  pendingClipboardOp = null;
  e.preventDefault();
  pasteText(e.clipboardData?.getData('text/plain') || '');
});

function undoEdit() {
  const batch = state.undoStack.pop();
  if (!batch) return;
  for (let i = batch.length - 1; i >= 0; i--) {
    writeByte(batch[i].off, batch[i].oldVal);
  }
  state.redoStack.push(batch);
  updateEditBadges();
  setCursorOffset(batch[0].off, true);
  render2DView();
}

function redoEdit() {
  const batch = state.redoStack.pop();
  if (!batch) return;
  for (const { off, newVal } of batch) {
    writeByte(off, newVal);
  }
  state.undoStack.push(batch);
  updateEditBadges();
  setCursorOffset(batch[batch.length - 1].off, true);
  render2DView();
}

document.getElementById('btn-hex-undo')?.addEventListener('click', undoEdit);
document.getElementById('btn-hex-redo')?.addEventListener('click', redoEdit);

function jumpToInputOffset() {
  const raw = (document.getElementById('hex-goto-input')?.value || '').trim();
  if (!raw || !state.activeBytes.length) return;
  const radix = document.getElementById('hex-goto-radix')?.value || 'hex';
  const cleaned = raw.replace(/^0x/i, '');
  const val = radix === 'hex' ? parseInt(cleaned, 16) : parseInt(raw, 10);
  if (!Number.isNaN(val)) {
    setCursorOffset(val, true);
    hexScroller?.focus();
  }
}

document.getElementById('btn-hex-goto')?.addEventListener('click', jumpToInputOffset);
document.getElementById('hex-goto-input')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') jumpToInputOffset();
});

document.getElementById('btn-hex-tools-toggle')?.addEventListener('click', () => {
  document.getElementById('hex-tools-drawer')?.classList.toggle('hidden');
});

function parseSearchPattern() {
  const mode = document.getElementById('hex-find-mode')?.value || 'hex';
  const raw = document.getElementById('hex-find-input')?.value || '';
  if (!raw.trim()) return null;

  if (mode === 'ascii') {
    return latin1Bytes(raw);
  }
  const clean = raw.replace(/[^0-9a-fA-F]/g, '');
  if (clean.length < 2 || clean.length % 2 !== 0) return null;
  const out = [];
  for (let i = 0; i < clean.length; i += 2) {
    out.push(parseInt(clean.slice(i, i + 2), 16));
  }
  return out;
}

function parseReplacePattern(findPat) {
  const mode = document.getElementById('hex-find-mode')?.value || 'hex';
  const raw = document.getElementById('hex-replace-input')?.value || '';
  if (!raw.length) return null;

  if (mode === 'ascii') {
    const arr = latin1Bytes(raw);
    if (!arr) return null;
    return findPat && arr.length !== findPat.length ? null : arr;
  }
  const clean = raw.replace(/[^0-9a-fA-F]/g, '');
  if (clean.length === 0 || clean.length % 2 !== 0) return null;
  const out = [];
  for (let i = 0; i < clean.length; i += 2) {
    out.push(parseInt(clean.slice(i, i + 2), 16));
  }
  if (findPat && out.length !== findPat.length) return null;
  return out;
}

function runFind() {
  const pat = parseSearchPattern();
  const status = document.getElementById('hex-find-status');
  const prevBtn = document.getElementById('btn-hex-find-prev');
  const nextBtn = document.getElementById('btn-hex-find-next');
  const repBtn = document.getElementById('btn-hex-replace');
  const repAllBtn = document.getElementById('btn-hex-replace-all');

  state.findMatches = [];
  state.findMatchIdx = -1;

  if (!pat || !state.activeBytes.length) {
    const raw = document.getElementById('hex-find-input')?.value || '';
    const mode = document.getElementById('hex-find-mode')?.value || 'hex';
    const nonLatin1 = mode === 'ascii' && raw.trim() && latin1Bytes(raw) === null;
    if (status) status.textContent = nonLatin1 ? 'Characters must be single-byte (Latin-1)' : '';
    [prevBtn, nextBtn, repBtn, repAllBtn].forEach((b) => b && (b.disabled = true));
    return;
  }

  const buf = state.activeBytes;
  const max = buf.length - pat.length;
  for (let i = 0; i <= max; i++) {
    let ok = true;
    for (let j = 0; j < pat.length; j++) {
      if (buf[i + j] !== pat[j]) {
        ok = false;
        break;
      }
    }
    if (ok) state.findMatches.push(i);
  }

  const has = state.findMatches.length > 0;
  [prevBtn, nextBtn, repBtn, repAllBtn].forEach((b) => b && (b.disabled = !has));
  if (has) {
    state.findMatchIdx = 0;
    setCursorOffset(state.findMatches[0], true);
    if (status) status.textContent = `1 / ${state.findMatches.length}`;
  } else if (status) {
    status.textContent = '0 matches';
  }
}

// La recherche parcourt tout le fichier : on attend une courte pause dans la
// frappe au lieu de relancer un scan complet a chaque caractere.
let findDebounceTimer = null;
document.getElementById('hex-find-input')?.addEventListener('input', () => {
  clearTimeout(findDebounceTimer);
  findDebounceTimer = setTimeout(runFind, 180);
});
document.getElementById('hex-find-input')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    clearTimeout(findDebounceTimer);
    runFind();
  }
});
document.getElementById('hex-find-mode')?.addEventListener('change', runFind);

document.getElementById('btn-hex-find-next')?.addEventListener('click', () => {
  if (!state.findMatches.length) return;
  state.findMatchIdx = (state.findMatchIdx + 1) % state.findMatches.length;
  setCursorOffset(state.findMatches[state.findMatchIdx], true);
  document.getElementById('hex-find-status').textContent = `${state.findMatchIdx + 1} / ${state.findMatches.length}`;
});

document.getElementById('btn-hex-find-prev')?.addEventListener('click', () => {
  if (!state.findMatches.length) return;
  state.findMatchIdx = (state.findMatchIdx - 1 + state.findMatches.length) % state.findMatches.length;
  setCursorOffset(state.findMatches[state.findMatchIdx], true);
  document.getElementById('hex-find-status').textContent = `${state.findMatchIdx + 1} / ${state.findMatches.length}`;
});

document.getElementById('btn-hex-replace')?.addEventListener('click', () => {
  if (!state.activeBytes.length || !state.findMatches.length) return;
  const findPat = parseSearchPattern();
  const repPat = parseReplacePattern(findPat);
  const status = document.getElementById('hex-find-status');
  if (!findPat || !repPat) {
    if (status) status.textContent = 'Same byte length required';
    return;
  }

  const idx = state.findMatchIdx >= 0 ? state.findMatchIdx : 0;
  const startOff = state.findMatches[idx];

  // Les resultats peuvent etre perimes (octet modifie, annuler/retablir depuis la
  // recherche) : on verifie que le motif est toujours present avant de remplacer.
  const stillMatches =
    startOff + findPat.length <= state.activeBytes.length &&
    findPat.every((b, j) => state.activeBytes[startOff + j] === b);
  if (!stillMatches) {
    runFind();
    if (status) status.textContent = state.findMatches.length ? 'Results refreshed — click Replace again' : '0 matches';
    return;
  }

  writeBytesBatch(startOff, repPat);

  runFind();
  if (state.findMatches.length > 0) {
    const nextIdx = idx % state.findMatches.length;
    state.findMatchIdx = nextIdx;
    setCursorOffset(state.findMatches[nextIdx], true);
    if (status) status.textContent = `${nextIdx + 1} / ${state.findMatches.length}`;
  }
  render2DView();
});

document.getElementById('btn-hex-replace-all')?.addEventListener('click', () => {
  if (!state.activeBytes.length || !state.findMatches.length) return;
  const findPat = parseSearchPattern();
  const repPat = parseReplacePattern(findPat);
  const status = document.getElementById('hex-find-status');
  if (!findPat || !repPat) {
    if (status) status.textContent = 'Same byte length required';
    return;
  }

  const batch = [];
  let replacedCount = 0;
  const patLen = findPat.length;
  let i = 0;
  while (i <= state.activeBytes.length - patLen) {
    let match = true;
    for (let j = 0; j < patLen; j++) {
      if (state.activeBytes[i + j] !== findPat[j]) {
        match = false;
        break;
      }
    }
    if (match) {
      for (let j = 0; j < patLen; j++) {
        const off = i + j;
        const oldVal = state.activeBytes[off];
        const newVal = repPat[j];
        if (writeByte(off, newVal)) batch.push({ off, oldVal, newVal });
      }
      replacedCount++;
      i += patLen;
    } else {
      i++;
    }
  }

  if (batch.length) {
    state.undoStack.push(batch);
    state.redoStack = [];
    updateEditBadges();
  }
  runFind();
  render2DView();
  if (status) status.textContent = `${replacedCount} replaced`;
  setStatus(`Replaced ${replacedCount} occurrence(s)`, 'ready');
});

document.getElementById('btn-hex-fill')?.addEventListener('click', () => {
  if (!state.activeBytes.length) return;
  const fromVal = parseInt((document.getElementById('hex-fill-from')?.value || '').replace(/^0x/i, ''), 16);
  const toVal = parseInt((document.getElementById('hex-fill-to')?.value || '').replace(/^0x/i, ''), 16);
  const byteVal = parseInt((document.getElementById('hex-fill-byte')?.value || '00').trim(), 16);

  if (Number.isNaN(fromVal) || Number.isNaN(toVal) || Number.isNaN(byteVal)) {
    setStatus('Fill: invalid offset or byte value (hex expected)', 'error');
    return;
  }
  // Une valeur > 0xFF etait tronquee dans l'affichage mais refusee par le Rust :
  // l'ecran et le fichier enregistre ne correspondaient plus.
  if (byteVal < 0 || byteVal > 0xff) {
    setStatus('Fill: byte value must be between 00 and FF', 'error');
    return;
  }
  const start = Math.max(0, Math.min(fromVal, toVal));
  const end = Math.min(state.activeBytes.length - 1, Math.max(fromVal, toVal));
  if (start > end) {
    setStatus(`Fill: range is beyond the end of the file (${fmtHex(state.activeBytes.length)})`, 'error');
    return;
  }

  const batch = writeBytesBatch(start, new Uint8Array(end - start + 1).fill(byteVal));
  if (batch.length) {
    renderHexViewport();
    render2DView();
    setStatus(`Filled ${batch.length} bytes with 0x${byteVal.toString(16).toUpperCase().padStart(2, '0')}`, 'ready');
  }
});

document.getElementById('btn-hex-save')?.addEventListener('click', async () => {
  if (!state.activeBytes.length) return;
  const outPath = await save({
    defaultPath: state.file2Name ? `edited_${state.file2Name}` : `edited_${state.file1Name || 'output.bin'}`,
    filters: [{ name: 'Binary File', extensions: ['bin', 'mod', 'ori', '*'] }],
  });
  if (!outPath) return;

  try {
    await pushBufferToRust();
    await invoke('cmd_save_edited_file', {
      savePath: outPath,
    });
    state.originalActiveBytes = new Uint8Array(state.activeBytes);
    state.editedCount = 0;
    updateEditBadges();
    renderHexViewport();
    setStatus(`Saved edited binary to ${outPath.split(/[\\/]/).pop()}`, 'ready');
  } catch (err) {
    setStatus(`Save error: ${err}`, 'error');
  }
});

document.getElementById('btn-hex-sync')?.addEventListener('click', async () => {
  if (!state.activeBytes.length) return;
  try {
    setStatus('Re-analyzing edited buffer...', 'busy');
    await pushBufferToRust();
    const summary = await invoke('cmd_reanalyze_buffer');
    if (state.isSingleMode) {
      state.maps = normalizeMaps(summary.map_candidates ?? summary.maps);
    } else {
      state.blocks = (summary.blocks || []).map(normalizeBlock);
      state.maps = normalizeMaps(summary.map_candidates ?? summary.maps);
      document.getElementById('kpi-bytes').textContent = fmtBytes(summary.total_diff_bytes ?? 0);
      document.getElementById('kpi-sim').textContent = `${(summary.similarity_pct ?? 100).toFixed(2)}%`;
      renderBlocksTable();
    }
    document.getElementById('kpi-maps').textContent = String(state.maps.length);
    renderEcuInfo(summary);
    renderMapCards();
    renderHexViewport();
    render2DMinimap();
    render2DView();
    setStatus(`Re-synced buffer: ${state.maps.length} map candidates`, 'ready');
  } catch (err) {
    setStatus(`Sync error: ${err}`, 'error');
  }
});

// ============================================================================
// 2D WAVEFORM & MINIMAP
// ============================================================================
function readSampleValue(buf, offset, width, endian) {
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

function render2DMinimap() {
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

function render2DView() {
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
    ctx.strokeStyle = state.isSingleMode ? '#38bdf8' : '#f43f5e';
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

document.getElementById('map2d-canvas')?.addEventListener('click', (e) => {
  if (!state.activeBytes.length) return;
  const canvas = e.currentTarget;
  const rect = canvas.getBoundingClientRect();
  const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  const step = get2DStepBytes();
  const ptsCount = state.view2d.lastPtsCount || get2DVisibleSampleCount(canvas.width);
  const idx = Math.round(ratio * Math.max(0, ptsCount - 1));
  const off = state.view2d.startOffset + idx * step;
  setCursorOffset(off, true);
  render2DView();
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

// ============================================================================
// 3D MAP SURFACE — axes gradués, infobulle, overlay F1/F2, écarts, valeurs
// ============================================================================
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

function start3DLoop() {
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

function stop3DLoop() {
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

function clear3DGroup() {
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

  let down = null;
  canvas.addEventListener('pointerdown', (ev) => {
    down = { x: ev.clientX, y: ev.clientY };
  });
  canvas.addEventListener('pointerup', (ev) => {
    if (!down) return;
    const moved = Math.hypot(ev.clientX - down.x, ev.clientY - down.y);
    down = null;
    if (moved > 4 || !cell3d) return;
    const pick = pickCell3D(ev.clientX, ev.clientY);
    if (!pick) return;
    const off = cell3d.baseOff + pick.i * cell3d.step;
    setCursorOffset(off, true);
    setStatus(`3D cell R${pick.r} C${pick.c} → hex cursor ${fmtHex(off)}`, 'ready');
  });

  if (isPane3DVisible()) {
    start3DLoop();
  }
}

function render3DMap() {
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
    return;
  }

  const totalSamples = Math.min(Math.floor(state.view3d.length / step), availSamples);
  const cols = Math.max(2, Math.min(requestedCols, Math.floor(totalSamples / 2)));
  const rows = Math.max(2, Math.min(256, Math.floor(totalSamples / cols)));
  const n = rows * cols;

  const showWire = isChecked3D('opt-wire', true);
  const showMarks = isChecked3D('opt-diffpts', true);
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
  group3d.add(mesh3d);

  if (showWire) {
    group3d.add(buildGridLines(z, rows, cols, cell, W, D, minZ, maxZ, H, 0.015, 0x0b1220, 0.5));
  }

  if (zGhost) {
    const ghostGeom = buildSurfaceGeometry(zGhost, rows, cols, cell, W, D, minZ, maxZ, H);
    group3d.add(
      new THREE.Mesh(
        ghostGeom,
        new THREE.MeshBasicMaterial({
          color: 0x38bdf8,
          transparent: true,
          opacity: 0.16,
          side: THREE.DoubleSide,
          depthWrite: false,
        })
      )
    );
    group3d.add(buildGridLines(zGhost, rows, cols, cell, W, D, minZ, maxZ, H, 0.02, 0x38bdf8, 0.8));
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
}

function schedule3DRefresh() {
  if (!state.has3d) return;
  const pane = document.getElementById('pane-3d');
  if (!pane || pane.classList.contains('hidden-pane')) return;
  clearTimeout(state.refresh3dTimer);
  state.refresh3dTimer = setTimeout(render3DMap, 120);
}

function inspectCursorIn3D() {
  if (!state.activeBytes.length) return;
  ensurePaneVisible('pane-3d');

  const fmt = document.getElementById('bit-mode')?.value || '16-bit LoHi';
  const step = fmt.startsWith('16-bit') ? 2 : 1;
  const targetCols = Math.max(2, Math.min(128, Number(document.getElementById('cols-input')?.value) || 16));
  const availSamples = Math.max(0, Math.floor((state.activeBytes.length - state.cursorOffset) / step));
  const desiredSamples = Math.min(256, availSamples);
  const effCols = Math.max(2, Math.min(targetCols, Math.floor((desiredSamples || 4) / 2)));
  const effRows = Math.max(2, Math.min(16, Math.floor((desiredSamples || 4) / effCols)));

  state.view3d = {
    offset: state.cursorOffset,
    length: Math.max(4, desiredSamples) * step,
    cols: effCols,
    rows: effRows,
    label: `Cursor ${fmtHex(state.cursorOffset)} • ${effRows}×${effCols}`,
  };
  document.getElementById('cols-input').value = String(effCols);
  render3DMap();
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

// ============================================================================
// EXPORT REPORT
// ============================================================================
document.getElementById('btn-export')?.addEventListener('click', async () => {
  if (state.isSingleMode || !state.activeBytes.length) return;
  const outPath = await save({
    defaultPath: 'HexRegius_Comparison_Report.txt',
    filters: [{ name: 'Text Report', extensions: ['txt'] }],
  });
  if (!outPath) return;

  try {
    // Le rapport compare File 1 au buffer de l'editeur (modifications comprises).
    await pushBufferToRust();
    await invoke('export_comparison_report', { outputPath: outPath });
    setStatus(`Report exported to ${outPath.split(/[\\/]/).pop()}`, 'ready');
  } catch (err) {
    setStatus(`Export failed: ${err}`, 'error');
  }
});

rebuildFluidSplit();