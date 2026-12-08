// Hex editor tools: go to, find / replace, fill.

import { state } from './state.js';
import { toggleSidePanel } from './layout.js';
import { decimalBytes, fmtHex, latin1Bytes, parseHexBytes, setStatus } from './utils.js';
import { hexScroller, refreshOffsetRadix, renderHexViewport, setCursorOffset } from './hex-view.js';
import { editZone, writeByte, writeBytesBatch } from './edits.js';
import { render2DView } from './view2d.js';

function jumpToInputOffset() {
  const raw = (document.getElementById('hex-goto-input')?.value || '').trim();
  if (!raw || !state.activeBytes.length) return;
  const val = parseOffset(raw, state.offsetRadix);
  if (!Number.isNaN(val)) {
    setCursorOffset(val, true);
    hexScroller?.focus();
  }
}

/** Reads an offset typed in the chosen base; the 0x prefix always forces hexadecimal. */
function parseOffset(raw, radix) {
  const t = String(raw).trim();
  if (/^0x/i.test(t)) return parseInt(t.slice(2), 16);
  return radix === 'dec' ? parseInt(t, 10) : parseInt(t, 16);
}

// Hex / Dec selector: offset display base (address column, indicator,
// "Go to offset" field). The choice is remembered.
const RADIX_KEY = 'hexregius.offsetRadix';
const radixSelect = document.getElementById('hex-goto-radix');
const gotoInput = document.getElementById('hex-goto-input');

function applyOffsetRadix(radix, convertInput) {
  const prev = state.offsetRadix;
  state.offsetRadix = radix === 'dec' ? 'dec' : 'hex';
  if (radixSelect) radixSelect.value = state.offsetRadix;
  if (gotoInput) {
    gotoInput.placeholder = state.offsetRadix === 'dec' ? 'Go to offset (dec)...' : 'Go to offset (hex)...';
    // A value already typed is converted to the new base.
    const typed = gotoInput.value.trim();
    if (convertInput && typed && prev !== state.offsetRadix) {
      const v = parseOffset(typed, prev);
      if (!Number.isNaN(v)) gotoInput.value = state.offsetRadix === 'dec' ? String(v) : v.toString(16).toUpperCase();
    }
  }
  try {
    localStorage.setItem(RADIX_KEY, state.offsetRadix);
  } catch {
    /* storage unavailable */
  }
  refreshOffsetRadix();
}

radixSelect?.addEventListener('change', () => {
  applyOffsetRadix(radixSelect.value, true);
  setStatus(state.offsetRadix === 'dec' ? 'Offsets shown in decimal' : 'Offsets shown in hexadecimal', 'ready');
});

try {
  applyOffsetRadix(localStorage.getItem(RADIX_KEY) || 'hex', false);
} catch {
  applyOffsetRadix('hex', false);
}

document.getElementById('btn-hex-goto')?.addEventListener('click', jumpToInputOffset);
document.getElementById('hex-goto-input')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') jumpToInputOffset();
});

document.getElementById('btn-hex-tools-toggle')?.addEventListener('click', () => {
  toggleSidePanel('side-search');
});

/** Bytes of the find / replace field: { bytes } or { error } (empty: { bytes: [] }). */
function parseFieldBytes(id) {
  const mode = document.getElementById('hex-find-mode')?.value || 'hex';
  const raw = document.getElementById(id)?.value || '';
  if (mode === 'ascii') {
    const bytes = latin1Bytes(raw);
    return bytes ? { bytes } : { error: 'characters must be single-byte (Latin-1)' };
  }
  if (mode === 'dec') return decimalBytes(raw, document.getElementById('hex-find-format')?.value || '16-bit LoHi');
  // Same grammar as paste (parseHexBytes).
  return parseHexBytes(raw);
}

function parseSearchPattern() {
  return parseFieldBytes('hex-find-input');
}

/** Replacement bytes: { bytes } or { error }, same length as the search pattern. */
function parseReplacePattern(findPat) {
  const r = parseFieldBytes('hex-replace-input');
  if (r.error) return { error: `Replace: ${r.error}` };
  if (!r.bytes.length || r.bytes.length !== findPat.length) {
    const dec = document.getElementById('hex-find-mode')?.value === 'dec';
    return { error: dec ? 'Same number of values required' : 'Same byte length required' };
  }
  return r;
}

