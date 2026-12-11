// Map definitions: name, factor, offset, unit and decimals of a zone, saved per
// file (same keys as the bookmarks: File 1 path, then content fingerprint).
//
// Real value = raw × factor + offset. Used by the map table, the 3D view and
// the map cards. Definitions are keyed by the zone's start offset, so they
// work for detected maps and for any zone shown with "Cursor". Without one of
// the user, the A2L's or the XDF's definition is used (getMapDef); an XDF may
// also give a conversion that is not linear (`program`, shown only) and axis
// labels.

import { state } from './state.js';
import { evalProgram, fmtHex, setStatus } from './utils.js';
import { fileStorageKeys } from './bookmarks.js';
import { renderMapCards } from './explorer.js';
import { render3DMap } from './view3d.js';
import { zoneAxes } from './map-table.js';
import { a2lDefAt, a2lEntryAt } from './a2l.js';
import { xdfDefAt, xdfEntryAt } from './xdf.js';

const DEFS_PREFIX = 'hexregius.mapdefs.';
const DEFS_MAX_FILES = 300;

/**
 * Common Bosch scalings (EDC16 / EDC17 / MED17). Starting points only: the
 * right scaling depends on the ECU and the software.
 */
export const PRESETS = [
  { id: 'raw', label: 'Raw (no scaling)', factor: 1, add: 0, unit: '', decimals: 0 },
  { id: 'torque', label: 'Torque — Nm (×0.1)', factor: 0.1, add: 0, unit: 'Nm', decimals: 1 },
  { id: 'iq', label: 'Injection quantity — mg/st (×0.01)', factor: 0.01, add: 0, unit: 'mg/st', decimals: 2 },
  { id: 'soi', label: 'Injection timing — °CRK (×0.023437)', factor: 0.0234375, add: 0, unit: '°', decimals: 2 },
  { id: 'rail', label: 'Rail pressure — bar (×0.1)', factor: 0.1, add: 0, unit: 'bar', decimals: 1 },
  { id: 'boost', label: 'Boost pressure — hPa (×1)', factor: 1, add: 0, unit: 'hPa', decimals: 0 },
  { id: 'ign', label: 'Ignition advance — ° (×0.75)', factor: 0.75, add: 0, unit: '°', decimals: 2 },
  { id: 'load', label: 'Relative load — % (×0.023437)', factor: 0.0234375, add: 0, unit: '%', decimals: 2 },
  { id: 'lambda', label: 'Lambda — λ (×1/4096)', factor: 1 / 4096, add: 0, unit: 'λ', decimals: 3 },
  { id: 'temp', label: 'Temperature — °C (0.1 K)', factor: 0.1, add: -273.1, unit: '°C', decimals: 1 },
  { id: 'pct', label: 'Percentage — % (×0.01)', factor: 0.01, add: 0, unit: '%', decimals: 2 },
  { id: 'rpm', label: 'Engine speed — rpm (×1)', factor: 1, add: 0, unit: 'rpm', decimals: 0 },
];

/**
 * Display of a float zone without a definition: values as they are, with
 * 3 decimals (integers are shown rounded otherwise).
 */
export const FLOAT_DISPLAY = Object.freeze({ name: '', factor: 1, add: 0, unit: '', decimals: 3 });

let defs = {};
let storageKeys = null;

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

/** Name and scaling (factor / offset / unit / decimals) of a map or an axis. */
function sanitizeScaling(d) {
  const factor = Number(d?.factor);
  const add = Number(d?.add);
  const decimals = Math.round(Number(d?.decimals));
  return {
    name: String(d?.name ?? '').slice(0, 80),
    factor: Number.isFinite(factor) && factor !== 0 ? factor : 1,
    add: Number.isFinite(add) ? add : 0,
    unit: String(d?.unit ?? '').slice(0, 16),
    decimals: Number.isFinite(decimals) ? Math.max(0, Math.min(6, decimals)) : 0,
  };
}

/** Axis scaling, or null when it changes nothing (raw breakpoints). */
function sanitizeAxis(d) {
  if (!d || typeof d !== 'object') return null;
  const a = sanitizeScaling(d);
  return a.name || a.unit || a.factor !== 1 || a.add !== 0 || a.decimals !== 0 ? a : null;
}

