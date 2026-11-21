// Chargement / analyse des fichiers, enregistrement, re-analyse, export du rapport.

import { invoke } from '@tauri-apps/api/core';
import { open, save } from '@tauri-apps/plugin-dialog';
import { state } from './state.js';
import { fmtBytes, normalizeBlock, normalizeMaps, setStatus } from './utils.js';
import { confirmDiscardEdits, pushBufferToRust } from './session.js';
import { ensurePaneVisible } from './layout.js';
import { renderEcuInfo, showEcuMismatchDialog } from './ecu.js';
import { renderBlocksTable, renderMapCards, selectMap } from './explorer.js';
import { loadBookmarksForFile } from './bookmarks.js';
import { initHexEditor, renderHexViewport, setCursorOffset } from './hex-view.js';
import { updateEditBadges } from './edits.js';
import { render2DMinimap, render2DView } from './view2d.js';
import { clear3DGroup } from './view3d.js';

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
