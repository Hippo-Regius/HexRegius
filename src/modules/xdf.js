// XDF panel: map definitions of a TunerPro XDF file, shown read only.
//
// - Import: Rust reads the XDF (xdf.rs) and places its items in the loaded
//   file: tables (maps, curves), constants and flags, with their scaling and
//   axes. What HexRegius cannot show (functions, patches, checksums, some
//   layouts or equations) is listed with the reason. An import never writes
//   to the BIN;
// - the panel shows an import report (does the XDF fit this BIN, how many
//   items are usable / partial / not supported / outside the BIN / invalid),
//   a search (name, description, category, address, offset) and the items
//   by category; a click opens a map in the 3D / table, or shows a value or
//   a flag in the hex with its converted value;
// - the XDF's scaling and axes are used wherever a zone has no definition of
//   the user or of the A2L (getMapDef in map-defs.js). XDF maps are read only
//   in the table (see map-table.js); the hex editor still edits any byte;
// - the XDF path is remembered per file and re-imported when the file is
//   opened again; projects keep the XDF text itself (reopened without the
//   original file, see project.js).

import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { state } from './state.js';
import { escapeHtml, fmtHex, setStatus, toSigned } from './utils.js';
import { fileStorageKeys } from './bookmarks.js';
import { pushBufferToRust } from './session.js';
import { ensurePaneVisible } from './layout.js';
import { setCursorOffset } from './hex-view.js';
import { readSampleValue, render2DView } from './view2d.js';
import { render3DMap } from './view3d.js';
import { renderMapCards } from './explorer.js';
import { fmtPhys, toPhys } from './map-defs.js';

const PREFIX = 'hexregius.xdf.';
const MAX_SHOWN = 400;
/** Items the views can show (the others are listed only). */
const SHOWN_KINDS = new Set(['MAP', 'CURVE', 'VALUE']);
/** At one offset, maps win over curves, curves over values. */
const KIND_RANK = { MAP: 0, CURVE: 1, VALUE: 2 };
const KIND_TEXT = { MAP: 'map', CURVE: 'curve', VALUE: 'value', FLAG: 'flag', FUNCTION: 'function', PATCH: 'patch', CHECKSUM: 'checksum' };
const STATUS_TEXT = { ok: 'usable', partial: 'partial', unsupported: 'not supported', incompatible: 'outside this BIN', invalid: 'invalid' };
const STATUS_TIP = {
  ok: 'Read as the XDF describes them',
  partial: "Shown with a limitation (raw values, an axis shown as indexes…): see the item's tooltip",
  unsupported: 'Use something HexRegius does not support (functions, patches, checksums, some layouts or equations): listed, not shown',
  incompatible: 'Their values are outside this BIN: not shown',
  invalid: 'Broken definitions (no address, numbers that do not read…): not shown',
};
const VERDICT = {
  good: { icon: '✓', text: 'Fits this BIN', cls: 'ok' },
  unknown: { icon: '?', text: 'Fit with this BIN not established: check the maps', cls: 'unknown' },
  doubtful: { icon: '⚠', text: 'May not fit this BIN: check the maps', cls: 'warn' },
  bad: { icon: '✕', text: 'Probably made for another software version', cls: 'bad' },
};

/**
 * Import of the loaded file: { path, name, text, r (result of
 * cmd_import_xdf), byOffset, groups, none } or null.
 */
let xdf = null;
let storageKeys = null;
/**
 * Incremented by each import, each file opened and each removal: an import
 * that ends after another file was opened (or another import started) is
 * dropped, otherwise its maps would be shown on the new file.
 */
let generation = 0;

const listEl = document.getElementById('xdf-list');
const searchEl = document.getElementById('xdf-search');
const kindGroup = document.getElementById('xdf-kind-group');
const reportEl = document.getElementById('xdf-report');
// Kind of item shown: 'all', MAP / CURVE / VALUE, or 'other'.
let kindFilter = 'all';
// Status shown: 'all', or one of STATUS_TEXT (chips of the report).
let statusFilter = 'all';
// Categories unfolded (indexes; -1 = uncategorized), kept across renders.
const openCats = new Set();
// Item last opened (index in the entries), highlighted.
let activeIndex = -1;