/** Map definition; `x` / `y`: scaling of the column / row axis (optional). */
function sanitize(d) {
  const def = sanitizeScaling(d);
  const x = sanitizeAxis(d?.x);
  const y = sanitizeAxis(d?.y);
  if (x) def.x = x;
  if (y) def.y = y;
  return def;
}

export function loadMapDefsForFile(path, bytes) {
  storageKeys = fileStorageKeys(DEFS_PREFIX, path, bytes);
  defs = {};
  try {
    for (const key of storageKeys) {
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const saved = JSON.parse(raw)?.defs;
      if (saved && typeof saved === 'object') {
        for (const [off, d] of Object.entries(saved)) {
          if (Number(off) >= 0 && Number(off) < bytes.length) defs[off] = sanitize(d);
        }
        break;
      }
    }
  } catch (err) {
    console.warn('Map definitions could not be loaded:', err);
  }
  refreshDefineButton();
}

function saveDefs() {
  if (!storageKeys) return;
  try {
    const value = JSON.stringify({ updated: Date.now(), defs });
    const empty = Object.keys(defs).length === 0;
    for (const key of storageKeys) {
      if (empty) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    }
    pruneOldDefs();
  } catch (err) {
    setStatus(`Map definitions could not be saved: ${err}`, 'error');
  }
}

/** Keeps at most DEFS_MAX_FILES files (the oldest are forgotten). */
function pruneOldDefs() {
  const entries = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith(DEFS_PREFIX)) continue;
    let updated = 0;
    try {
      updated = JSON.parse(localStorage.getItem(key))?.updated || 0;
    } catch {
      /* unreadable entry: removed first */
    }
    entries.push({ key, updated });
  }
  if (entries.length <= DEFS_MAX_FILES * 2) return;
  entries.sort((a, b) => a.updated - b.updated);
  entries.slice(0, entries.length - DEFS_MAX_FILES * 2).forEach((e) => localStorage.removeItem(e.key));
}

// ---------------------------------------------------------------------------
// Conversions
// ---------------------------------------------------------------------------

/**
 * Item an imported file describes at `offset` (the A2L's, else the XDF's):
 * its shape, format, signedness and axes. null when there is none.
 */
export function importedEntryAt(offset) {
  return a2lEntryAt(offset) || xdfEntryAt(offset);
}

/** Definition of the zone starting at `offset` (the user's, else the A2L's, else the XDF's), or null. */
export function getMapDef(offset) {
  // The user's definition wins over the imported ones, the A2L over the XDF.
  return defs[String(offset)] || a2lDefAt(offset) || xdfDefAt(offset);
}

export function toPhys(raw, def) {
  if (!def) return raw;
  // XDF equation that is not linear: evaluated (NaN when it cannot be).
  return def.program ? evalProgram(def.program, raw) : raw * def.factor + def.add;
}

/** Raw value of a real value: NaN when the conversion cannot be inverted (XDF program). */
export function toRaw(phys, def) {
  if (!def) return phys;
  return def.program ? NaN : (phys - def.add) / def.factor;
}

/** Real value as text, with the definition's decimals (or in hex: XDF output type). */
export function fmtPhys(v, def) {
  if (v === null || !Number.isFinite(v)) return '—';
  if (!def) return String(Math.round(v));
  if (def.hex) {
    const n = Math.round(v);
    return `${n < 0 ? '-' : ''}0x${Math.abs(n).toString(16).toUpperCase()}`;
  }
  return v.toFixed(def.decimals);
}

/** "Name (unit)" of a definition, or ''. */
export function defTitle(def) {
  if (!def) return '';
  const unit = def.unit ? ` (${def.unit})` : '';
  return `${def.name || 'Unnamed map'}${unit}`;
}

/**
 * Breakpoint `index` of an axis as text: the label the XDF writes for it,
 * else the real value when the axis has a scaling. Plain text (labels come
 * from the file): escape it before putting it in HTML.
 */
export function fmtAxis(raw, axisDef, index) {
  const label = axisDef?.labels?.[index];
  if (typeof label === 'string') return label;
  return fmtPhys(toPhys(raw, axisDef), axisDef);
}

/** Short label of an axis: its unit, else its name, else `fallback`. */
export function axisLabel(axisDef, fallback) {
  return axisDef?.unit || axisDef?.name || fallback;
}

