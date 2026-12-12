// HexRegius projects (.hxr): one file to resume a piece of work later or on
// another computer (with the same dumps).
//
// A project is JSON holding the paths of File 1 / File 2 (with their size and
// fingerprint, to detect a changed file), the map definitions, the
// bookmarks, the unsaved edits (runs of bytes), the A2L file, the XDF (its
// text when it is not too large: the project reopens without the XDF file)
// and the view (map shown, format, columns, 3D / table). The dumps
// themselves are not copied. Fields are only added: older projects open as
// they are (no XDF).

import { invoke } from '@tauri-apps/api/core';
import { ask, message, open, save } from '@tauri-apps/plugin-dialog';
import { state } from './state.js';
import { isHexRun, setStatus } from './utils.js';
import { importBookmarks } from './bookmarks.js';
import { fnv1a32 } from './file-data.js';
import { exportMapDefs, importMapDefs } from './map-defs.js';
import { renderHexViewport, setCursorOffset } from './hex-view.js';
import { editZone, viewLength, writeByte } from './edits.js';
import { render2DView } from './view2d.js';
import { render3DMap } from './view3d.js';
import { isTableMode, setMapView } from './map-table.js';
import { openFiles } from './files.js';
import { showContextMenu } from './context-menu.js';
import { a2lSource, importA2l } from './a2l.js';
import { importXdf, xdfSource } from './xdf.js';
import { confirmDiscardEdits } from './session.js';

const FORMAT = 'hexregius-project';
const VERSION = 1;
const FILTERS = [{ name: 'HexRegius project', extensions: ['hxr'] }];

const nameOf = (p) => String(p).split(/[\\/]/).pop();
const fileInfo = (path, bytes) => ({ path, size: bytes.length, hash: fnv1a32(bytes) });

/**
 * Runs of unchanged bytes up to this length are kept inside a run of edits:
 * one run costs ~40 characters of JSON, an unchanged byte 2. Without it,
 * scattered edits (one byte in two) made projects bigger than what
 * cmd_read_project accepts. Rewriting an unchanged byte restores nothing new.
 */
const RUN_GAP = 16;

/** Bytes changed from the loaded / saved file, as runs { offset, hex }. */
export function editRuns(cur = state.activeBytes, orig = state.originalActiveBytes) {
  const runs = [];
  let start = -1;
  let lastChanged = -1;
  const flush = () => {
    if (start < 0) return;
    const hex = Array.from(cur.subarray(start, lastChanged + 1), (b) => b.toString(16).padStart(2, '0')).join('');
    runs.push({ offset: start, hex });
    start = -1;
  };
  for (let i = 0; i < cur.length; i++) {
    if (cur[i] === orig[i]) continue;
    if (start >= 0 && i - lastChanged - 1 > RUN_GAP) flush();
    if (start < 0) start = i;
    lastChanged = i;
  }
  flush();
  return runs;
}

function buildProject() {
  // The edited file: File 2 when comparing, else File 1. After a "Save as",
  // originalActiveBytes is the saved file: the project points to it, so the
  // edits made before the save come back with it (the runs below only hold
  // the edits made since).
  const edited = state.savedPath || (state.isSingleMode ? state.file1Path : state.file2Path);
  const target = fileInfo(edited, state.originalActiveBytes);
  return {
    format: FORMAT,
    version: VERSION,
    app: `HexRegius ${typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : ''}`.trim(),
    saved: new Date().toISOString(),
    file1: state.isSingleMode ? target : fileInfo(state.file1Path, state.baseBytes),
    file2: state.isSingleMode ? null : target,
    mapDefs: exportMapDefs(),
    bookmarks: state.bookmarks.map((b) => ({ offset: b.offset, label: b.label })),
    edits: editRuns(),
    a2l: a2lSource(true),
    xdf: xdfSource(),
    view: {
      cursor: state.cursorOffset,
      view3d: { ...state.view3d },
      format: document.getElementById('bit-mode')?.value,
      cols: document.getElementById('cols-input')?.value,
      mapView: isTableMode() ? 'table' : '3d',
    },
  };
}

export async function saveProject() {
  if (!state.activeBytes.length) {
    setStatus('Open a file first: a project keeps the work done on it', 'idle');
    return;
  }
  const base = nameOf(state.isSingleMode ? state.file1Path : state.file2Path).replace(/\.[^.]+$/, '');
  const out = await save({ defaultPath: `${base}.hxr`, filters: FILTERS });
  if (!out) return;
  const path = /\.hxr$/i.test(out) ? out : `${out}.hxr`;
  try {
    const project = buildProject();
    const edits = state.editedCount;
    await invoke('cmd_write_project', { path, contents: JSON.stringify(project, null, 1) });
    setStatus(
      `Project saved: ${nameOf(path)} (${Object.keys(project.mapDefs).length} definition(s), ${project.bookmarks.length} bookmark(s), ${edits} edited byte(s))`,
      'ready'
    );
  } catch (err) {
    setStatus(`Project not saved: ${err}`, 'error');
  }
}

function parseProject(text) {
  let p;
  try {
    p = JSON.parse(text);
  } catch {
    throw new Error('This file is not a HexRegius project (invalid content)');
  }
  if (p?.format !== FORMAT || !p.file1?.path) throw new Error('This file is not a HexRegius project');
  if (p.version > VERSION) throw new Error('This project was saved by a newer HexRegius: update the app to open it');
  return p;
}