const nameOf = (p) => String(p).split(/[\\/]/).pop();
const isUsable = (e) => e.status === 'ok' || e.status === 'partial';
const isShown = (e) => isUsable(e) && SHOWN_KINDS.has(e.kind) && Number.isInteger(e.offset);
const kindKey = (e) => (SHOWN_KINDS.has(e.kind) ? e.kind : 'other');
const stepOf = (format) => ({ '8-bit': 1, '16-bit': 2 })[format] || 4;

/** XDF address as text (may be past 32 bits, unlike fmtHex). */
function fmtAddr(v) {
  return Number.isSafeInteger(v) && v >= 0 ? `0x${v.toString(16).toUpperCase().padStart(6, '0')}` : String(v);
}

/** First line of a text, shortened. */
function oneLine(s, max = 140) {
  const t = String(s || '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

// ---------------------------------------------------------------------------
// Lookups used by the other views
// ---------------------------------------------------------------------------

/** XDF map / curve / value whose values start at `offset`, or null. */
export function xdfEntryAt(offset) {
  return xdf?.byOffset.get(offset) || null;
}

/**
 * Scaling of an XDF conversion. One HexRegius cannot apply (`physical`
 * false) gives raw values, labelled "raw": never converted with a guess.
 * A conversion that is not linear comes as a program (evalProgram in
 * utils.js): shown, but it cannot be inverted to type values.
 */
function scalingDef(s) {
  if (!s || s.physical === false) return { factor: 1, add: 0, unit: 'raw', decimals: 0, rawOnly: true };
  const d = { factor: s.factor || 1, add: s.add || 0, unit: s.unit || '', decimals: s.decimals ?? 0 };
  if (Array.isArray(s.program)) d.program = s.program;
  if (s.hex) d.hex = true;
  return d;
}

/** Scaling of an axis, with its labels when the XDF writes them out. */
function axisDef(ax) {
  if (!ax) return null;
  const d = { name: ax.name || '', ...scalingDef(ax.scaling) };
  if (ax.labels?.length) d.labels = ax.labels;
  return d;
}

function entryDef(e) {
  const d = { name: e.name, ...scalingDef(e.scaling), fromXdf: true };
  const x = axisDef(e.col_axis);
  const y = axisDef(e.row_axis);
  if (x) d.x = x;
  if (y) d.y = y;
  return d;
}

/** Definition (name, scaling, axes) the XDF gives at `offset`, or null. */
export function xdfDefAt(offset) {
  const e = xdfEntryAt(offset);
  return e ? entryDef(e) : null;
}

/**
 * XDF of the loaded file for a project: its path, and its text when it was
 * small enough to be kept (the project then opens without the XDF file).
 */
export function xdfSource() {
  if (!xdf) return null;
  return { path: xdf.path, name: xdf.name, text: xdf.text };
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

function remember() {
  if (!storageKeys) return;
  try {
    const value = xdf?.path ? JSON.stringify({ updated: Date.now(), path: xdf.path }) : null;
    for (const key of storageKeys) {
      if (value) localStorage.setItem(key, value);
      else localStorage.removeItem(key);
    }
  } catch {
    /* storage unavailable */
  }
}

function refreshViews() {
  renderXdfList();
  renderMapCards();
  render3DMap();
}

function resetFilters() {
  statusFilter = 'all';
  openCats.clear();
  activeIndex = -1;
}

/** Status bar text of an import. */
function summary(r, name) {
  const c = r.counts;
  const maps = r.entries.filter((e) => isShown(e) && e.kind === 'MAP').length;
  const parts = [`${c.ok + c.partial} of ${r.entries.length} item(s) usable (${maps} map(s)), read only`];
  const skipped = c.unsupported + c.incompatible + c.invalid;
  if (skipped) parts.push(`${skipped} not shown (see the XDF panel)`);
  const v = VERDICT[r.compat.verdict] || VERDICT.unknown;
  if (r.compat.verdict !== 'good') parts.push(`${v.icon} ${v.text}`);
  return `XDF ${name}: ${parts.join(' — ')}`;
}

/**
 * Imports an XDF for the loaded file. source: { path } (file chosen), or
 * { path, text } (project: the text kept in it, the path only names it).
 * quiet: no status message on success (automatic reload).
 */
export async function importXdf(source, quiet = false) {
  if (!state.activeBytes.length || !source) return false;
  const path = typeof source.path === 'string' && source.path ? source.path : null;
  const text = typeof source.text === 'string' && source.text ? source.text : null;
  if (!path && !text) return false;
  const name = path ? nameOf(path) : oneLine(source.name, 80) || 'XDF';
  const gen = ++generation;
  if (!quiet) setStatus(`Reading ${name}…`, 'busy');
  try {
    // Values read at import (axes linked to other tables, equation
    // variables, the compatibility check) come from the edited buffer.
    await pushBufferToRust();
    const r = await invoke('cmd_import_xdf', { path, text });
    if (gen !== generation) return false;
    const byOffset = new Map();
    r.entries.forEach((e, i) => {
      e._i = i;
      const cats = e.categories.map((c) => r.categories[c] || '').join('\n');
      const where = [e.address !== null ? fmtAddr(e.address) : '', Number.isInteger(e.offset) ? fmtHex(e.offset) : ''].join('\n');
      e._search = `${e.name}\n${e.description}\n${cats}\n${where}`.toLowerCase();
      if (!isShown(e)) return;
      const prev = byOffset.get(e.offset);
      if (!prev || KIND_RANK[e.kind] < KIND_RANK[prev.kind]) byOffset.set(e.offset, e);
    });
    const kept = r.text ?? null;
    delete r.text;
    xdf = { path, name, text: kept, r, byOffset, groups: [], none: [] };
    resetFilters();
    remember();
    refreshViews();
    const usable = r.counts.ok + r.counts.partial;
    const verdict = r.compat.verdict;
    if (!quiet || !usable || verdict === 'bad' || verdict === 'doubtful') {
      setStatus(summary(r, name), !usable || verdict === 'bad' ? 'error' : verdict === 'doubtful' ? 'idle' : 'ready');
    }
    return true;
  } catch (err) {
    if (gen === generation) setStatus(`XDF not imported: ${err}`, 'error');
    return false;
  }
}

/** File opened: forgets the previous XDF, re-imports the one remembered for this file. */
export function loadXdfForFile(path, bytes) {
  generation++;
  xdf = null;
  resetFilters();
  storageKeys = fileStorageKeys(PREFIX, path, bytes);
  renderXdfList();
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
  if (typeof saved?.path === 'string') importXdf({ path: saved.path }, true);
}

function clearXdf() {
  generation++;
  xdf = null;
  resetFilters();
  remember();
  refreshViews();
  setStatus('XDF removed for this file (the BIN is unchanged)', 'idle');
}

// ---------------------------------------------------------------------------
// Opening an item
// ---------------------------------------------------------------------------

/** Value of the "Format" list for an item's values. */
function formatValue(e) {
  return e.format === '8-bit' ? '8-bit' : `${e.format} ${e.big_endian ? 'HiLo' : 'LoHi'}`;
}

/** Raw value of a one-value item in the edited buffer (signed as the XDF says), or null. */
function rawValue(e) {
  const v = readSampleValue(state.activeBytes, e.offset, e.format, e.big_endian ? 'HiLo' : 'LoHi');
  if (v === null) return null;
  return e.signed && e.format !== 'float' ? toSigned(v, stepOf(e.format) * 8) : v;
}

/** "12.5 °C (raw 1234)" for a value item. */
function valueText(e) {
  const raw = rawValue(e);
  if (raw === null) return 'no number here';
  const d = entryDef(e);
  if (d.rawOnly) return `raw ${raw} (conversion not supported: ${e.scaling.unsupported || 'raw values'})`;
  const unit = d.unit ? ` ${d.unit}` : '';
  return `${fmtPhys(toPhys(raw, d), d)}${unit} (raw ${raw})`;
}

/** "set" / "clear" for a flag item. */
function flagText(e) {
  const v = readSampleValue(state.activeBytes, e.offset, e.format, e.big_endian ? 'HiLo' : 'LoHi');
  if (v === null || !Number.isSafeInteger(e.mask)) return 'no value here';
  // Masks and values fit 32 bits (8 / 16 / 32-bit flags): exact as BigInt.
  const on = (BigInt(v) & BigInt(e.mask)) !== 0n;
  return `${on ? 'set' : 'clear'} (bits ${fmtAddr(e.mask)} of ${fmtAddr(v)})`;
}

function openEntry(e) {
  const at = Number.isInteger(e.offset) ? e.offset : null;
  const note = e.notes.length ? ` — ${e.notes[0]}` : '';
  const desc = e.description ? ` — ${oneLine(e.description)}` : '';
  if (at === null) {
    setStatus(`${e.name}: not placed in this BIN${note}`, 'idle');
    return;
  }
  setCursorOffset(at, true);
  state.view2d.startOffset = Math.max(0, at - 16);
  render2DView();
  if (isShown(e) && e.kind !== 'VALUE') {
    const fmtEl = document.getElementById('bit-mode');
    if (fmtEl) fmtEl.value = formatValue(e);
    state.view3d = {
      offset: at,
      length: e.cols * e.rows * stepOf(e.format),
      cols: e.cols,
      rows: e.rows,
      label: 'XDF',
    };
    const colsEl = document.getElementById('cols-input');
    if (colsEl) colsEl.value = String(e.cols);
    ensurePaneVisible('pane-3d');
    render3DMap();
    setStatus(`${e.name} (${e.rows}×${e.cols}) at ${fmtHex(at)} — XDF, read only${desc}`, 'ready');
    return;
  }
  ensurePaneVisible('pane-hex');
  if (isShown(e)) setStatus(`${e.name} = ${valueText(e)} at ${fmtHex(at)}${desc}`, 'ready');
  else if (isUsable(e) && e.kind === 'FLAG') setStatus(`${e.name}: ${flagText(e)} at ${fmtHex(at)}${desc}`, 'ready');
  else setStatus(`${e.name} at ${fmtHex(at)}: ${STATUS_TEXT[e.status] || e.status}${note}`, 'idle');
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

const emptyHtml = (text) => `<div class="empty-state compact"><span class="empty-sub">${text}</span></div>`;

/** Import report: the XDF, whether it fits this BIN, items by status (chips filter the list). */
function renderReport() {
  if (!reportEl) return;
  reportEl.classList.toggle('hidden', !xdf);
  if (!xdf) {
    reportEl.innerHTML = '';
    return;
  }
  const r = xdf.r;
  const v = VERDICT[r.compat.verdict] || VERDICT.unknown;
  const info = [
    oneLine(r.description, 400),
    r.author && `Author: ${r.author}`,
    r.file_version && `Version: ${r.file_version}`,
    `Base offset: ${r.base_subtract ? '−' : '+'}${fmtAddr(r.base_offset)}`,
    r.region_size !== null ? `Made for a BIN of ${fmtAddr(r.region_size)} bytes (this one: ${fmtAddr(r.bin_size)})` : '',
    r.ignored ? `${r.ignored} element(s) that are not XDF items ignored` : '',
    xdf.path ? `File: ${xdf.path}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  const verdictTip =
    `Judged on the axes read from this BIN (${r.compat.axes_ordered} of ${r.compat.axes_checked} in order) and on where the items fall. ` +
    'Addresses inside the file alone do not prove that an XDF describes this software.';
  const c = r.counts;
  const chips = ['ok', 'partial', 'unsupported', 'incompatible', 'invalid']
    .filter((s) => c[s] > 0)
    .map(
      (s) =>
        `<button type="button" class="xdf-chip ${s}${statusFilter === s ? ' active' : ''}" data-status="${s}" title="${escapeHtml(STATUS_TIP[s])} — click to list them">${c[s].toLocaleString('en-US')} ${STATUS_TEXT[s]}</button>`
    )
    .join('');
  reportEl.innerHTML =
    `<div class="xdf-title" title="${escapeHtml(info)}">${escapeHtml(oneLine(r.title, 120) || xdf.name)} <span class="muted">· XDF ${escapeHtml(r.version)}</span></div>` +
    `<div class="xdf-verdict ${v.cls}" title="${escapeHtml(verdictTip)}">${v.icon} ${v.text}</div>` +
    r.compat.notes.map((n) => `<div class="xdf-note">${escapeHtml(n)}</div>`).join('') +
    `<div class="xdf-chips">${chips}</div>`;
}

function cardHtml(e) {
  const dims = e.kind === 'MAP' ? `${e.rows}×${e.cols}` : e.kind === 'CURVE' ? `${e.cols} pts` : KIND_TEXT[e.kind] || '';
  const raw = e.scaling.physical === false;
  const unitText = SHOWN_KINDS.has(e.kind) ? (raw ? 'raw' : e.scaling.unit) : '';
  const unit = unitText ? ` · ${escapeHtml(unitText)}` : '';
  const where = Number.isInteger(e.offset)
    ? `<span class="cyan">${fmtHex(e.offset)}</span>`
    : e.address !== null
      ? `<span class="muted">${fmtAddr(e.address)}</span>`
      : '';
  const mark = e.status === 'ok' ? '' : `<span class="xdf-st ${e.status}">${STATUS_TEXT[e.status] || e.status}</span> `;
  const tip = [
    e.description,
    ...e.notes,
    e.address !== null ? `XDF address ${fmtAddr(e.address)}` : '',
    e.scaling.equation ? `Equation: ${e.scaling.equation}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  return `<div class="map-card xdf-card ${e.status}${e._i === activeIndex ? ' active' : ''}" data-i="${e._i}" title="${escapeHtml(tip)}">
    <div class="map-card-top"><span class="map-name">${escapeHtml(e.name)}</span><span class="amber">${dims}</span></div>
    <div class="map-card-sub"><span class="muted">${escapeHtml(oneLine(e.description) || KIND_TEXT[e.kind] || '')}</span><span>${mark}${where}${unit}</span></div>
  </div>`;
}

function cardsHtml(items) {
  const shown = items.slice(0, MAX_SHOWN);
  return (
    shown.map(cardHtml).join('') +
    (items.length > MAX_SHOWN ? emptyHtml(`${(items.length - MAX_SHOWN).toLocaleString('en-US')} more: refine the search.`) : '')
  );
}

/** Items of an unfolded category, rendered when it is first opened. */
function fillCategory(details) {
  if (!xdf || details.dataset.filled) return;
  const c = Number(details.dataset.cat);
  const items = c === -1 ? xdf.none : xdf.groups[c] || [];
  const box = details.querySelector('.xdf-cat-items');
  if (box) box.innerHTML = cardsHtml(items);
  details.dataset.filled = '1';
}

function categoryHtml(c, name, count) {
  return `<details class="xdf-cat" data-cat="${c}"${openCats.has(c) ? ' open' : ''}>
    <summary><span class="xdf-cat-name">${escapeHtml(name)}</span><span class="muted">${count.toLocaleString('en-US')}</span></summary>
    <div class="xdf-cat-items"></div>
  </details>`;
}

function renderXdfList() {
  const count = document.getElementById('xdf-count');
  if (count) count.textContent = xdf ? String(xdf.r.counts.ok + xdf.r.counts.partial) : '0';
  document.getElementById('btn-xdf-clear')?.classList.toggle('hidden', !xdf);
  searchEl?.classList.toggle('hidden', !xdf);
  kindGroup?.classList.toggle('hidden', !xdf);
  const src = document.getElementById('xdf-source');
  if (src) {
    src.textContent = xdf ? xdf.name : '';
    src.title = xdf ? xdf.path || xdf.name : ''; // full path: the name may be cut
  }
  renderReport();
  if (!listEl) return;
  if (!xdf) {
    listEl.innerHTML = emptyHtml(
      state.activeBytes.length
        ? 'Import the XDF (TunerPro definition) of this software to get the names, scalings and axes of its maps. XDF maps are shown read only: an import never changes the BIN.'
        : 'Open a BIN first, then import its XDF file.'
    );
    return;
  }
  const q = (searchEl?.value || '').trim().toLowerCase();
  const found = xdf.r.entries.filter((e) => (statusFilter === 'all' || e.status === statusFilter) && (!q || e._search.includes(q)));
  // Counts of each kind among the results, then the kind filter.
  const counts = { all: found.length, MAP: 0, CURVE: 0, VALUE: 0, other: 0 };
  for (const e of found) counts[kindKey(e)]++;
  kindGroup?.querySelectorAll('[data-count]').forEach((el) => {
    el.textContent = counts[el.dataset.count].toLocaleString('en-US');
  });
  const hits = kindFilter === 'all' ? found : found.filter((e) => kindKey(e) === kindFilter);
  if (!hits.length) {
    listEl.innerHTML = emptyHtml('No XDF item matches.');
    return;
  }
  // A search, a status chosen in the report, or an XDF without categories:
  // one list. Otherwise the items by category (an item can be in several).
  if (q || statusFilter !== 'all' || !xdf.r.categories.length) {
    listEl.innerHTML = cardsHtml(hits);
    return;
  }
  const groups = xdf.r.categories.map(() => []);
  const none = [];
  for (const e of hits) {
    let placed = false;
    for (const c of e.categories) {
      if (!groups[c]) continue;
      groups[c].push(e);
      placed = true;
    }
    if (!placed) none.push(e);
  }
  xdf.groups = groups;
  xdf.none = none;
  const html = [];
  groups.forEach((items, c) => {
    if (items.length) html.push(categoryHtml(c, xdf.r.categories[c], items.length));
  });
  if (none.length) html.push(categoryHtml(-1, 'Uncategorized', none.length));
  listEl.innerHTML = html.join('');
  listEl.querySelectorAll('details.xdf-cat[open]').forEach(fillCategory);
}

document.getElementById('btn-xdf-import')?.addEventListener('click', async () => {
  if (!state.activeBytes.length) return;
  try {
    const path = await open({
      multiple: false,
      title: 'XDF definition of this BIN (TunerPro)',
      filters: [
        { name: 'XDF (TunerPro definition)', extensions: ['xdf', 'XDF'] },
        { name: 'All files', extensions: ['*'] },
      ],
    });
    if (typeof path !== 'string') return;
    if (searchEl) searchEl.value = '';
    await importXdf({ path });
  } catch (err) {
    setStatus(`Dialog error: ${err}`, 'error');
  }
});

document.getElementById('btn-xdf-clear')?.addEventListener('click', clearXdf);
searchEl?.addEventListener('input', renderXdfList);
kindGroup?.querySelectorAll('.seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    kindFilter = btn.dataset.kind;
    kindGroup.querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
    renderXdfList();
  });
});

// Report chips: list the items of one status (click again: all of them).
reportEl?.addEventListener('click', (ev) => {
  const chip = ev.target.closest('.xdf-chip[data-status]');
  if (!chip) return;
  statusFilter = statusFilter === chip.dataset.status ? 'all' : chip.dataset.status;
  renderXdfList();
});

listEl?.addEventListener('click', (ev) => {
  const card = ev.target.closest('.xdf-card[data-i]');
  if (!card || !xdf) return;
  const e = xdf.r.entries[Number(card.dataset.i)];
  if (!e) return;
  activeIndex = e._i;
  // The same item can be listed in several categories.
  listEl.querySelectorAll('.xdf-card.active').forEach((el) => el.classList.remove('active'));
  listEl.querySelectorAll(`.xdf-card[data-i="${e._i}"]`).forEach((el) => el.classList.add('active'));
  openEntry(e);
});

// "toggle" does not bubble: caught on the way down.
listEl?.addEventListener(
  'toggle',
  (ev) => {
    const d = ev.target;
    if (!(d instanceof HTMLDetailsElement) || !d.classList.contains('xdf-cat')) return;
    const c = Number(d.dataset.cat);
    if (d.open) {
      openCats.add(c);
      fillCategory(d);
    } else openCats.delete(c);
  },
  true
);

renderXdfList();
