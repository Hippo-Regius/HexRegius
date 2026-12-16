// Extensions panel: .hxe files run by Rust (extensions.rs; format:
// extensions/README.md), the scan of a folder for the extensions that have
// changes for the open file (again at each file opened), and the creation
// of a patch extension from the comparison (ORI = File 1, MOD = File 2).
//
// An extension reads the edited buffer and answers with a list of proposed
// changes. Nothing is written until the user applies the ones they keep:
// a single undo step, refused if the bytes changed since the extension ran.

import { invoke } from '@tauri-apps/api/core';
import { ask, message, open, save } from '@tauri-apps/plugin-dialog';
import { state } from './state.js';
import { escapeHtml, fmtHex, hexToBytes, mapValueBytes, parseFormat, patchZones, pctChange, setStatus, staleChanges } from './utils.js';
import { pushBufferToRust } from './session.js';
import { ensurePaneVisible } from './layout.js';
import { setCursorOffset } from './hex-view.js';
import { editZone, writeByte } from './edits.js';
import { readSampleValue, render2DView } from './view2d.js';
import { render3DMap } from './view3d.js';
import { a2lItems } from './a2l.js';
import { xdfItems } from './xdf.js';
import { defTitle, getMapDef } from './map-defs.js';

const listEl = document.getElementById('ext-list');
const proposalEl = document.getElementById('ext-proposal');
const createEl = document.getElementById('ext-create');
const createBtn = document.getElementById('btn-ext-create');
const scanEl = document.getElementById('ext-scan');
const AUTHOR_KEY = 'hexregius.extensionAuthor';
const FOLDER_KEY = 'hexregius.extensionFolder';

/** Installed extensions: { id, manifest, error } (manifest null = not accepted). */
let installed = [];
/** Proposal shown: { result, loadId, kept: Set of change indexes } or null. */
let proposal = null;
/** Identifier (installed) or path (folder scan) of the extension running, or null. */
let running = null;
/** Last folder scan: { folder, report, loadId } or null; `scanning` while one runs. */
let scanned = null;
let scanning = false;
/** ECU identification of File 1 (the ORI of a comparison), from the load. */
let oriEcu = null;
/** Creation form shown: { zones, kept: Set of zone indexes, fields, loadId } or null. */
let draft = null;

const plural = (n, word) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;

async function showError(title, err) {
  setStatus(`${title}: ${err}`, 'error');
  try {
    await message(String(err), { title, kind: 'error' });
  } catch {
    /* dialog unavailable: the status bar has the message */
  }
}

// ---------------------------------------------------------------------------
// Installed extensions
// ---------------------------------------------------------------------------

async function refresh() {
  try {
    installed = await invoke('cmd_list_extensions');
  } catch (err) {
    installed = [];
    setStatus(`Extensions: ${err}`, 'error');
  }
  renderInstalled();
}

function renderInstalled() {
  const count = document.getElementById('ext-count');
  if (count) count.textContent = String(installed.length);
  if (!listEl) return;
  if (!installed.length) {
    listEl.innerHTML = `<div class="empty-state compact"><span class="empty-sub">No extension installed. Install a .hxe file to add one.</span></div>`;
    return;
  }
  const hasFile = state.activeBytes.length > 0;
  listEl.innerHTML = installed
    .map(({ id, manifest: m, error }) => {
      const busy = running === id;
      const body = m
        ? `${m.description ? `<p class="drawer-hint">${escapeHtml(m.description)}</p>` : ''}${madeForText(m)}${m.author ? `<p class="drawer-hint">By ${escapeHtml(m.author)}</p>` : ''}`
        : `<p class="drawer-hint ext-warn">${escapeHtml(error)}</p>`;
      const run = m
        ? `<button type="button" class="btn btn-gradient" data-ext-run="${escapeHtml(id)}" ${!hasFile || running || scanning ? 'disabled' : ''}
             title="${hasFile ? 'Read the file and propose changes: nothing is written before you apply them' : 'Open a file first'}">${busy ? 'Running…' : 'Run'}</button>`
        : '';
      return `<div class="map-card ext-card">
        <div class="map-card-top"><span class="map-name">${escapeHtml(m?.name ?? id)}</span><span class="amber">${m ? `v${escapeHtml(m.version)}` : 'not usable'}</span></div>
        ${body}
        <div class="drawer-tools-row">${run}
          <button type="button" class="btn btn-ghost" data-ext-remove="${escapeHtml(id)}" ${running ? 'disabled' : ''}>Remove</button>
        </div>
      </div>`;
    })
    .join('');
}