/** Writes the saved edit runs (one undo step). Returns the number of bytes written. */
export function applyEditRuns(runs) {
  const len = state.activeBytes.length;
  const valid = (Array.isArray(runs) ? runs : []).filter(
    (r) => Number.isInteger(r?.offset) && r.offset >= 0 && r.offset < len && isHexRun(r.hex)
  );
  if (!valid.length) return 0;
  let lo = Infinity;
  let hi = -Infinity;
  for (const r of valid) {
    lo = Math.min(lo, r.offset);
    hi = Math.max(hi, r.offset + r.hex.length / 2);
  }
  return editZone(lo, hi, () => {
    for (const r of valid) {
      for (let k = 0; k < r.hex.length / 2 && r.offset + k < len; k++) {
        writeByte(r.offset + k, parseInt(r.hex.substr(k * 2, 2), 16));
      }
    }
  });
}

function restoreView(v) {
  if (!v || typeof v !== 'object') return;
  const fmtEl = document.getElementById('bit-mode');
  if (fmtEl && [...fmtEl.options].some((o) => o.value === v.format)) fmtEl.value = v.format;
  const colsEl = document.getElementById('cols-input');
  if (colsEl && v.cols) colsEl.value = String(v.cols);
  // The cursor can be past the end of File 2 when File 1 is longer (see viewLength).
  const size = viewLength();
  if (v.view3d && Number.isInteger(v.view3d.offset) && v.view3d.offset >= 0 && v.view3d.offset < size) {
    state.view3d = { ...state.view3d, ...v.view3d };
  }
  if (Number.isInteger(v.cursor) && v.cursor >= 0 && v.cursor < size) setCursorOffset(v.cursor, true);
  if (v.mapView === 'table' || v.mapView === '3d') setMapView(v.mapView);
  render3DMap();
}

export async function openProject(path = null) {
  try {
    if (!path) {
      const picked = await open({ multiple: false, title: 'Open a HexRegius project', filters: FILTERS });
      if (typeof picked !== 'string') return;
      path = picked;
    }
    const p = parseProject(await invoke('cmd_read_project', { path }));

    // Asked here so that declining is not reported as "files not found".
    if (state.analyzing || !(await confirmDiscardEdits())) return;
    if (!(await openFiles(p.file1.path, p.file2?.path || null, { confirmed: true, fromProject: true }))) {
      const missing = [p.file1.path, p.file2?.path].filter(Boolean).join('\n');
      await message(`The files of this project could not be opened:\n${missing}\n\nMoved or renamed? Put them back at this place, then open the project again.`, {
        title: 'Open project',
        kind: 'error',
      });
      return;
    }

    // Files changed since the project was saved?
    const changed = [];
    const check = (info, bytes, label) => {
      if (info && (info.size !== bytes.length || info.hash !== fnv1a32(bytes))) changed.push(`${label}: ${nameOf(info.path)}`);
    };
    check(p.file1, state.isSingleMode ? state.originalActiveBytes : state.baseBytes, 'File 1');
    if (!state.isSingleMode) check(p.file2, state.originalActiveBytes, 'File 2');

    importMapDefs(p.mapDefs);
    importBookmarks(p.bookmarks);

    let edited = 0;
    const runs = Array.isArray(p.edits) ? p.edits : [];
    if (runs.length) {
      const apply =
        !changed.length ||
        (await ask(
          `These files changed since the project was saved:\n${changed.join('\n')}\n\nApply the project's unsaved edits anyway? They may land on wrong values.`,
          { title: 'Open project', kind: 'warning', okLabel: 'Apply', cancelLabel: 'Skip the edits' }
        ));
      if (apply) edited = applyEditRuns(runs);
    }

    // The A2L is placed in the buffer as it was when the project was saved
    // (edits included: point counts are read from the dump), with the base
    // that was in use: its maps come back at the same offsets and sizes.
    if (p.a2l?.path) await importA2l(p.a2l.path, Number.isFinite(p.a2l.base) ? p.a2l.base : null, true);
    // Same for the XDF: from the text kept in the project (checked by Rust
    // like a file), else from its path.
    if (p.xdf && typeof p.xdf === 'object' && (typeof p.xdf.text === 'string' || typeof p.xdf.path === 'string')) {
      await importXdf({ path: p.xdf.path, text: p.xdf.text, name: p.xdf.name }, true);
    }

    restoreView(p.view);
    renderHexViewport();
    render2DView();
    const parts = [`${Object.keys(p.mapDefs || {}).length} definition(s)`, `${(p.bookmarks || []).length} bookmark(s)`];
    if (edited) parts.push(`${edited} edited byte(s) restored (Ctrl+Z to undo)`);
    if (changed.length) parts.push(`⚠ ${changed.join(', ')} changed since the project was saved`);
    setStatus(`Project ${nameOf(path)} opened — ${parts.join(', ')}`, changed.length ? 'idle' : 'ready');
  } catch (err) {
    setStatus(`Project not opened: ${err.message || err}`, 'error');
  }
}

// Top bar "Project" button: small menu.
const btn = document.getElementById('btn-project');
btn?.addEventListener('click', (e) => {
  e.stopPropagation();
  const r = btn.getBoundingClientRect();
  showContextMenu(r.left, r.bottom + 6, [
    { label: 'Save project…', action: saveProject, disabled: !state.activeBytes.length },
    { label: 'Open project…', action: () => openProject() },
  ]);
});
btn?.addEventListener('mousedown', (e) => e.stopPropagation());

document.getElementById('btn-welcome-project')?.addEventListener('click', () => openProject());