// ---------------------------------------------------------------------------
// Popover
// ---------------------------------------------------------------------------

const pop = document.getElementById('pop-mapdef');
const btn = document.getElementById('btn-map-define');
const field = (id) => document.getElementById(id);

const PRESET_OPTIONS =
  '<option value="">Custom</option>' + PRESETS.map((p) => `<option value="${p.id}">${p.label}</option>`).join('');

/**
 * Axis sections (X = columns, Y = rows): same fields as the map, ids
 * "mapdef-x-…" / "mapdef-y-…". Shown only when the zone has axes.
 */
const axesBox = field('mapdef-axes');
if (axesBox) {
  axesBox.innerHTML = [
    ['x', 'X axis (columns)', 'e.g. Engine speed'],
    ['y', 'Y axis (rows)', 'e.g. Injection quantity'],
  ]
    .map(
      ([k, title, example]) => `
    <details class="mapdef-axis" id="mapdef-${k}-box">
      <summary>${title} <span class="muted" id="mapdef-${k}-sum"></span></summary>
      <div class="mapdef-grid">
        <label for="mapdef-${k}-name">Name</label>
        <input type="text" id="mapdef-${k}-name" class="field" maxlength="80" placeholder="${example}" />
        <label for="mapdef-${k}-preset">Preset</label>
        <select id="mapdef-${k}-preset" class="field"></select>
        <label for="mapdef-${k}-factor">Factor</label>
        <input type="text" id="mapdef-${k}-factor" class="field" value="1" />
        <label for="mapdef-${k}-add">Offset</label>
        <input type="text" id="mapdef-${k}-add" class="field" value="0" />
        <label for="mapdef-${k}-unit">Unit</label>
        <input type="text" id="mapdef-${k}-unit" class="field" maxlength="16" placeholder="rpm, mg/st, hPa…" />
        <label for="mapdef-${k}-dec">Decimals</label>
        <input type="number" id="mapdef-${k}-dec" class="field" min="0" max="6" value="0" />
      </div>
    </details>`
    )
    .join('');
}

/** Field prefixes: the map itself, then its two axes. */
const SCALINGS = ['mapdef-', 'mapdef-x-', 'mapdef-y-'];
const fieldOf = (prefix, name) => field(prefix + name);

for (const prefix of SCALINGS) {
  const presetEl = fieldOf(prefix, 'preset');
  if (!presetEl) continue;
  presetEl.innerHTML = PRESET_OPTIONS;
  presetEl.addEventListener('change', () => {
    const p = PRESETS.find((x) => x.id === presetEl.value);
    if (!p) return;
    fieldOf(prefix, 'factor').value = String(p.factor);
    fieldOf(prefix, 'add').value = String(p.add);
    fieldOf(prefix, 'unit').value = p.unit;
    fieldOf(prefix, 'dec').value = String(p.decimals);
  });
  // Editing the scaling by hand: the preset becomes "Custom".
  ['factor', 'add', 'unit'].forEach((name) =>
    fieldOf(prefix, name)?.addEventListener('input', () => {
      presetEl.value = presetFor(readScaling(prefix));
    })
  );
}

/** Preset matching the scaling, or '' (custom). */
function presetFor(d) {
  const p = PRESETS.find((x) => x.factor === d.factor && x.add === d.add && x.unit === d.unit);
  return p ? p.id : '';
}

const num = (text) => String(text).trim().replace(',', '.');

/** Scaling typed in the fields with this prefix (factor 0 / invalid -> NaN). */
function readScaling(prefix) {
  return {
    name: fieldOf(prefix, 'name').value.trim(),
    factor: Number(num(fieldOf(prefix, 'factor').value)),
    add: Number(num(fieldOf(prefix, 'add').value) || 0),
    unit: fieldOf(prefix, 'unit').value.trim(),
    decimals: fieldOf(prefix, 'dec').value,
  };
}

function fillScaling(prefix, d) {
  const s = d || PRESETS[0];
  fieldOf(prefix, 'name').value = d?.name || '';
  fieldOf(prefix, 'factor').value = String(s.factor);
  fieldOf(prefix, 'add').value = String(s.add);
  fieldOf(prefix, 'unit').value = s.unit;
  fieldOf(prefix, 'dec').value = String(s.decimals);
  fieldOf(prefix, 'preset').value = presetFor(s);
}