/** "Patch for EDC17C46 · HW … · SW …" of a patch extension, as HTML. */
function madeForText(m) {
  if (m.kind !== 'patch') return '';
  const f = m.made_for || {};
  const parts = [f.type, f.hw && `HW ${f.hw}`, f.sw && `SW ${f.sw}`].filter(Boolean);
  return `<p class="drawer-hint">Patch${parts.length ? ` for ${escapeHtml(parts.join(' · '))}` : ''}</p>`;
}

async function install() {
  try {
    const path = await open({
      multiple: false,
      title: 'Extension to install',
      filters: [{ name: 'HexRegius extension', extensions: ['hxe'] }],
    });
    if (typeof path !== 'string') return;
    const m = await invoke('cmd_install_extension', { path });
    const before = installed.find((e) => e.id === m.id)?.manifest?.version;
    await refresh();
    renderScan();
    const replaced = before && before !== m.version ? ` (replaces v${before})` : '';
    setStatus(`Extension installed: ${m.name} v${m.version}${replaced}`, 'ready');
  } catch (err) {
    await showError('Extension not installed', err);
  }
}

async function remove(id) {
  const name = installed.find((e) => e.id === id)?.manifest?.name ?? id;
  try {
    const yes = await ask(`Remove the extension ${name}? Your files are not changed.`, { title: 'Extensions', kind: 'info' });
    if (!yes) return;
    await invoke('cmd_remove_extension', { id });
    if (proposal?.result.id === id) setProposal(null);
    await refresh();
    renderScan();
    setStatus(`Extension removed: ${name}`, 'idle');
  } catch (err) {
    await showError('Extension not removed', err);
  }
}

// ---------------------------------------------------------------------------
// Run and proposal
// ---------------------------------------------------------------------------

function run(id) {
  const name = installed.find((e) => e.id === id)?.manifest?.name ?? id;
  return runExtension(id, name, () => invoke('cmd_run_extension', { id }));
}

/** An extension found by the folder scan, run without installing it. */
function runFile(path) {
  const name = scanned?.report.results.find((r) => r.path === path)?.manifest?.name ?? path;
  return runExtension(path, name, () => invoke('cmd_run_extension_file', { path }));
}

async function runExtension(key, name, call) {
  if (running || scanning || state.analyzing || !state.activeBytes.length) return;
  const loadId = state.loadId;
  running = key;
  setProposal(null);
  setDraft(null);
  renderInstalled();
  renderScan();
  setStatus(`${name}: reading the file…`, 'busy');
  try {
    await pushBufferToRust();
    const result = await call();
    // Another file was opened meanwhile: this answer is not about it.
    if (state.loadId !== loadId) return;
    setProposal({ result, loadId, kept: new Set(result.changes.map((_, i) => i)) });
    setStatus(`${name}: ${plural(result.changes.length, 'change')} proposed`, 'ready');
  } catch (err) {
    if (state.loadId === loadId) await showError(name, err);
  } finally {
    running = null;
    renderInstalled();
    renderScan();
  }
}

function setProposal(p) {
  proposal = p;
  renderProposal();
}

/** Average change of the values of a proposed map ("+4.2 % on average"), or ''. */
function averageChange(c) {
  if (!c.map) return '';
  const { width, step, endian } = parseFormat(c.map.format);
  const before = hexToBytes(c.before);
  const after = hexToBytes(c.after);
  let sum = 0;
  let n = 0;
  for (let off = 0; off + step <= before.length; off += step) {
    const pct = pctChange(readSampleValue(before, off, width, endian), readSampleValue(after, off, width, endian));
    if (pct === null) continue;
    sum += pct;
    n++;
  }
  if (!n) return '';
  const avg = sum / n;
  return ` · ${avg > 0 ? '+' : ''}${avg.toFixed(1)} % on average`;
}

