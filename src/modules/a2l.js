// A2L panel: maps described by the ECU's A2L (ASAP2 / "DAMOS") file.
//
// - Import: Rust reads the A2L (a2l.rs) and places its maps in the loaded
//   file (base address detected, or typed by the user);
// - the panel lists them (search by name / description / offset); a click
//   opens the map with its format, size, scaling and axes;
// - the A2L's scaling is used wherever a map has no definition of the user
//   (getMapDef in map-defs.js), and its axes in the table / 3D;
// - the A2L path (and base) is remembered per file and re-imported when the
//   file is opened again; projects keep it too.

import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { state } from './state.js';
import { escapeHtml, fmtHex, setStatus } from './utils.js';
import { fileStorageKeys } from './bookmarks.js';
import { pushBufferToRust } from './session.js';
import { ensurePaneVisible, openSidePanel } from './layout.js';
import { setCursorOffset } from './hex-view.js';
import { render2DView } from './view2d.js';
import { render3DMap } from './view3d.js';
import { renderMapCards } from './explorer.js';

const PREFIX = 'hexregius.a2l.';
const MAX_SHOWN = 400;

/** Import of the loaded file: { path, base, baseDetected, entries, byOffset } or null. */
let a2l = null;
let storageKeys = null;
/**
 * Incremented by each import, each file opened and each removal. A big A2L
 * takes seconds to read: an import that ends after another file was opened
 * (or another import started) is dropped, otherwise its maps would be shown
 * on the new file and remembered for it.
 */
let generation = 0;

const listEl = document.getElementById('a2l-list');
const searchEl = document.getElementById('a2l-search');
const kindGroup = document.getElementById('a2l-kind-group');
// Kind of item shown: 'all', or MAP / CURVE / VALUE / VAL_BLK.
let kindFilter = 'all';
const baseEl = document.getElementById('a2l-base');
const nameOf = (p) => String(p).split(/[\\/]/).pop();

// ---------------------------------------------------------------------------
// Lookups used by the other views
// ---------------------------------------------------------------------------

/** A2L map whose values start at `offset` (maps / curves first), or null. */
export function a2lEntryAt(offset) {
  return a2l?.byOffset.get(offset) || null;
}

/**
 * Scaling of an A2L conversion. One HexRegius cannot apply (`physical`
 * false: table, formula...) gives raw values, labelled "raw" instead of the
 * physical unit: they are shown and typed as raw values, never converted.
 */
const scalingDef = (s) =>
  s.physical === false
    ? { factor: 1, add: 0, unit: 'raw', decimals: 0, rawOnly: true }
    : { factor: s.factor || 1, add: s.add, unit: s.unit, decimals: s.decimals };

const axisDef = (ax) => (ax ? { name: ax.name === 'NO_INPUT_QUANTITY' ? '' : ax.name, ...scalingDef(ax.scaling) } : null);

/** Definition (name, scaling, axes scaling) given by the A2L at `offset`, or null. */
export function a2lDefAt(offset) {
  const e = a2lEntryAt(offset);
  if (!e) return null;
  const d = { name: e.name, ...scalingDef(e.scaling), fromA2l: true };
  const x = axisDef(e.col_axis);
  const y = axisDef(e.row_axis);
  if (x) d.x = x;
  if (y) d.y = y;
  return d;
}

/**
 * A2L path and base of the loaded file, or null. `resolved`: the base in
 * use even when it was detected (projects: the maps must come back at the
 * same offsets, whatever a new detection would pick). Otherwise a detected
 * base is not kept (remembered per file: detected again on each opening).
 */
