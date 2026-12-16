// File loading / analysis, saving, re-analysis, report export.

import { invoke } from '@tauri-apps/api/core';
import { ask, message, open, save } from '@tauri-apps/plugin-dialog';
import { state } from './state.js';
import { binaryName, fmtBytes, normalizeBlock, normalizeMaps, setStatus } from './utils.js';
import { confirmDiscardEdits, pushBufferToRust } from './session.js';
import { openSidePanel, setOverview, showView } from './layout.js';
import { renderOverview } from './overview.js';
import { renderEcuInfo, showEcuMismatchDialog } from './ecu.js';
import { countMapKinds, renderBlocksTable, renderMapCards, selectMap } from './explorer.js';
import { finishLoadProgress, nextPaint, setLoadStage, startLoadProgress } from './load-progress.js';

/**
 * Difference blocks of an analysis (null: single file). Rust sends the first
 * MAX_DIFF_BLOCKS only; blocksTotal is the exact count and diffBins the
 * exact density map (minimap) of all the differences.
 */
function setBlocks(summary) {
  state.blocks = (summary?.blocks || []).map(normalizeBlock);
  state.blocksTotal = summary?.total_blocks ?? state.blocks.length;
  state.diffBins = summary?.minimap_bins || [];
}

/** Map summary for the status bar: "3 maps detected, 5 potential". */
function mapSummary() {
  const k = countMapKinds();
  if (!state.isSingleMode) return `${k.all} modified map(s)`;
  return `${k.detected} map(s) detected, ${k.potential} potential`;
}
import { fileSavedInPlace, isFileDataStale, openFileData } from './file-data.js';
import { loadBookmarksForFile } from './bookmarks.js';
import { loadMapDefsForFile } from './map-defs.js';
import { loadA2lForFile } from './a2l.js';
import { loadXdfForFile } from './xdf.js';
import { resetExtensionsForFile } from './extensions.js';
import { hexScroller, initHexEditor, renderHexViewport, setCursorOffset } from './hex-view.js';
import { countEdits, updateEditBadges } from './edits.js';
import { render2DMinimap, render2DView } from './view2d.js';
import { clear3DGroup, follow3DToDiff, render3DMap } from './view3d.js';
import { maybeStartTour } from './tour.js';
import { addRecentFile, showWorkspace } from './home.js';

const fileName = (p) => String(p).split(/[\\/]/).pop();

/**
 * Opens one file (analysis) or two files (comparison). Used by the home
 * screen, recent files and drag & drop. Asks for confirmation if there are
 * unsaved edits; on failure, the previous files stay displayed.
 * Returns true if loading succeeded.
 * options.confirmed: the caller already asked about unsaved edits.
 * options.fromProject: the project brings its own bookmarks and definitions.
 */
export async function openFiles(path1, path2 = null, options = {}) {
  if (!path1 || state.analyzing) return false;
  if (!options.confirmed && !(await confirmDiscardEdits())) return false;
  const prev = { p1: state.file1Path, n1: state.file1Name, p2: state.file2Path, n2: state.file2Name };
  state.file1Path = path1;
  state.file1Name = fileName(path1);
  state.file2Path = path2 || null;
  state.file2Name = path2 ? fileName(path2) : '';
  updateFileButtonsUI();
  const ok = await runAnalysis(options);
  if (!ok && state.activeBytes.length) {
    state.file1Path = prev.p1;
    state.file1Name = prev.n1;
    state.file2Path = prev.p2;
    state.file2Name = prev.n2;
    updateFileButtonsUI();
  }
  return ok;
}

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
    // Full name on hover (the label has a fixed width, the name may be cut).
    if (b1) b1.title = `File 1 — ${state.file1Path}\nClick to open another file`;
    if (analyzeBtn) analyzeBtn.disabled = false;
  } else {
    b1?.classList.remove('loaded');
    if (l1) l1.textContent = 'Select File 1...';
    if (b1) b1.title = 'File 1 — open a dump (single-file analysis or reference ORI)';
    if (analyzeBtn) analyzeBtn.disabled = true;
  }

  const swapBtn = document.getElementById('btn-swap-files');
  if (swapBtn) swapBtn.disabled = !(state.file1Path && state.file2Path) || state.analyzing;

  if (state.file2Path) {
    b2?.classList.add('loaded');
    if (l2) l2.textContent = state.file2Name;
    if (b2) b2.title = `File 2 — ${state.file2Path}\nClick to choose another file`;
    clear2?.classList.remove('hidden');
    if (analyzeLbl) analyzeLbl.textContent = 'Compare Files';
  } else {
    b2?.classList.remove('loaded');
    if (l2) l2.textContent = 'Optional File 2...';
    if (b2) b2.title = 'File 2 — optional, to compare against File 1';
    clear2?.classList.add('hidden');
    if (analyzeLbl) analyzeLbl.textContent = state.file1Path ? 'Open File 1' : 'Open / Analyze';
  }
}