/** First bytes of a change, before and after. */
function bytesPreview(c) {
  const text = (hex) => hex.slice(0, 16).replace(/(..)(?=.)/g, '$1 ') + (hex.length > 16 ? ' …' : '');
  return `${text(c.before)} → ${text(c.after)}`;
}

function renderProposal() {
  if (!proposalEl) return;
  proposalEl.classList.toggle('hidden', !proposal);
  if (!proposal) {
    proposalEl.innerHTML = '';
    return;
  }
  const { result: r, kept } = proposal;
  const notes = r.warnings.map((w) => `<p class="drawer-hint ext-warn">⚠ ${escapeHtml(w)}</p>`).join('');
  const already = r.already ? `<p class="drawer-hint">${plural(r.already, 'change')} already in the file.</p>` : '';
  const cards = r.changes
    .map(
      (c, i) => `<div class="map-card ext-card" data-ext-change="${i}" title="Show these bytes in the file">
        <div class="map-card-top">
          <label class="check-row ext-check"><input type="checkbox" data-ext-keep="${i}" ${kept.has(i) ? 'checked' : ''} /><span class="map-name">${escapeHtml(c.name)}</span></label>
          <span class="cyan">${fmtHex(c.offset)}</span>
        </div>
        ${c.description ? `<p class="drawer-hint">${escapeHtml(c.description)}</p>` : ''}
        <p class="drawer-hint">${c.map ? `${c.map.rows}×${c.map.cols} · ` : ''}${plural(c.changed_bytes, 'byte')} changed${averageChange(c)}</p>
        <p class="drawer-hint ext-bytes">${bytesPreview(c)}</p>
      </div>`
    )
    .join('');
  proposalEl.innerHTML = `
    <div class="ext-title">${escapeHtml(r.name)} v${escapeHtml(r.version)}: ${r.changes.length ? 'proposed changes' : 'nothing to change'}</div>
    ${r.summary ? `<p class="drawer-hint">${escapeHtml(r.summary)}</p>` : ''}${notes}${already}
    <div class="drawer-tools-row">
      ${r.changes.length ? '<button type="button" class="btn btn-gradient" id="btn-ext-apply"></button>' : ''}
      <button type="button" class="btn btn-ghost" id="btn-ext-discard">${r.changes.length ? 'Discard' : 'Close'}</button>
    </div>
    ${cards}`;
  updateApplyButton();
}

function updateApplyButton() {
  const btn = document.getElementById('btn-ext-apply');
  if (!btn || !proposal) return;
  btn.textContent = `Apply ${plural(proposal.kept.size, 'change')}`;
  btn.disabled = proposal.kept.size === 0;
}

/** Shows where a change goes: the map in 3D / table, else the bytes in the Hex. */
function showChange(c) {
  setCursorOffset(c.offset, true);
  state.view2d.startOffset = Math.max(0, c.offset - 16);
  render2DView();
  if (!c.map) {
    ensurePaneVisible('pane-hex');
    return;
  }
  const fmtEl = document.getElementById('bit-mode');
  if (fmtEl) fmtEl.value = c.map.format;
  const colsEl = document.getElementById('cols-input');
  if (colsEl) colsEl.value = String(c.map.cols);
  state.view3d = {
    offset: c.offset,
    length: c.length,
    cols: c.map.cols,
    rows: c.map.rows,
    label: `${c.name} • ${c.map.rows}×${c.map.cols}`,
  };
  ensurePaneVisible('pane-3d');
  render3DMap();
}

async function apply() {
  if (!proposal || state.analyzing || proposal.loadId !== state.loadId) return;
  const { result, kept } = proposal;
  const changes = result.changes.filter((_, i) => kept.has(i));
  if (!changes.length) return;
  const stale = staleChanges(state.activeBytes, changes);
  if (stale.length) {
    const list = stale.slice(0, 8).map((c) => `${c.name} (${fmtHex(c.offset)})`).join(', ');
    await showError(
      'Changes not applied',
      `The file was edited there since ${result.name} read it: ${list}${stale.length > 8 ? '…' : ''}. Nothing was changed: run the extension again.`
    );
    return;
  }
  // One undo step for all of them (changes are sorted by offset).
  const last = changes[changes.length - 1];
  const bytes = editZone(changes[0].offset, last.offset + last.length, () => {
    for (const c of changes) hexToBytes(c.after).forEach((b, k) => writeByte(c.offset + k, b));
  });
  setProposal(null);
  setCursorOffset(changes[0].offset, true);
  render2DView();
  setStatus(`${result.name}: ${plural(changes.length, 'change')} applied (${plural(bytes, 'byte')}), not saved yet. Ctrl+Z undoes them.`, 'ready');
}

