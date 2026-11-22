// Chargement / analyse des fichiers, enregistrement, re-analyse, export du rapport.

import { invoke } from '@tauri-apps/api/core';
import { open, save } from '@tauri-apps/plugin-dialog';
import { state } from './state.js';
import { fmtBytes, normalizeBlock, normalizeMaps, setStatus } from './utils.js';
import { confirmDiscardEdits, pushBufferToRust } from './session.js';
import { openSidePanel } from './layout.js';
import { renderEcuInfo, showEcuMismatchDialog } from './ecu.js';
import { countMapKinds, renderBlocksTable, renderMapCards, selectMap } from './explorer.js';
import { finishLoadProgress, nextPaint, setLoadStage, startLoadProgress } from './load-progress.js';

/** Resume des cartos pour la barre d'etat : "3 maps detected, 5 potential". */
function mapSummary() {
  const k = countMapKinds();
  if (!state.isSingleMode) return `${k.all} modified map(s)`;
  return `${k.detected} map(s) detected, ${k.potential} potential`;
}
import { loadBookmarksForFile } from './bookmarks.js';
import { hexScroller, initHexEditor, renderHexViewport, setCursorOffset } from './hex-view.js';
import { updateEditBadges } from './edits.js';
import { render2DMinimap, render2DView } from './view2d.js';
import { clear3DGroup, follow3DToDiff, render3DMap } from './view3d.js';
import { maybeStartTour } from './tour.js';
import { addRecentFile, showWorkspace } from './home.js';

const fileName = (p) => String(p).split(/[\\/]/).pop();

/**
 * Ouvre un fichier (analyse) ou deux fichiers (comparaison). Utilise par
 * l'accueil, les fichiers recents et le glisser-deposer. Demande confirmation
 * s'il y a des modifications non enregistrees ; en cas d'echec, les fichiers
 * precedents restent affiches. Renvoie true si le chargement a reussi.
 */
export async function openFiles(path1, path2 = null, options = {}) {
  if (!path1 || state.analyzing || !(await confirmDiscardEdits())) return false;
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
    // Nom complet au survol (l'etiquette a une largeur fixe, le nom peut etre coupe).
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

// Echange File 1 <-> File 2. Si des fichiers sont deja charges, la comparaison
// est relancee dans l'autre sens (openFiles demande confirmation s'il y a des
// modifications non enregistrees) ; sinon on echange simplement la selection.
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
 * Charge et analyse les fichiers selectionnes. Renvoie true si tout s'est bien passe.
 * options.keepView : vue a restaurer apres le chargement (voir captureView), utilisee
 * par l'echange F1 <-> F2 pour rester sur la meme carto / position.
 */
async function runAnalysis(options = {}) {
  if (!state.file1Path || state.analyzing) return false;
  setStatus('Analyzing binary file(s)...', 'busy');
  setAnalyzing(true);
  startLoadProgress(state.file1Name, state.file2Path ? state.file2Name : '');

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

    // Le dessin des vues est synchrone : on laisse d'abord la barre s'afficher.
    setLoadStage('render');
    await nextPaint();

    // Quitte l'ecran d'accueil avant de dessiner (les vues doivent avoir une taille).
    showWorkspace();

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

      updateKpiTiles(summary);
      document.getElementById('btn-export').disabled = true;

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

      state.blocks = (summary.blocks || []).map(normalizeBlock);
      state.maps = normalizeMaps(summary.map_candidates ?? summary.maps);

      updateKpiTiles(summary);
      document.getElementById('btn-export').disabled = false;

      setStatus(
        `Compared ${state.file1Name} vs ${state.file2Name} — ${state.blocks.length} diff blocks, ${mapSummary()}`,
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

    // Nouveau fichier : le volet de gauche montre ce qui compte dans ce contexte
    // (cartos d'un fichier seul ; cartos modifiees ou differences en comparaison).
    if (!options.keepView) {
      const showMaps = state.isSingleMode || state.maps.length > 0;
      openSidePanel(showMaps ? 'side-maps' : 'side-blocks');
    }

    if (state.maps.length > 0) {
      selectMap(0, false);
    } else if (!state.isSingleMode && state.blocks.length > 0) {
      // Comparaison sans carto modifiee : on se place sur la premiere difference.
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

    // Apres un echange, ce sont les memes fichiers : pas de nouvelle alerte ECU
    // (le resume en rouge dans la barre du haut reste affiche).
    if (ecuCmp?.mismatch && !options.keepView) {
      // Ouvre l'onglet ECU (tableau F1 / F2) et previent par une fenetre.
      openSidePanel('side-ecu');
      setStatus(`⚠ ECU mismatch between ${state.file1Name} and ${state.file2Name} — see the ECU panel`, 'error');
      showEcuMismatchDialog(ecuCmp);
    } else if (!options.keepView) {
      // Premier fichier ouvert : guide de demarrage (une seule fois).
      maybeStartTour();
    }
    addRecentFile(state.file1Path, state.file2Path);
    return true;
  } catch (err) {
    console.error(err);
    setStatus(`Error: ${err}`, 'error');
    return false;
  } finally {
    finishLoadProgress();
    setAnalyzing(false);
  }
}

/** Photographie de la vue courante (position, carto, camera 3D...). */
function captureView() {
  return {
    cursorOffset: state.cursorOffset,
    cursorPane: state.cursorPane,
    hexScrollTop: hexScroller?.scrollTop ?? 0,
    view2dStart: state.view2d.startOffset,
    info2dMap: document.getElementById('info-2d-map')?.textContent ?? '',
    view3d: { ...state.view3d },
    colsInput: document.getElementById('cols-input')?.value,
    has3d: state.has3d,
    userPicked3DZMode: state.userPicked3DZMode,
    view3dFitKey: state.view3dFitKey,
    selectedMapOffset: state.maps[state.selectedMapIdx]?.offset ?? null,
    selectedBlockOffset: state.blocks[state.selectedBlockIdx]?.offset ?? null,
  };
}

/** Remet la vue photographiee par captureView apres un rechargement. */
function restoreView(v) {
  state.userPicked3DZMode = v.userPicked3DZMode;
  // Meme cle de cadrage : la camera 3D n'est pas recadree.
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
 * Tuiles Maps / Diff / Match du volet Differences, avec une infobulle qui
 * explique chaque chiffre (Diff = nombre d'octets differents, affiche comme
 * une taille : 1 KB = 1024 octets ; le nombre exact est dans l'infobulle).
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
  const zones = state.blocks.length;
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
      renderBlocksTable();
    }
    updateKpiTiles(summary);
    renderEcuInfo(summary);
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
    // Le rapport compare File 1 au buffer de l'editeur (modifications comprises).
    await pushBufferToRust();
    await invoke('export_comparison_report', { outputPath: outPath });
    setStatus(`Report exported to ${outPath.split(/[\\/]/).pop()}`, 'ready');
  } catch (err) {
    setStatus(`Export failed: ${err}`, 'error');
  }
});