function matchAt(buf, i, pat) {
  for (let j = 0; j < pat.length; j++) if (buf[i + j] !== pat[j]) return false;
  return true;
}

/** Calls onMatch(i) for each match starting in [start, end) (overlapping ones too). */
function scanMatches(buf, pat, start, end, onMatch) {
  const last = Math.min(end, buf.length - pat.length + 1);
  for (let i = buf.indexOf(pat[0], start); i !== -1 && i < last; i = buf.indexOf(pat[0], i + 1)) {
    if (matchAt(buf, i, pat)) onMatch(i);
  }
}

/** First match at or after `from`, else -1. */
function nextMatch(buf, pat, from) {
  for (let i = buf.indexOf(pat[0], Math.max(0, from)); i !== -1 && i <= buf.length - pat.length; i = buf.indexOf(pat[0], i + 1)) {
    if (matchAt(buf, i, pat)) return i;
  }
  return -1;
}

/** Last match at or before `from`, else -1. */
function prevMatch(buf, pat, from) {
  const start = Math.min(from, buf.length - pat.length);
  // lastIndexOf with a negative index would count from the end: stop at 0.
  for (let i = start < 0 ? -1 : buf.lastIndexOf(pat[0], start); i >= 0; i = i > 0 ? buf.lastIndexOf(pat[0], i - 1) : -1) {
    if (matchAt(buf, i, pat)) return i;
  }
  return -1;
}

/**
 * The search counts the matches without storing them (a 1-byte pattern can
 * match millions of times) and navigates from the current one. The count
 * runs in slices with a pause between them, so the window never freezes;
 * a newer search (or another file) stops it.
 */
const FIND_SLICE = 4 * 1024 * 1024;
let findGen = 0;

function setFindButtons(enabled) {
  ['btn-hex-find-prev', 'btn-hex-find-next', 'btn-hex-replace', 'btn-hex-replace-all'].forEach((id) => {
    const b = document.getElementById(id);
    if (b) b.disabled = !enabled;
  });
}

function showFindPosition() {
  const status = document.getElementById('hex-find-status');
  if (status) status.textContent = `${(state.findMatchIdx + 1).toLocaleString('en-US')} / ${state.findCount.toLocaleString('en-US')}`;
}

/** Runs the search; selects the first match at or after `fromOffset`. Returns false if stopped by a newer search. */
async function runFind(fromOffset = 0) {
  const gen = ++findGen;
  const status = document.getElementById('hex-find-status');
  state.findCount = 0;
  state.findAt = -1;
  state.findMatchIdx = -1;
  setFindButtons(false);

  const raw = document.getElementById('hex-find-input')?.value || '';
  const { bytes: pat, error } = parseSearchPattern();
  if (!raw.trim() || !state.activeBytes.length || (pat && !pat.length)) {
    if (status) status.textContent = '';
    return true;
  }
  if (error) {
    if (status) status.textContent = error.charAt(0).toUpperCase() + error.slice(1);
    return true;
  }

  const buf = state.activeBytes;
  let count = 0;
  let first = -1;
  let at = -1;
  let before = 0;
  for (let start = 0; start < buf.length; start += FIND_SLICE) {
    if (start > 0) {
      if (status) status.textContent = `Searching… ${Math.floor((start / buf.length) * 100)}%`;
      await new Promise((r) => setTimeout(r, 0));
      if (gen !== findGen || buf !== state.activeBytes) return false;
    }
    scanMatches(buf, pat, start, start + FIND_SLICE, (i) => {
      if (first < 0) first = i;
      if (at < 0 && i >= fromOffset) {
        at = i;
        before = count;
      }
      count++;
    });
  }

  state.findCount = count;
  if (!count) {
    if (status) status.textContent = '0 matches';
    return true;
  }
  // Nothing after fromOffset: back to the first match.
  state.findAt = at >= 0 ? at : first;
  state.findMatchIdx = at >= 0 ? before : 0;
  setFindButtons(true);
  setCursorOffset(state.findAt, true);
  showFindPosition();
  return true;
}

// The search scans the whole file: wait for a short pause in typing
// instead of running a full scan on every character.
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

// Decimal mode: the values are typed in decimal and converted to bytes in
// the chosen width / byte order (remembered); the bytes are shown under the
// fields, so the user sees what is searched and what will be written.
const FIND_FORMAT_KEY = 'hexregius.findFormat';
const PLACEHOLDERS = {
  hex: ['Find (e.g. A1 00 FF)...', 'Replace with (same length)...'],
  ascii: ['Find text...', 'Replace with (same length)...'],
  dec: ['Find (e.g. 1500 or 10 20 30)...', 'Replace with (as many values)...'],
};