/** New file opened: the proposal and the form were about the previous one. */
export function resetExtensionsForFile(file1Ecu = null) {
  oriEcu = file1Ecu;
  setProposal(null);
  setDraft(null);
  renderInstalled();
  scanned = null;
  renderScan();
  scanWhenLoaded(state.loadId);
  if (createBtn) {
    const compare = !state.isSingleMode && state.activeBytes.length > 0;
    createBtn.disabled = !compare;
    createBtn.title = compare
      ? 'Make an extension that applies the changes File 1 (ORI) → File 2 (MOD) to other copies of this ORI'
      : 'Compare an ORI (File 1) with its MOD (File 2) first';
  }
}

// ---------------------------------------------------------------------------
// Folder scan: the extensions of a folder that have changes for the file
// ---------------------------------------------------------------------------

const folderName = (p) => String(p).split(/[\\/]/).filter(Boolean).pop() || String(p);

async function pickFolder() {
  try {
    const folder = await open({
      directory: true,
      multiple: false,
      title: 'Folder of extensions (.hxe) to try on the open file',
      defaultPath: localStorage.getItem(FOLDER_KEY) || undefined,
    });
    if (typeof folder !== 'string') return;
    localStorage.setItem(FOLDER_KEY, folder);
    scanned = null;
    if (state.activeBytes.length) await scanFolder();
    else {
      renderScan();
      setStatus(`Extensions folder: ${folderName(folder)}. Open a file to look for compatible extensions.`, 'idle');
    }
  } catch (err) {
    await showError('Extensions folder', err);
  }
}

/** File being opened: the scan waits for the end of the analysis. */
function scanWhenLoaded(loadId) {
  if (!localStorage.getItem(FOLDER_KEY) || !state.activeBytes.length) return;
  if (state.loadId !== loadId) return;
  if (state.analyzing || running || scanning) return void setTimeout(() => scanWhenLoaded(loadId), 250);
  void scanFolder({ quiet: true });
}

async function scanFolder({ quiet = false } = {}) {
  const folder = localStorage.getItem(FOLDER_KEY);
  if (!folder || scanning || running || state.analyzing || !state.activeBytes.length) return;
  const loadId = state.loadId;
  scanning = true;
  renderScan();
  renderInstalled();
  if (!quiet) setStatus(`Trying the extensions of ${folderName(folder)}…`, 'busy');
  try {
    await pushBufferToRust();
    const report = await invoke('cmd_scan_extensions', { folder });
    if (state.loadId !== loadId) return;
    scanned = { folder, report, loadId };
    const fit = report.results.filter((r) => r.fit === 'compatible').length;
    // At a file opening, the status bar keeps the result of the analysis
    // unless something fits.
    if (fit || !quiet) {
      setStatus(
        fit
          ? `${plural(fit, 'compatible extension')} in ${folderName(folder)}: see the Ext. panel`
          : `No compatible extension in ${folderName(folder)} (${plural(report.results.length, 'extension')} tried)`,
        fit ? 'ready' : 'idle'
      );
    }
  } catch (err) {
    if (state.loadId !== loadId) return;
    scanned = { folder, report: null, error: String(err), loadId };
    if (!quiet) await showError('Extensions folder', err);
  } finally {
    scanning = false;
    renderScan();
    renderInstalled();
  }
}

function forgetFolder() {
  localStorage.removeItem(FOLDER_KEY);
  scanned = null;
  renderScan();
  setStatus('Extensions folder forgotten', 'idle');
}

const isInstalled = (m) => !!m && installed.some((e) => e.manifest?.id === m.id && e.manifest.version === m.version);