export function a2lSource(resolved = false) {
  if (!a2l) return null;
  return { path: a2l.path, base: resolved || !a2l.baseDetected ? a2l.base : null };
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

function remember() {
  if (!storageKeys) return;
  try {
    const value = a2l ? JSON.stringify({ updated: Date.now(), ...a2lSource() }) : null;
    for (const key of storageKeys) {
      if (value) localStorage.setItem(key, value);
      else localStorage.removeItem(key);
    }
  } catch {
    /* storage unavailable */
  }
}

function refreshViews() {
  renderA2lList();
  renderMapCards();
  render3DMap();
}

/**
 * Imports `path` for the loaded file. base: number (address of offset 0) or
 * null (detected). quiet: no status message on success (automatic reload).
 */
export async function importA2l(path, base = null, quiet = false) {
  if (!state.activeBytes.length) return false;
  const gen = ++generation;
  if (!quiet) setStatus(`Reading ${nameOf(path)}…`, 'busy');
  try {
    await pushBufferToRust();
    const r = await invoke('cmd_import_a2l', { path, base });
    if (gen !== generation) return false;
    if (r.base_candidates?.length > 1) {
      // Several bases place the maps equally well, at different offsets:
      // nothing is placed until the user picks one (see renderA2lList).
      a2l = { path, base: null, baseDetected: true, entries: [], byOffset: new Map(), candidates: r.base_candidates };
      remember();
      refreshViews();
      openSidePanel('side-a2l');
      setStatus(`A2L ${nameOf(path)}: several base addresses fit this dump — choose the right one in the A2L panel`, 'error');
      return true;
    }
    const byOffset = new Map();
    // Maps and curves win over values / blocks at the same offset.
    const rank = { MAP: 0, CURVE: 1, VAL_BLK: 2, VALUE: 3 };
    for (const e of r.entries) {
      const prev = byOffset.get(e.offset);
      if (!prev || rank[e.kind] < rank[prev.kind]) byOffset.set(e.offset, e);
    }
    a2l = { path, base: r.base, baseDetected: r.base_detected, entries: r.entries, byOffset, epk: r.epk ?? null };
    remember();
    refreshViews();
    if (!quiet || !r.entries.length) {
      const maps = r.entries.filter((e) => e.kind === 'MAP').length;
      setStatus(
        `A2L ${nameOf(path)}: ${r.entries.length} item(s) placed (${maps} map(s)), base ${fmtHex(r.base, 8)}${r.base_detected ? ' (detected)' : ''}` +
          (r.skipped ? ` — ${r.skipped} skipped (outside the file or unsupported)` : '') +
          (r.epk && !r.epk.matches ? ' — ⚠ EPK differs: this A2L may describe another software version (see the A2L panel)' : ''),
        r.entries.length && (!r.epk || r.epk.matches) ? 'ready' : 'error'
      );
    }
    return true;
  } catch (err) {
    if (gen === generation) setStatus(`A2L not imported: ${err}`, 'error');
    return false;
  }
}

/** File opened: forgets the previous A2L, re-imports the one remembered for this file. */
export function loadA2lForFile(path, bytes) {
  generation++;
  a2l = null;
  storageKeys = fileStorageKeys(PREFIX, path, bytes);
  renderA2lList();
  let saved = null;
  try {
    for (const key of storageKeys) {
      const raw = localStorage.getItem(key);
      if (raw) {
        saved = JSON.parse(raw);
        break;
      }
    }
  } catch {
    /* unreadable entry */
  }
  if (saved?.path) importA2l(saved.path, Number.isFinite(saved.base) ? saved.base : null, true);
}

function clearA2l() {
  generation++;
  a2l = null;
  remember();
  refreshViews();
  setStatus('A2L removed for this file', 'idle');
}

// ---------------------------------------------------------------------------
// Opening an item
// ---------------------------------------------------------------------------

function formatValue(e) {
  if (e.format === '8-bit') return '8-bit';
  return `${e.format} ${e.big_endian ? 'HiLo' : 'LoHi'}`;
}

function openEntry(e) {
  const fmtEl = document.getElementById('bit-mode');
  if (fmtEl) fmtEl.value = formatValue(e);
  setCursorOffset(e.offset, true);
  state.view2d.startOffset = Math.max(0, e.offset - 16);
  render2DView();
  if (e.kind === 'VALUE') {
    ensurePaneVisible('pane-hex');
    setStatus(`${e.name} at ${fmtHex(e.offset)}${e.description ? ` — ${e.description}` : ''}`, 'ready');
    return;
  }
  const step = { '8-bit': 1, '16-bit': 2 }[e.format] || 4;
  state.view3d = {
    offset: e.offset,
    length: e.cols * e.rows * step,
    cols: e.cols,
    rows: e.rows,
    label: `${e.name} • ${e.rows}×${e.cols}`,
  };
  const colsEl = document.getElementById('cols-input');
  if (colsEl) colsEl.value = String(e.cols);
  ensurePaneVisible('pane-3d');
  render3DMap();
  setStatus(`${e.name} (${e.rows}×${e.cols}) at ${fmtHex(e.offset)}${e.description ? ` — ${e.description}` : ''}`, 'ready');
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

/**
 * EPK (software version) the A2L declares, checked against the dump: same
 * text at ADDR_EPK when the A2L belongs to this software.
 */
function renderEpk() {
  const el = document.getElementById('a2l-epk');
  if (!el) return;
  const e = a2l?.candidates ? null : a2l?.epk;
  el.classList.toggle('hidden', !e);
  el.classList.toggle('ok', !!e?.matches);
  el.classList.toggle('warn', !!e && !e.matches);
  if (!e) {
    el.textContent = '';
    return;
  }
  if (e.matches) {
    el.textContent = `✓ EPK matches the dump at ${fmtHex(e.offset)}: ${e.epk}`;
    el.title = 'The A2L was made for this software version';
    return;
  }
  const where = e.offset === null ? 'outside the file at this base' : `${fmtHex(e.offset)}: ${e.found || '(empty)'}`;
  let html = `⚠ EPK differs — A2L: ${escapeHtml(e.epk)}<br>Dump at ${escapeHtml(where)}`;
  // The dump holds the A2L's EPK elsewhere: the base that puts it at ADDR_EPK.
  const other = e.found_at !== null && e.address >= e.found_at ? e.address - e.found_at : null;
  if (other !== null) {
    html += `<br>The dump holds this EPK at ${fmtHex(e.found_at)}: <button type="button" class="btn btn-soft" id="btn-a2l-epk-base">Use base ${fmtHex(other, 8)}</button>`;
  } else {
    html += '<br>This A2L probably describes another software version: check the maps before editing.';
  }
  el.innerHTML = html;
  el.title = '';
  document.getElementById('btn-a2l-epk-base')?.addEventListener('click', () => importA2l(a2l.path, other));
}

function renderA2lList() {
  const count = document.getElementById('a2l-count');
  if (count) count.textContent = a2l ? String(a2l.entries.length) : '0';
  document.getElementById('btn-a2l-clear')?.classList.toggle('hidden', !a2l);
  document.getElementById('a2l-base-row')?.classList.toggle('hidden', !a2l);
  searchEl?.classList.toggle('hidden', !a2l);
  kindGroup?.classList.toggle('hidden', !a2l || !!a2l.candidates);
  const src = document.getElementById('a2l-source');
  if (src) {
    src.textContent = a2l ? nameOf(a2l.path) : '';
    src.title = a2l ? a2l.path : ''; // full path: the name may be cut
  }
  if (baseEl && a2l && document.activeElement !== baseEl) baseEl.value = a2l.base === null ? '' : fmtHex(a2l.base, 8);
  renderEpk();
  if (!listEl) return;

  if (a2l?.candidates) {
    listEl.innerHTML =
      `<div class="empty-state compact"><span class="empty-sub">Several base addresses (ECU address of the first byte of the file) fit this dump equally well, each placing the maps at other offsets. Choose the right one:</span></div>` +
      a2l.candidates
        .map(
          (b) => `<div class="map-card" data-base="${b}"><div class="map-card-top"><span class="map-name">Base ${fmtHex(b, 8)}</span></div></div>`
        )
        .join('');
    listEl.querySelectorAll('.map-card[data-base]').forEach((card) => {
      card.addEventListener('click', () => importA2l(a2l.path, Number(card.dataset.base)));
    });
    return;
  }

  if (!a2l) {
    listEl.innerHTML = `<div class="empty-state compact"><span class="empty-sub">${
      state.activeBytes.length
        ? 'Import the A2L file of this ECU / software to get the names, scalings and axes of its maps.'
        : 'Open a dump first, then import its A2L file.'
    }</span></div>`;
    return;
  }
  const q = (searchEl?.value || '').trim().toLowerCase();
  const found = q
    ? a2l.entries.filter(
        (e) => e.name.toLowerCase().includes(q) || e.description.toLowerCase().includes(q) || fmtHex(e.offset).toLowerCase().includes(q)
      )
    : a2l.entries;
  // Counts of each kind among the search results, then the kind filter.
  const counts = { all: found.length, MAP: 0, CURVE: 0, VALUE: 0, VAL_BLK: 0 };
  for (const e of found) if (e.kind in counts) counts[e.kind]++;
  kindGroup?.querySelectorAll('[data-count]').forEach((el) => {
    el.textContent = counts[el.dataset.count].toLocaleString('en-US');
  });
  const hits = kindFilter === 'all' ? found : found.filter((e) => e.kind === kindFilter);
  if (!hits.length) {
    listEl.innerHTML = `<div class="empty-state compact"><span class="empty-sub">No A2L item matches.</span></div>`;
    return;
  }
  const shown = hits.slice(0, MAX_SHOWN);
  listEl.innerHTML =
    shown
      .map((e, k) => {
        const dims = e.kind === 'VALUE' ? 'value' : `${e.rows}×${e.cols}`;
        const raw = e.scaling.physical === false;
        const unitText = raw ? 'raw' : e.scaling.unit;
        const unit = unitText ? ` · ${escapeHtml(unitText)}` : '';
        const tip = raw ? `${e.description}\nConversion ${e.scaling.unsupported} not supported: raw values` : e.description;
        return `<div class="map-card a2l-card" data-k="${k}" title="${escapeHtml(tip.trim())}">
        <div class="map-card-top"><span class="map-name">${escapeHtml(e.name)}</span><span class="amber">${dims}</span></div>
        <div class="map-card-sub"><span class="muted">${escapeHtml(e.description || e.kind)}</span><span><span class="cyan">${fmtHex(e.offset)}</span>${unit}</span></div>
      </div>`;
      })
      .join('') +
    (hits.length > MAX_SHOWN
      ? `<div class="empty-state compact"><span class="empty-sub">${hits.length - MAX_SHOWN} more: refine the search.</span></div>`
      : '');
  listEl.querySelectorAll('.map-card[data-k]').forEach((card) => {
    card.addEventListener('click', () => {
      listEl.querySelectorAll('.map-card.active').forEach((c) => c.classList.remove('active'));
      card.classList.add('active');
      openEntry(shown[Number(card.dataset.k)]);
    });
  });
}

document.getElementById('btn-a2l-import')?.addEventListener('click', async () => {
  if (!state.activeBytes.length) return;
  try {
    const path = await open({
      multiple: false,
      title: 'A2L file of this ECU / software',
      filters: [
        { name: 'A2L (ASAP2)', extensions: ['a2l', 'A2L'] },
        { name: 'All files', extensions: ['*'] },
      ],
    });
    if (typeof path === 'string') await importA2l(path);
  } catch (err) {
    setStatus(`Dialog error: ${err}`, 'error');
  }
});

document.getElementById('btn-a2l-clear')?.addEventListener('click', clearA2l);
searchEl?.addEventListener('input', renderA2lList);
kindGroup?.querySelectorAll('.seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    kindFilter = btn.dataset.kind;
    kindGroup.querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
    renderA2lList();
  });
});

function applyBase() {
  if (!a2l) return;
  const t = (baseEl?.value || '').trim();
  const base = /^0x[0-9a-f]+$/i.test(t) ? parseInt(t, 16) : /^\d+$/.test(t) ? Number(t) : NaN;
  if (!Number.isSafeInteger(base) || base < 0) {
    setStatus('A2L base: type an address such as 0x80000000', 'error');
    baseEl?.focus();
    return;
  }
  importA2l(a2l.path, base);
}
document.getElementById('btn-a2l-base')?.addEventListener('click', applyBase);
baseEl?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    applyBase();
  }
});

renderA2lList();