/**
 * A scaling as the form can show it: an XDF conversion that is not linear
 * has no factor / offset, the form starts from raw values (never a factor
 * that would show other values than the XDF's).
 */
const editable = (s) => (s?.program ? { ...s, factor: 1, add: 0, unit: '', decimals: 0 } : s);

function fillForm() {
  const off = state.view3d.offset;
  const d = getMapDef(off);
  field('mapdef-offset').textContent = fmtHex(off);
  fillScaling('mapdef-', editable(d));
  // Axis sections: only for the axes found in the map header.
  const axes = zoneAxes();
  for (const [k, axis] of [
    ['x', axes?.col],
    ['y', axes?.row],
  ]) {
    const box = field(`mapdef-${k}-box`);
    if (!box) continue;
    box.classList.toggle('hidden', !axis);
    fillScaling(`mapdef-${k}-`, editable(d?.[k]));
    box.open = !!d?.[k];
    const sum = field(`mapdef-${k}-sum`);
    if (sum && axis) sum.textContent = `${axis.length} pts · ${axis[0]}…${axis[axis.length - 1]} raw`;
  }
}

function closePopover() {
  pop?.classList.add('hidden');
  btn?.classList.remove('active');
}

/** Redraws everything that shows map values or names. */
function refreshViews() {
  refreshDefineButton();
  renderMapCards();
  render3DMap();
}

/** Button label: the zone's name when it has one. */
export function refreshDefineButton() {
  const label = document.getElementById('map-define-label');
  if (!label) return;
  const d = getMapDef(state.view3d.offset);
  label.textContent = d?.name || (d ? 'Defined' : 'Define');
  btn?.classList.toggle('has-def', !!d);
}

// The popover toggle is handled by layout.js; fill the form when it opens.
btn?.addEventListener('click', () => {
  if (!pop?.classList.contains('hidden')) {
    fillForm();
    setTimeout(() => field('mapdef-name')?.focus(), 0);
  }
});

function saveForm() {
  const off = state.view3d.offset;
  const read = {};
  for (const [key, prefix, what] of [
    ['map', 'mapdef-', 'the factor'],
    ['x', 'mapdef-x-', 'the X axis factor'],
    ['y', 'mapdef-y-', 'the Y axis factor'],
  ]) {
    // Hidden axis section (no axis with this layout): keeps what was saved.
    if (key !== 'map' && field(`mapdef-${key}-box`)?.classList.contains('hidden')) {
      read[key] = getMapDef(off)?.[key];
      continue;
    }
    const s = readScaling(prefix);
    if (!Number.isFinite(s.factor) || s.factor === 0) {
      setStatus(`Map definition: ${what} must be a number other than 0`, 'error');
      if (key !== 'map') field(`mapdef-${key}-box`).open = true;
      fieldOf(prefix, 'factor').focus();
      return;
    }
    read[key] = s;
  }
  defs[String(off)] = sanitize({ ...read.map, x: read.x, y: read.y });
  saveDefs();
  closePopover();
  refreshViews();
  setStatus(`Map ${fmtHex(off)} defined: ${defTitle(defs[String(off)])}`, 'ready');
}

field('btn-mapdef-save')?.addEventListener('click', saveForm);
field('btn-mapdef-clear')?.addEventListener('click', () => {
  const off = state.view3d.offset;
  delete defs[String(off)];
  saveDefs();
  closePopover();
  refreshViews();
  setStatus(`Map ${fmtHex(off)}: definition removed (raw values)`, 'ready');
});

pop?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.tagName === 'INPUT') {
    e.preventDefault();
    saveForm();
  }
});

// ---------------------------------------------------------------------------
// Projects (project.js)
// ---------------------------------------------------------------------------

/** Definitions of the loaded file, keyed by offset (copy). */
export function exportMapDefs() {
  return JSON.parse(JSON.stringify(defs));
}

/** Replaces the definitions of the loaded file (project opened). */
export function importMapDefs(saved) {
  if (!saved || typeof saved !== 'object') return;
  defs = {};
  for (const [off, d] of Object.entries(saved)) {
    if (Number(off) >= 0 && Number(off) < state.activeBytes.length) defs[off] = sanitize(d);
  }
  saveDefs();
  refreshViews();
}