function scanCard(r) {
  const m = r.manifest;
  const busy = running === r.path;
  const what =
    r.fit === 'compatible'
      ? `${plural(r.changes, 'change')} for this file${r.already ? ` (${r.already} already in it)` : ''}`
      : 'Already applied to this file';
  const runBtn =
    r.fit === 'compatible'
      ? `<button type="button" class="btn btn-gradient" data-ext-run-file="${escapeHtml(r.path)}" ${running || scanning ? 'disabled' : ''}
           title="Show the changes, without installing the extension: nothing is written before you apply them">${busy ? 'Running…' : 'Show changes'}</button>`
      : '';
  const installBtn = isInstalled(m)
    ? '<span class="drawer-hint">Installed</span>'
    : `<button type="button" class="btn btn-ghost" data-ext-install-file="${escapeHtml(r.path)}" ${running ? 'disabled' : ''}>Install</button>`;
  return `<div class="map-card ext-card ${r.fit === 'compatible' ? 'ext-fit' : ''}">
      <div class="map-card-top"><span class="map-name">${escapeHtml(m.name)}</span><span class="amber">v${escapeHtml(m.version)}</span></div>
      <p class="drawer-hint">${escapeHtml(what)}</p>
      ${madeForText(m)}
      <p class="drawer-hint ext-file" title="${escapeHtml(r.path)}">${escapeHtml(r.file)}</p>
      <div class="drawer-tools-row">${runBtn}${installBtn}</div>
    </div>`;
}

function renderScan() {
  if (!scanEl) return;
  const folder = localStorage.getItem(FOLDER_KEY);
  scanEl.classList.toggle('hidden', !folder);
  if (!folder) {
    scanEl.innerHTML = '';
    return;
  }
  const current = scanned && scanned.loadId === state.loadId && scanned.folder === folder ? scanned : null;
  let body = '';
  if (scanning) body = '<p class="drawer-hint">Trying each extension on the open file…</p>';
  else if (!state.activeBytes.length) body = '<p class="drawer-hint">Open a file to look for compatible extensions.</p>';
  else if (current?.error) body = `<p class="drawer-hint ext-warn">${escapeHtml(current.error)}</p>`;
  else if (current) {
    const { results, left_out: leftOut } = current.report;
    const of = (fit) => results.filter((r) => r.fit === fit);
    const fit = of('compatible');
    const applied = of('applied');
    const others = [...of('incompatible'), ...of('unreadable')];
    const head = results.length
      ? `${plural(fit.length, 'compatible extension')}${applied.length ? ` · ${applied.length} already applied` : ''} · ${plural(results.length, 'extension')} tried`
      : 'No .hxe file in this folder';
    const rest = others.length
      ? `<details class="ext-others"><summary>${plural(others.length, 'other extension')}: not for this file</summary>
          ${others
            .map(
              (r) => `<p class="drawer-hint"><strong>${escapeHtml(r.manifest ? `${r.manifest.name} v${r.manifest.version}` : r.file)}</strong>${r.manifest ? ` <span class="ext-file">(${escapeHtml(r.file)})</span>` : ''}: ${escapeHtml(r.reason || '')}</p>`
            )
            .join('')}
        </details>`
      : '';
    body = `<p class="drawer-hint">${head}</p>
      ${leftOut ? `<p class="drawer-hint ext-warn">Only the first ${results.length} extensions were tried: ${leftOut} left out. Use a smaller folder.</p>` : ''}
      ${fit.map(scanCard).join('')}${applied.map(scanCard).join('')}${rest}`;
  }
  scanEl.innerHTML = `
    <div class="ext-title">Extensions folder: <span title="${escapeHtml(folder)}">${escapeHtml(folderName(folder))}</span></div>
    <div class="drawer-tools-row">
      <button type="button" class="btn btn-soft" id="btn-ext-rescan" ${scanning || running || !state.activeBytes.length ? 'disabled' : ''} title="Try the extensions of this folder on the open file again">Scan again</button>
      <button type="button" class="btn btn-ghost" id="btn-ext-folder-forget" ${scanning ? 'disabled' : ''} title="Stop looking into this folder when a file is opened">Forget</button>
    </div>
    ${body}`;
}