document.getElementById('btn-file1')?.addEventListener('click', async () => {
  try {
    const selected = await open({
      multiple: false,
      filters: [{ name: 'Binary / ECU Dumps', extensions: ['bin', 'ori', 'mod', 'hex', 's19', 'mot', 'srec', 'rom', 'ecu', '*'] }],
    });
    if (typeof selected === 'string') {
      if (state.analyzing || !(await confirmDiscardEdits())) return;
      const prev = { path: state.file1Path, name: state.file1Name };
      state.file1Path = selected;
      state.file1Name = selected.split(/[\\/]/).pop();
      updateFileButtonsUI();
      if (!(await runAnalysis()) && prev.path && state.activeBytes.length) {
        // Failure: the old file is still the one loaded.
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
      filters: [{ name: 'Binary / ECU Dumps', extensions: ['bin', 'ori', 'mod', 'hex', 's19', 'mot', 'srec', 'rom', 'ecu', '*'] }],
    });
    if (typeof selected === 'string') {
      if (state.analyzing) return;
      // Files already open: compare at once (as for File 1), so File 2 shown
      // in the top bar is always the loaded one (projects, save, ECU panel).
      // openFiles asks about unsaved edits and keeps the old files on failure.
      if (state.activeBytes.length) {
        await openFiles(state.file1Path, selected);
        return;
      }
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

// Swap File 1 <-> File 2. If files are already loaded, the comparison is
// run again the other way round (openFiles asks for confirmation if there are
// unsaved edits); otherwise the selection is simply swapped.
document.getElementById('btn-swap-files')?.addEventListener('click', async () => {
  if (state.analyzing || !state.file1Path || !state.file2Path) return;
  if (state.activeBytes.length) {
    if (await openFiles(state.file2Path, state.file1Path, { keepView: captureView() })) {
      setStatus(`Swapped: File 1 = ${state.file1Name}, File 2 = ${state.file2Name}`, 'ready');
    }
    return;
  }
  [state.file1Path, state.file2Path] = [state.file2Path, state.file1Path];
  [state.file1Name, state.file2Name] = [state.file2Name, state.file1Name];
  updateFileButtonsUI();
});

document.getElementById('btn-analyze')?.addEventListener('click', async () => {
  if (state.analyzing || !(await confirmDiscardEdits())) return;
  runAnalysis();
});

function setAnalyzing(busy) {
  state.analyzing = busy;
  ['btn-file1', 'btn-file2', 'btn-clear-file2', 'btn-swap-files', 'btn-analyze', 'btn-hex-sync'].forEach((id) => {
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

/**
 * The path of File 1 held another content the last time (another dump saved
 * under the same name, or the file changed by another tool): asks whether what
 * was kept for it applies to this one. It is not lost if the answer is no.
 */
async function askReuseFileData() {
  try {
    return await ask(
      `${state.file1Name} does not have the content it had last time.\n\n` +
        'Use its bookmarks, map definitions, A2L and XDF again? Choose "Start without" if this is the dump of another ECU.',
      { title: 'File changed', kind: 'warning', okLabel: 'Use them', cancelLabel: 'Start without' }
    );
  } catch {
    return false;
  }
}

/**
 * Loads and analyzes the selected files. Returns true if everything went well.
 * options.keepView: view to restore after loading (see captureView), used by
 * the F1 <-> F2 swap to stay on the same map / position.
 */
async function runAnalysis(options = {}) {
  if (!state.file1Path || state.analyzing) return false;
  setStatus('Analyzing binary file(s)...', 'busy');
  setAnalyzing(true);
  startLoadProgress(state.file1Name, state.file2Path ? state.file2Name : '');
  // Set once the new files replace the old ones in the UI: a later error
  // only concerns the display (see the catch).
  let committed = false;

  try {
    const summary = await invoke('cmd_load_binaries', {
      file1Path: state.file1Path,
      file2Path: state.file2Path || null,
    });

    setLoadStage('transfer');
    const f1Raw = await invoke('cmd_get_loaded_buffer', { which: 'file1' });
    const f1Bytes = new Uint8Array(f1Raw);
    const f2Bytes = state.file2Path
      ? new Uint8Array(await invoke('cmd_get_loaded_buffer', { which: 'file2' }))
      : null;

    const reuseData = !options.fromProject && isFileDataStale(state.file1Path, f1Bytes) && (await askReuseFileData());

    // Drawing the views is synchronous: let the bar paint first.
    setLoadStage('render');
    await nextPaint();

    // Leave the home screen before drawing (the views need a size).
    showWorkspace();

    committed = true;
    state.loadId++;
    state.undoStack = [];
    state.redoStack = [];
    state.editedCount = 0;
    state.savedPath = null;
    state.selAnchor = null;
    state.selectedBlockIdx = -1;
    state.selectedMapIdx = -1;
    state.findCount = 0;
    state.findAt = -1;
    state.findMatchIdx = -1;
    state.userPicked3DZMode = false;
    state.view3dFitKey = null;
    state.has3d = false;
    const findSt = document.getElementById('hex-find-status');
    if (findSt) findSt.textContent = '';
    // New files start in the default format; the first map shown then sets
    // its own (applyMapFormat). After a swap, restoreView keeps the one in use.
    const bitMode = document.getElementById('bit-mode');
    if (bitMode && !options.keepView) bitMode.value = '16-bit LoHi';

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

      setBlocks(null);
      state.maps = normalizeMaps(summary.map_candidates ?? summary.maps);

      updateKpiTiles(summary);
      document.getElementById('btn-export').disabled = true;
      document.getElementById('btn-apply-diff').disabled = true;

      setStatus(`Loaded ${state.file1Name} (${fmtBytes(f1Bytes.length)}) — ${mapSummary()}`, 'ready');
    } else {
      state.isSingleMode = false;
      state.baseBytes = f1Bytes;
      state.activeBytes = new Uint8Array(f2Bytes);
      state.originalActiveBytes = new Uint8Array(f2Bytes);

      if (modeBadge) {
        modeBadge.textContent = 'F1 vs F2';
        modeBadge.className = 'mode-badge compare';
      }

      setBlocks(summary);
      state.maps = normalizeMaps(summary.map_candidates ?? summary.maps);

      updateKpiTiles(summary);
      document.getElementById('btn-export').disabled = false;
      document.getElementById('btn-apply-diff').disabled = false;

      setStatus(
        `Compared ${state.file1Name} vs ${state.file2Name} — ${state.blocksTotal.toLocaleString('en-US')} diff blocks, ${mapSummary()}`,
        'ready'
      );
    }

    enableLoadedControls(true);
    openFileData(state.file1Path, f1Bytes, reuseData);
    loadBookmarksForFile();
    loadMapDefsForFile(f1Bytes.length);
    loadA2lForFile();
    loadXdfForFile();
    resetExtensionsForFile(summary.file1_ecu ?? null);
    const ecuCmp = renderEcuInfo(summary);
    renderBlocksTable();
    renderMapCards();
    renderOverview(summary, ecuCmp);
    initHexEditor();
    setCursorOffset(0, true);

    // New file: the Overview (the file at a glance), with the ECU
    // identification panel open; leaving the Overview shows the Hex view.
    if (!options.keepView) {
      openSidePanel('side-ecu');
      showView('pane-hex');
      setOverview(true);
    }

    if (state.maps.length > 0) {
      selectMap(0, false);
    } else if (!state.isSingleMode && state.blocks.length > 0) {
      // Comparison without a modified map: go to the first difference.
      const blk = state.blocks[0];
      state.selectedBlockIdx = 0;
      renderBlocksTable();
      setCursorOffset(blk.offset, true);
      state.view2d.startOffset = Math.max(0, blk.offset - 32);
      render2DView();
      render2DMinimap();
      follow3DToDiff(blk.offset, blk);
    } else {
      const infoMap = document.getElementById('info-2d-map');
      if (infoMap) infoMap.textContent = 'No Map';
      clear3DGroup();
      document.getElementById('map3d-empty')?.classList.remove('hidden');
      document.getElementById('map3d-badge')?.classList.add('hidden');
      document.getElementById('map3d-legend')?.classList.add('hidden');
      document.getElementById('map3d-files')?.classList.add('hidden');
      render2DMinimap();
      render2DView();
    }

    if (options.keepView) restoreView(options.keepView);

    // After a swap, these are the same files: no new ECU alert
    // (the red summary in the top bar stays visible).
    if (ecuCmp?.mismatch && !options.keepView) {
      // Open the ECU tab (F1 / F2 table) and warn with a dialog.
      openSidePanel('side-ecu');
      setStatus(`⚠ ECU mismatch between ${state.file1Name} and ${state.file2Name} — see the ECU panel`, 'error');
      showEcuMismatchDialog(ecuCmp);
    } else if (!options.keepView) {
      // First file opened: getting-started guide (only once).
      maybeStartTour();
    }
    addRecentFile(state.file1Path, state.file2Path);
    if (summary.warnings?.length) {
      setStatus(`⚠ ${summary.warnings.join(' ')}`, 'error');
      message(summary.warnings.join('\n\n'), { title: 'Check these files', kind: 'warning' }).catch((err) =>
        console.error('Warning dialog failed:', err)
      );
    }
    return true;
  } catch (err) {
    console.error(err);
    if (committed) {
      // The new files are loaded (Rust and UI): only the display failed.
      // Their names must stay, or a save / a project would mix the old names
      // with the new content.
      setStatus(`Files loaded, but the display failed: ${err}`, 'error');
      return true;
    }
    setStatus(`Error: ${err}`, 'error');
    return false;
  } finally {
    finishLoadProgress();
    setAnalyzing(false);
  }
}

/** Snapshot of the current view (position, map, 3D camera...). */
function captureView() {
  return {
    cursorOffset: state.cursorOffset,
    cursorPane: state.cursorPane,
    hexScrollTop: hexScroller?.scrollTop ?? 0,
    view2dStart: state.view2d.startOffset,
    info2dMap: document.getElementById('info-2d-map')?.textContent ?? '',
    view3d: { ...state.view3d },
    colsInput: document.getElementById('cols-input')?.value,
    format: document.getElementById('bit-mode')?.value,
    view2dEndian: state.view2d.endian,
    has3d: state.has3d,
    userPicked3DZMode: state.userPicked3DZMode,
    view3dFitKey: state.view3dFitKey,
    selectedMapOffset: state.maps[state.selectedMapIdx]?.offset ?? null,
    selectedBlockOffset: state.blocks[state.selectedBlockIdx]?.offset ?? null,
  };
}

/** Restores the view captured by captureView after a reload. */
function restoreView(v) {
  // Same files: same format and 2D byte order as before the swap (the first
  // map selected while loading set its own).
  const bitMode = document.getElementById('bit-mode');
  if (bitMode && v.format) bitMode.value = v.format;
  state.view2d.endian = v.view2dEndian;
  document.querySelectorAll('#endian-2d-group .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.endian === v.view2dEndian));
  state.userPicked3DZMode = v.userPicked3DZMode;
  // Same framing key: the 3D camera is not re-framed.
  state.view3dFitKey = v.view3dFitKey;

  state.selectedMapIdx = v.selectedMapOffset === null ? -1 : state.maps.findIndex((m) => m.offset === v.selectedMapOffset);
  state.selectedBlockIdx = v.selectedBlockOffset === null ? -1 : state.blocks.findIndex((b) => b.offset === v.selectedBlockOffset);
  renderMapCards();
  renderBlocksTable();

  state.cursorPane = v.cursorPane;
  setCursorOffset(v.cursorOffset, false);
  if (hexScroller) hexScroller.scrollTop = v.hexScrollTop;
  renderHexViewport();

  state.view2d.startOffset = v.view2dStart;
  const infoMap = document.getElementById('info-2d-map');
  if (infoMap) infoMap.textContent = v.info2dMap;
  render2DView();
  render2DMinimap();

  if (v.has3d) {
    state.view3d = { ...v.view3d };
    const colsInput = document.getElementById('cols-input');
    if (colsInput && v.colsInput) colsInput.value = v.colsInput;
    render3DMap();
  }
}

/**
 * Maps / Diff / Match tiles in the Differences panel, with a tooltip that
 * explains each number (Diff = number of differing bytes, shown as a
 * size: 1 KB = 1024 bytes; the exact number is in the tooltip).
 */
function updateKpiTiles(summary) {
  const setTile = (id, text, tip) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = text;
    const tile = el.closest('.kpi-tile');
    if (tile) tile.title = tip;
  };
  const n = (v) => Number(v).toLocaleString('en-US');
  const kinds = countMapKinds();
  setTile(
    'kpi-maps',
    String(state.isSingleMode ? kinds.detected : kinds.all),
    state.isSingleMode
      ? `${n(kinds.detected)} detected map(s) + ${n(kinds.potential)} potential map(s) — see the Maps panel`
      : `${n(kinds.all)} map(s) modified between File 1 and File 2 — see the Maps panel`
  );

  if (state.isSingleMode) {
    setTile('kpi-bytes', '0 B', 'Single-file mode: load a File 2 to count the differences');
    setTile('kpi-sim', 'Single', 'Single-file mode: load a File 2 to compare');
    return;
  }
  const diff = summary.total_diff_bytes ?? summary.diff_bytes ?? 0;
  const zones = state.blocksTotal;
  const sim = summary.similarity_pct ?? 100;
  setTile(
    'kpi-bytes',
    fmtBytes(diff),
    `${n(diff)} byte(s) differ between File 1 and File 2, in ${n(zones)} zone(s).\n` +
      'Shown as a size: 1 KB = 1,024 bytes.'
  );
  setTile('kpi-sim', `${sim.toFixed(2)}%`, `${sim.toFixed(2)} % of the bytes are identical in both files`);
}

function enableLoadedControls(enabled) {
  [
    'btn-hex-goto',
    'btn-hex-sync',
    'btn-sync-cursor-to-2d',
    'btn-sync-cursor-to-3d',
    'btn-inspect-cursor-3d',
    'btn-map-define',
    'btn-add-bookmark',
    'btn-hex-fill',
    'btn-a2l-import',
    'btn-xdf-import',
  ].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.disabled = !enabled;
  });
  updateEditBadges();
}

document.getElementById('btn-hex-save')?.addEventListener('click', async () => {
  if (!state.activeBytes.length) return;
  const outPath = await save({
    defaultPath: binaryName(`edited_${state.file2Name || state.file1Name || 'output.bin'}`),
    filters: [{ name: 'Binary File', extensions: ['bin', 'mod', 'ori', '*'] }],
  });
  if (!outPath) return;

  if (state.analyzing) return;

  try {
    // The bytes written are this snapshot, sent with the path in one call:
    // edits made while the file is written stay counted as unsaved.
    const snapshot = new Uint8Array(state.activeBytes);
    const loadId = state.loadId;
    await invoke('cmd_save_edited_file', snapshot, {
      headers: { 'x-save-path': encodeURIComponent(outPath) },
    });
    // Other files were opened meanwhile: the save does not concern them.
    if (state.loadId !== loadId) return;
    state.originalActiveBytes = snapshot;
    state.savedPath = outPath;
    if (state.isSingleMode) fileSavedInPlace(outPath, snapshot);
    state.editedCount = countEdits(snapshot);
    updateEditBadges();
    renderHexViewport();
    const later = state.editedCount ? ` — ${state.editedCount} byte(s) edited during the save are not saved yet` : '';
    setStatus(`Saved edited binary to ${outPath.split(/[\\/]/).pop()}${later}`, later ? 'idle' : 'ready');
  } catch (err) {
    setStatus(`Save error: ${err}`, 'error');
  }
});

document.getElementById('btn-hex-sync')?.addEventListener('click', async () => {
  if (!state.activeBytes.length || state.analyzing) return;
  try {
    setStatus('Re-analyzing edited buffer...', 'busy');
    const loadId = state.loadId;
    await pushBufferToRust();
    const summary = await invoke('cmd_reanalyze_buffer');
    // Other files were opened (or are being opened) meanwhile: these maps
    // are not theirs.
    if (state.loadId !== loadId || state.analyzing) return;
    if (state.isSingleMode) {
      state.maps = normalizeMaps(summary.map_candidates ?? summary.maps);
    } else {
      setBlocks(summary);
      state.maps = normalizeMaps(summary.map_candidates ?? summary.maps);
      renderBlocksTable();
    }
    updateKpiTiles(summary);
    renderOverview(summary, renderEcuInfo(summary));
    renderMapCards();
    renderHexViewport();
    render2DMinimap();
    render2DView();
    setStatus(`Re-synced buffer: ${mapSummary()}`, 'ready');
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
    // The report compares File 1 with the editor buffer (edits included).
    await pushBufferToRust();
    await invoke('export_comparison_report', { outputPath: outPath });
    setStatus(`Report exported to ${outPath.split(/[\\/]/).pop()}`, 'ready');
  } catch (err) {
    setStatus(`Export failed: ${err}`, 'error');
  }
});