function bytesText(id) {
  const r = parseFieldBytes(id);
  if (r.error) return r.error;
  return r.bytes.length ? r.bytes.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ') : '';
}

function refreshFindBytes() {
  const hint = document.getElementById('hex-find-bytes');
  if (!hint) return;
  const dec = document.getElementById('hex-find-mode')?.value === 'dec';
  const find = dec ? bytesText('hex-find-input') : '';
  const rep = dec ? bytesText('hex-replace-input') : '';
  hint.textContent = [find && `Find: ${find}`, rep && `Replace: ${rep}`].filter(Boolean).join(' · ');
  hint.classList.toggle('hidden', !hint.textContent);
}

function applyFindMode() {
  const mode = document.getElementById('hex-find-mode')?.value || 'hex';
  document.getElementById('hex-find-format-row')?.classList.toggle('hidden', mode !== 'dec');
  const [findPh, repPh] = PLACEHOLDERS[mode] || PLACEHOLDERS.hex;
  const findInp = document.getElementById('hex-find-input');
  const repInp = document.getElementById('hex-replace-input');
  if (findInp) findInp.placeholder = findPh;
  if (repInp) repInp.placeholder = repPh;
  refreshFindBytes();
}

const findFormatSel = document.getElementById('hex-find-format');
if (findFormatSel) {
  try {
    const saved = localStorage.getItem(FIND_FORMAT_KEY);
    if (saved && [...findFormatSel.options].some((o) => o.value === saved)) findFormatSel.value = saved;
    else findFormatSel.value = '16-bit LoHi';
  } catch {
    findFormatSel.value = '16-bit LoHi';
  }
  findFormatSel.addEventListener('change', () => {
    try {
      localStorage.setItem(FIND_FORMAT_KEY, findFormatSel.value);
    } catch {
      /* storage full or disabled: the choice is just not remembered */
    }
    refreshFindBytes();
    runFind();
  });
}

document.getElementById('hex-find-mode')?.addEventListener('change', () => {
  applyFindMode();
  runFind();
});
/**
 * A value too large for the chosen width (340000 in 16 bits) widens the
 * format to 32 bits, same byte order, instead of an error: the converted
 * bytes shown under the fields tell what is searched.
 */
function widenFindFormat() {
  if (document.getElementById('hex-find-mode')?.value !== 'dec' || !findFormatSel) return;
  const raw = document.getElementById('hex-find-input')?.value || '';
  const fmt = findFormatSel.value;
  if (fmt.startsWith('32-bit') || fmt.startsWith('float')) return;
  if (!/does not fit/.test(decimalBytes(raw, fmt).error || '')) return;
  const wider = fmt.includes('HiLo') ? '32-bit HiLo' : '32-bit LoHi';
  if (decimalBytes(raw, wider).error) return;
  findFormatSel.value = wider;
  setStatus(`Value larger than ${fmt.split(' ')[0]}: searched as ${wider}`, 'ready');
}

document.getElementById('hex-find-input')?.addEventListener('input', () => {
  widenFindFormat();
  refreshFindBytes();
});
document.getElementById('hex-replace-input')?.addEventListener('input', refreshFindBytes);
applyFindMode();

/** Moves to the next (dir 1) or previous (dir -1) match, wrapping around. */
function stepFind(dir) {
  const { bytes: pat } = parseSearchPattern();
  if (!state.findCount || !pat?.length) return;
  const buf = state.activeBytes;
  let i = dir > 0 ? nextMatch(buf, pat, state.findAt + 1) : prevMatch(buf, pat, state.findAt - 1);
  let idx = state.findMatchIdx + dir;
  if (i < 0) {
    i = dir > 0 ? nextMatch(buf, pat, 0) : prevMatch(buf, pat, buf.length);
    idx = dir > 0 ? 0 : state.findCount - 1;
  }
  if (i < 0) {
    // The bytes were edited since the search: no match left.
    runFind();
    return;
  }
  state.findAt = i;
  state.findMatchIdx = Math.max(0, Math.min(state.findCount - 1, idx));
  setCursorOffset(i, true);
  showFindPosition();
}