async function installFile(path) {
  try {
    const m = await invoke('cmd_install_extension', { path });
    await refresh();
    renderScan();
    setStatus(`Extension installed: ${m.name} v${m.version}`, 'ready');
  } catch (err) {
    await showError('Extension not installed', err);
  }
}

document.getElementById('btn-ext-scan')?.addEventListener('click', pickFolder);
scanEl?.addEventListener('click', (e) => {
  if (e.target.closest('#btn-ext-rescan')) return void scanFolder();
  if (e.target.closest('#btn-ext-folder-forget')) return void forgetFolder();
  const runBtn = e.target.closest('[data-ext-run-file]');
  if (runBtn) return void runFile(runBtn.dataset.extRunFile);
  const installBtn = e.target.closest('[data-ext-install-file]');
  if (installBtn) installFile(installBtn.dataset.extInstallFile);
});

// ---------------------------------------------------------------------------
// Creation of a patch extension from ORI / MOD
// ---------------------------------------------------------------------------

/** Bytes of a value per format of the A2L / XDF imports. */
const VALUE_BYTES = { '8-bit': 1, '16-bit': 2, '32-bit': 4, float: 4 };

/** Format, columns and rows of a map, when they account for its bytes. */
function shapeOf(format, bigEndian, cols, rows, length) {
  if (!VALUE_BYTES[format] || !(cols > 0) || !(rows > 0) || cols * rows * VALUE_BYTES[format] !== length) return {};
  return { format: format === '8-bit' ? format : `${format} ${bigEndian ? 'HiLo' : 'LoHi'}`, cols, rows };
}

/**
 * Maps known in the file, to name the zones: the A2L's, the XDF's, then
 * those HexRegius found. Not the "potential" ones (blind search) the user
 * has not defined: a guessed map would widen a checksum zone and keep it.
 */
function knownMaps() {
  const out = [];
  for (const e of a2lItems()) {
    const length = e.cols * e.rows * (VALUE_BYTES[e.format] || 0);
    if (length > 0) out.push({ offset: e.offset, length, name: e.name, description: e.description, ...shapeOf(e.format, e.big_endian, e.cols, e.rows, length) });
  }
  for (const e of xdfItems()) {
    if (!Number.isInteger(e.offset) || !(e.size > 0)) continue;
    out.push({ offset: e.offset, length: e.size, name: e.name, description: e.description, ...shapeOf(e.format, e.big_endian, e.cols, e.rows, e.size) });
  }
  for (const m of state.maps) {
    const def = getMapDef(m.offset);
    if (m.confidence === 'potential' && !def) continue;
    const format = mapValueBytes(m) === 1 ? '8-bit' : '16-bit';
    const name = defTitle(def) || `Map ${fmtHex(m.offset)} (${m.rows}×${m.cols})`;
    out.push({ offset: m.offset, length: m.length, name, ...shapeOf(format, m.big_endian, m.cols, m.rows, m.length) });
  }
  return out;
}

function currentZones() {
  return patchZones(state.baseBytes, state.activeBytes, knownMaps());
}

function setDraft(d) {
  draft = d;
  renderDraft();
}

function openCreate() {
  if (state.isSingleMode || !state.activeBytes.length || state.analyzing) return;
  if (state.baseBytes.length !== state.activeBytes.length) {
    void showError('Extension', 'File 1 (ORI) and File 2 (MOD) do not have the same size: they are not the same software.');
    return;
  }
  const zones = currentZones();
  if (!zones.length) {
    setStatus('File 1 and File 2 are identical: no change to put in an extension', 'idle');
    return;
  }
  setProposal(null);
  const fields = {
    name: '',
    version: '1.0.0',
    author: localStorage.getItem(AUTHOR_KEY) || '',
    description: '',
    type: oriEcu?.ecu_type || '',
    hw: oriEcu?.hw || '',
    sw: oriEcu?.sw || '',
  };
  setDraft({ zones, kept: keptByDefault(zones), fields, loadId: state.loadId });
  createEl?.scrollIntoView({ block: 'nearest' });
  document.getElementById('ext-new-name')?.focus();
}

/** Every zone, except the short ones outside any map (checksums, most likely). */
const keptByDefault = (zones) => new Set(zones.flatMap((z, i) => (z.small ? [] : [i])));

