// Map definitions: name, factor, offset, unit and decimals of a zone, saved per
// file (same keys as the bookmarks: File 1 path, then content fingerprint).
//
// Real value = raw × factor + offset. Used by the map table, the 3D view and
// the map cards. Definitions are keyed by the zone's start offset, so they
// work for detected maps and for any zone shown with "Cursor".

import { state } from './state.js';
import { fmtHex, setStatus } from './utils.js';
import { fileStorageKeys } from './bookmarks.js';
import { renderMapCards } from './explorer.js';
import { render3DMap } from './view3d.js';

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

let defs = {};
let storageKeys = null;

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

function sanitize(d) {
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

/** Definition of the zone starting at `offset`, or null. */
export function getMapDef(offset) {
  return defs[String(offset)] || null;
}

export function toPhys(raw, def) {
  return def ? raw * def.factor + def.add : raw;
}

export function toRaw(phys, def) {
  return def ? (phys - def.add) / def.factor : phys;
}

/** Real value as text, with the definition's decimals. */
export function fmtPhys(v, def) {
  if (v === null || !Number.isFinite(v)) return '—';
  if (!def) return String(Math.round(v));
  return v.toFixed(def.decimals);
}

/** "Name (unit)" of a definition, or ''. */
export function defTitle(def) {
  if (!def) return '';
  const unit = def.unit ? ` (${def.unit})` : '';
  return `${def.name || 'Unnamed map'}${unit}`;
}

// ---------------------------------------------------------------------------
// Popover
// ---------------------------------------------------------------------------

const pop = document.getElementById('pop-mapdef');
const btn = document.getElementById('btn-map-define');
const field = (id) => document.getElementById(id);

const presetEl = field('mapdef-preset');
if (presetEl) {
  presetEl.innerHTML =
    '<option value="">Custom</option>' + PRESETS.map((p) => `<option value="${p.id}">${p.label}</option>`).join('');
}

/** Preset matching the scaling, or '' (custom). */
function presetFor(d) {
  const p = PRESETS.find((x) => x.factor === d.factor && x.add === d.add && x.unit === d.unit);
  return p ? p.id : '';
}

function fillForm() {
  const off = state.view3d.offset;
  const d = getMapDef(off) || PRESETS[0];
  field('mapdef-offset').textContent = fmtHex(off);
  field('mapdef-name').value = d.name || '';
  field('mapdef-factor').value = String(d.factor);
  field('mapdef-add').value = String(d.add);
  field('mapdef-unit').value = d.unit;
  field('mapdef-dec').value = String(d.decimals);
  presetEl.value = presetFor(d);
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

presetEl?.addEventListener('change', () => {
  const p = PRESETS.find((x) => x.id === presetEl.value);
  if (!p) return;
  field('mapdef-factor').value = String(p.factor);
  field('mapdef-add').value = String(p.add);
  field('mapdef-unit').value = p.unit;
  field('mapdef-dec').value = String(p.decimals);
});

// Editing the scaling by hand: the preset becomes "Custom".
['mapdef-factor', 'mapdef-add', 'mapdef-unit'].forEach((id) =>
  field(id)?.addEventListener('input', () => {
    presetEl.value = presetFor(
      sanitize({
        factor: field('mapdef-factor').value.replace(',', '.'),
        add: field('mapdef-add').value.replace(',', '.'),
        unit: field('mapdef-unit').value,
      })
    );
  })
);

function saveForm() {
  const off = state.view3d.offset;
  const factorText = field('mapdef-factor').value.trim().replace(',', '.');
  const factor = Number(factorText);
  if (!Number.isFinite(factor) || factor === 0) {
    setStatus('Map definition: the factor must be a number other than 0', 'error');
    field('mapdef-factor').focus();
    return;
  }
  defs[String(off)] = sanitize({
    name: field('mapdef-name').value.trim(),
    factor,
    add: field('mapdef-add').value.trim().replace(',', '.') || 0,
    unit: field('mapdef-unit').value.trim(),
    decimals: field('mapdef-dec').value,
  });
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