document.getElementById('btn-hex-find-next')?.addEventListener('click', () => stepFind(1));
document.getElementById('btn-hex-find-prev')?.addEventListener('click', () => stepFind(-1));

/** Search and replacement patterns, or null (the error is shown). */
function replacePatterns() {
  const status = document.getElementById('hex-find-status');
  const find = parseSearchPattern();
  const rep = find.error || !find.bytes.length ? { error: 'Nothing to search' } : parseReplacePattern(find.bytes);
  const error = find.error || rep.error;
  if (error) {
    if (status) status.textContent = error.charAt(0).toUpperCase() + error.slice(1);
    return null;
  }
  return { findPat: find.bytes, repPat: rep.bytes };
}

document.getElementById('btn-hex-replace')?.addEventListener('click', async () => {
  if (!state.activeBytes.length || !state.findCount) return;
  const pats = replacePatterns();
  if (!pats) return;
  const { findPat, repPat } = pats;
  const status = document.getElementById('hex-find-status');
  const startOff = state.findAt;

  // Results may be stale (byte modified, undo/redo since the search):
  // check that the pattern is still there before replacing.
  const stillMatches = startOff >= 0 && startOff + findPat.length <= state.activeBytes.length && matchAt(state.activeBytes, startOff, findPat);
  if (!stillMatches) {
    await runFind(Math.max(0, startOff));
    if (status && state.findCount) status.textContent = 'Results refreshed — click Replace again';
    return;
  }

  writeBytesBatch(startOff, repPat);
  render2DView();
  // Next match after the replaced one (or the first).
  await runFind(startOff + 1);
});

document.getElementById('btn-hex-replace-all')?.addEventListener('click', async () => {
  if (!state.activeBytes.length || !state.findCount) return;
  const pats = replacePatterns();
  if (!pats) return;
  const { findPat, repPat } = pats;
  const status = document.getElementById('hex-find-status');

  // Occurrences (not overlapping): first and last are found first, then a
  // single undo step over the zone they span. Positions are not stored.
  const buf = state.activeBytes;
  const patLen = findPat.length;
  const forEachMatch = (from, to, fn) => {
    for (let i = nextMatch(buf, findPat, from); i !== -1 && i <= to; i = nextMatch(buf, findPat, i + patLen)) fn(i);
  };
  let first = -1;
  let last = -1;
  let replacedCount = 0;
  forEachMatch(0, buf.length, (i) => {
    if (first < 0) first = i;
    last = i;
    replacedCount++;
  });
  if (replacedCount) {
    // Writing [i, i + patLen) never changes the bytes after it: the same
    // matches are found again while writing.
    editZone(first, last + patLen, () => {
      forEachMatch(first, last, (at) => {
        for (let j = 0; j < patLen; j++) writeByte(at + j, repPat[j]);
      });
    });
  }
  render2DView();
  await runFind();
  if (status) status.textContent = `${replacedCount.toLocaleString('en-US')} replaced`;
  setStatus(`Replaced ${replacedCount} occurrence(s)`, 'ready');
});

document.getElementById('btn-hex-fill')?.addEventListener('click', () => {
  if (!state.activeBytes.length) return;
  // Offsets in the chosen base (Hex / Dec, as "Go to"; 0x forces hex), the
  // byte always in hex. They used to be read in hex even in Dec mode:
  // "1000" filled from 0x1000.
  const fromVal = parseOffset(document.getElementById('hex-fill-from')?.value || '', state.offsetRadix);
  const toVal = parseOffset(document.getElementById('hex-fill-to')?.value || '', state.offsetRadix);
  const byteVal = parseInt((document.getElementById('hex-fill-byte')?.value || '00').trim(), 16);

  if (Number.isNaN(fromVal) || Number.isNaN(toVal) || Number.isNaN(byteVal)) {
    const base = state.offsetRadix === 'dec' ? 'decimal' : 'hex';
    setStatus(`Fill: invalid offset (${base}) or byte value (hex)`, 'error');
    return;
  }
  // A value > 0xFF used to be truncated on screen but rejected by Rust:
  // the screen and the saved file no longer matched.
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

  const changed = writeBytesBatch(start, new Uint8Array(end - start + 1).fill(byteVal));
  if (changed) {
    renderHexViewport();
    render2DView();
    setStatus(`Filled ${changed} bytes with 0x${byteVal.toString(16).toUpperCase().padStart(2, '0')}`, 'ready');
  }
});