const FIELDS = [
  ['name', 'Name', 'Stage 1'],
  ['version', 'Version', '1.0.0'],
  ['author', 'Author', 'Optional'],
  ['description', 'Description', 'What it changes (optional)'],
  ['type', 'ECU', 'Read from the ORI'],
  ['hw', 'HW', 'Read from the ORI'],
  ['sw', 'SW', 'Read from the ORI'],
];

function renderDraft() {
  if (!createEl) return;
  createEl.classList.toggle('hidden', !draft);
  if (!draft) {
    createEl.innerHTML = '';
    return;
  }
  const { zones, kept, fields } = draft;
  const inputs = FIELDS.map(
    ([key, label, hint]) => `<label class="ext-field"><span>${label}</span>
      <input type="text" class="field" id="ext-new-${key}" data-ext-field="${key}" value="${escapeHtml(fields[key])}" placeholder="${escapeHtml(hint)}" maxlength="${key === 'description' ? 2000 : 120}" spellcheck="false" /></label>`
  ).join('');
  const small = zones.filter((z) => z.small).length;
  const cards = zones
    .map(
      (z, i) => `<div class="map-card ext-card" data-ext-zone="${i}" title="Show these bytes in the file">
        <div class="map-card-top">
          <label class="check-row ext-check"><input type="checkbox" data-ext-zone-keep="${i}" ${kept.has(i) ? 'checked' : ''} /><span class="map-name">${escapeHtml(z.name)}</span></label>
          <span class="cyan">${fmtHex(z.offset)}</span>
        </div>
        <p class="drawer-hint">${z.format ? `${z.rows}×${z.cols} · ` : ''}${plural(z.changed, 'byte')} changed${z.length !== z.changed ? ` in ${plural(z.length, 'byte')}` : ''}</p>
        ${z.small ? '<p class="drawer-hint ext-warn">⚠ Short zone outside any map: maybe a checksum (left out).</p>' : ''}
      </div>`
    )
    .join('');
  createEl.innerHTML = `
    <div class="ext-title">New extension: File 1 → File 2</div>
    <p class="drawer-hint">It will propose these changes to any file holding the ORI bytes in every zone kept, and refuse other files. ECU, HW and SW come from File 1: a file with another SW is refused.</p>
    <div class="ext-form">${inputs}</div>
    ${small ? `<p class="drawer-hint">HexRegius does not recalculate checksums: leave out the zones of the checksum, the flashing tool corrects it.</p>` : ''}
    <div class="drawer-tools-row">
      <button type="button" class="btn btn-gradient" id="btn-ext-save"></button>
      <button type="button" class="btn btn-ghost" id="btn-ext-cancel">Cancel</button>
    </div>
    ${cards}`;
  updateSaveButton();
}

function updateSaveButton() {
  const btn = document.getElementById('btn-ext-save');
  if (!btn || !draft) return;
  btn.textContent = `Save .hxe (${plural(draft.kept.size, 'zone')})…`;
  btn.disabled = draft.kept.size === 0;
}

const sameZones = (a, b) => a.length === b.length && a.every((z, i) => z.offset === b[i].offset && z.length === b[i].length && z.changed === b[i].changed);

/** "Stage 1" + "1037…" -> "Stage 1_1037….hxe", next to File 2. */
function defaultPath(name, sw) {
  const base = `${name}${sw ? `_${sw}` : ''}`.replace(/[\\/:*?"<>|]+/g, '_').trim() || 'extension';
  const dir = String(state.file2Path || '').replace(/[\\/][^\\/]*$/, '');
  return dir ? `${dir}\\${base}.hxe` : `${base}.hxe`;
}

async function saveDraft() {
  if (!draft || draft.loadId !== state.loadId || state.analyzing) return;
  const f = draft.fields;
  if (!f.name.trim()) {
    setStatus('Give the extension a name', 'error');
    document.getElementById('ext-new-name')?.focus();
    return;
  }
  if (!f.version.trim()) {
    setStatus('Give the extension a version', 'error');
    document.getElementById('ext-new-version')?.focus();
    return;
  }
  // File 2 edited since the list was made: the list is made again, to be checked.
  const now = currentZones();
  if (!sameZones(now, draft.zones)) {
    setDraft({ ...draft, zones: now, kept: keptByDefault(now) });
    await showError('Extension not saved', 'File 2 was edited since the list of zones was made. The list was updated: check it, then save again.');
    return;
  }
  const loadId = draft.loadId;
  const zones = draft.zones
    .filter((_, i) => draft.kept.has(i))
    .map(({ offset, length, name, description, format, cols, rows }) => ({ offset, length, name, description, ...(format ? { format, cols, rows } : {}) }));
  try {
    const path = await save({
      title: 'Save the extension',
      defaultPath: defaultPath(f.name.trim(), f.sw.trim()),
      filters: [{ name: 'HexRegius extension', extensions: ['hxe'] }],
    });
    if (!path || state.loadId !== loadId) return;
    if (f.author.trim()) localStorage.setItem(AUTHOR_KEY, f.author.trim());
    setStatus('Saving the extension…', 'busy');
    await pushBufferToRust();
    await invoke('cmd_create_patch_extension', {
      draft: {
        name: f.name,
        version: f.version,
        author: f.author,
        description: f.description,
        made_for: { type: f.type, hw: f.hw, sw: f.sw },
        zones,
      },
      outputPath: path,
    });
    setDraft(null);
    const file = String(path).split(/[\\/]/).pop();
    setStatus(`Extension saved: ${file} (${plural(zones.length, 'zone')})`, 'ready');
    const yes = await ask(`${file} saved, with ${plural(zones.length, 'zone')}.\n\nInstall it in this HexRegius too?`, {
      title: 'Extensions',
      kind: 'info',
      okLabel: 'Install',
      cancelLabel: 'Not now',
    });
    if (!yes) return;
    const m = await invoke('cmd_install_extension', { path });
    await refresh();
    setStatus(`Extension installed: ${m.name} v${m.version}`, 'ready');
  } catch (err) {
    await showError('Extension not saved', err);
  }
}

createBtn?.addEventListener('click', openCreate);
createEl?.addEventListener('input', (e) => {
  const key = e.target.dataset?.extField;
  if (key && draft) draft.fields[key] = e.target.value;
});
createEl?.addEventListener('change', (e) => {
  const i = e.target.dataset?.extZoneKeep;
  if (i === undefined || !draft) return;
  if (e.target.checked) draft.kept.add(Number(i));
  else draft.kept.delete(Number(i));
  updateSaveButton();
});
createEl?.addEventListener('click', (e) => {
  if (e.target.closest('#btn-ext-save')) return void saveDraft();
  if (e.target.closest('#btn-ext-cancel')) return void setDraft(null);
  if (e.target.closest('.ext-check')) return;
  const card = e.target.closest('[data-ext-zone]');
  if (!card || !draft) return;
  const z = draft.zones[Number(card.dataset.extZone)];
  showChange({ offset: z.offset, length: z.length, name: z.name, map: z.format ? { format: z.format, cols: z.cols, rows: z.rows } : null });
});

document.getElementById('btn-ext-install')?.addEventListener('click', install);
listEl?.addEventListener('click', (e) => {
  const runBtn = e.target.closest('[data-ext-run]');
  if (runBtn) return void run(runBtn.dataset.extRun);
  const removeBtn = e.target.closest('[data-ext-remove]');
  if (removeBtn) remove(removeBtn.dataset.extRemove);
});
proposalEl?.addEventListener('change', (e) => {
  const i = e.target.dataset?.extKeep;
  if (i === undefined || !proposal) return;
  if (e.target.checked) proposal.kept.add(Number(i));
  else proposal.kept.delete(Number(i));
  updateApplyButton();
});
proposalEl?.addEventListener('click', (e) => {
  if (e.target.closest('#btn-ext-apply')) return void apply();
  if (e.target.closest('#btn-ext-discard')) {
    setProposal(null);
    setStatus('Proposed changes discarded: nothing was changed', 'idle');
    return;
  }
  if (e.target.closest('.ext-check')) return;
  const card = e.target.closest('[data-ext-change]');
  if (card && proposal) showChange(proposal.result.changes[Number(card.dataset.extChange)]);
});

refresh();
renderScan();
