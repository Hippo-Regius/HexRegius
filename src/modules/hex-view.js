// Virtualized hex editor: display, cursor, selection, keyboard, inspector.

import { BYTES_PER_ROW, HEX_ROW_HEIGHT, state } from './state.js';
import { fmtHex } from './utils.js';
import { applyByteEdit, isEditedAt, viewLength } from './edits.js';
import { armClipboardFallback } from './clipboard.js';
import { render2DView } from './view2d.js';

// --- Offset display base (Hex / Dec selector in the toolbar) ---
/** Row address in the left column. */
function fmtAddr(off) {
  return state.offsetRadix === 'dec' ? String(off).padStart(8, '0') : (off >>> 0).toString(16).toUpperCase().padStart(8, '0');
}
function addrLabel() {
  return state.offsetRadix === 'dec' ? 'Offset (dec)' : 'Offset';
}
function fmtIndicator(off) {
  return state.offsetRadix === 'dec' ? String(off) : fmtHex(off, 8);
}

/** Redraws the offsets after a base change (without touching the cursor or the selection). */
export function refreshOffsetRadix() {
  const hexInd = document.getElementById('hex-offset-indicator');
  if (hexInd) hexInd.textContent = fmtIndicator(state.cursorOffset);
  if (state.activeBytes.length) initHexEditor();
}

export function initHexEditor() {
  const header = document.getElementById('hex-col-header');
  if (header) {
    if (state.isSingleMode) {
      header.className = 'hex-col-header single-mode';
      header.innerHTML =
        '<div class="hex-hdr-inner"><span class="hex-addr">' + addrLabel() + '</span><span class="hex-hdr-single-hex">HEX</span><span class="hex-pane-divider">│</span><span class="hex-hdr-single-ascii">ASCII</span></div>';
    } else {
      header.className = 'hex-col-header side-by-side-mode';
      header.innerHTML =
        '<div class="hex-hdr-inner side-by-side">' +
        '<span class="hex-addr">' + addrLabel() + '</span>' +
        '<span class="hex-hdr-pane hdr-f1">FILE 1 (ORI)</span>' +
        '<span class="hex-pane-divider">│</span>' +
        '<span class="hex-hdr-pane hdr-f2">FILE 2 (MOD)</span>' +
        '<span class="hex-pane-divider">│</span>' +
        '<span class="hex-hdr-ascii-pair"><span class="hdr-f1">ASCII F1</span><span class="hex-sep">/</span><span class="hdr-f2">ASCII F2</span></span>' +
        '</div>';
    }
  }
  const maxLen = state.isSingleMode
    ? state.activeBytes.length
    : Math.max(state.baseBytes.length, state.activeBytes.length);
  const totalRows = Math.ceil(maxLen / BYTES_PER_ROW);
  const spacer = document.getElementById('hex-spacer');
  if (spacer) spacer.style.height = `${totalRows * HEX_ROW_HEIGHT}px`;
  renderHexViewport();
  syncHexHeaderScroll();
  requestAnimationFrame(alignSideBySideHeader);
}

export const hexScroller = document.getElementById('hex-scroller');
let pendingScrollRow = null; // row to bring into view once the Hex is visible
// Last scroll position while the Hex was visible: hiding it (another tab,
// the Overview, the home screen) resets its scrollTop to 0.
let keptScrollTop = 0;

/** Brings a row into view (centered) if it is not already visible. */
function scrollToRow(row) {
  const targetTop = row * HEX_ROW_HEIGHT;
  const viewH = hexScroller.clientHeight;
  if (targetTop < hexScroller.scrollTop || targetTop > hexScroller.scrollTop + viewH - HEX_ROW_HEIGHT * 2) {
    hexScroller.scrollTop = Math.max(0, targetTop - Math.floor(viewH / 2));
  }
  keptScrollTop = hexScroller.scrollTop;
}

// Shown again after being hidden: back to where it was (or to the row asked
// meanwhile, see pendingScrollRow), then drawn.
if (hexScroller && typeof ResizeObserver !== 'undefined') {
  let wasHidden = !hexScroller.clientHeight;
  new ResizeObserver(() => {
    const hidden = !hexScroller.clientHeight;
    if (wasHidden && !hidden) {
      if (pendingScrollRow === null && hexScroller.scrollTop !== keptScrollTop) hexScroller.scrollTop = keptScrollTop;
      renderHexViewport();
    }
    wasHidden = hidden;
  }).observe(hexScroller);
}
function alignSideBySideHeader() {
  const header = document.getElementById('hex-col-header');
  const viewport = document.getElementById('hex-viewport');
  if (!header || !viewport || !header.classList.contains('side-by-side-mode')) return;

  const firstRow = viewport.querySelector('.hex-row.side-by-side');
  if (!firstRow) return;

  const groups = firstRow.querySelectorAll('.hex-group');
  const dividers = firstRow.querySelectorAll('.hex-pane-divider');
  const asciiBlocks = firstRow.querySelectorAll('.ascii-block');
  if (groups.length < 4 || dividers.length < 2 || asciiBlocks.length < 2) return;

  const rowRect = firstRow.getBoundingClientRect();
  const f1Start = groups[0].getBoundingClientRect().left - rowRect.left;
  const f2Start = groups[2].getBoundingClientRect().left - rowRect.left;
  const asc1Start = asciiBlocks[0].getBoundingClientRect().left - rowRect.left;
  const asc2Start = asciiBlocks[1].getBoundingClientRect().left - rowRect.left;

  const addrEl = header.querySelector('.hex-addr');
  const hdrF1 = header.querySelector('.hdr-f1');
  const hdrF2 = header.querySelector('.hdr-f2');
  const hdrAscPair = header.querySelector('.hex-hdr-ascii-pair');
  const hdrAsc1 = hdrAscPair?.querySelector('.hdr-f1');
  const hdrAsc2 = hdrAscPair?.querySelector('.hdr-f2');

  if (addrEl) {
    addrEl.style.width = `${Math.max(56, Math.round(f1Start))}px`;
    addrEl.style.marginRight = '0px';
  }
  if (hdrF1 && f2Start > f1Start) {
    hdrF1.style.display = 'inline-block';
    hdrF1.style.width = `${Math.round(f2Start - f1Start)}px`;
  }
  if (hdrF2 && asc1Start > f2Start) {
    hdrF2.style.display = 'inline-block';
    hdrF2.style.width = `${Math.round(asc1Start - f2Start)}px`;
  }
  if (hdrAsc1 && asc2Start > asc1Start) {
    hdrAsc1.style.display = 'inline-block';
    hdrAsc1.style.width = `${Math.round(asc2Start - asc1Start)}px`;
  }
  if (hdrAsc2) {
    hdrAsc2.style.display = 'inline-block';
    hdrAsc2.style.minWidth = `${Math.round(asciiBlocks[1].getBoundingClientRect().width)}px`;
  }
}

function syncHexHeaderScroll() {
  const header = document.getElementById('hex-col-header');
  const inner = header?.querySelector('.hex-hdr-inner');
  if (inner && hexScroller) {
    inner.style.transform = `translateX(${-hexScroller.scrollLeft}px)`;
  }
  alignSideBySideHeader();
}

hexScroller?.addEventListener('scroll', () => {
  if (hexScroller.clientHeight) keptScrollTop = hexScroller.scrollTop;
  syncHexHeaderScroll();
  requestAnimationFrame(renderHexViewport);
});

function formatAsciiChar(b) {
  const ch = b >= 32 && b <= 126 ? String.fromCharCode(b) : '.';
  return ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '&' ? '&amp;' : ch;
}

export function renderHexViewport() {
  const viewport = document.getElementById('hex-viewport');
  if (!viewport || !hexScroller) return;

  const len2 = state.activeBytes.length;
  const len1 = state.baseBytes.length;
  const maxLen = state.isSingleMode ? len2 : Math.max(len1, len2);
  if (maxLen === 0) return;

  const totalRows = Math.ceil(maxLen / BYTES_PER_ROW);
  // A scroll asked while the Hex was hidden (another tab, the Overview):
  // done now that it has a height again.
  if (pendingScrollRow !== null && hexScroller.clientHeight) {
    const row = pendingScrollRow;
    pendingScrollRow = null;
    scrollToRow(row);
  }
  const scrollTop = hexScroller.scrollTop;
  const viewH = hexScroller.clientHeight || 400;

  const startRow = Math.max(0, Math.floor(scrollTop / HEX_ROW_HEIGHT) - 3);
  const endRow = Math.min(totalRows, Math.ceil((scrollTop + viewH) / HEX_ROW_HEIGHT) + 4);

  viewport.style.transform = `translateY(${startRow * HEX_ROW_HEIGHT}px)`;

  const sel = selRange();
  const inSel = (off) => isOffsetSelected(off, sel);

  let html = '';
  for (let r = startRow; r < endRow; r++) {
    const rowOff = r * BYTES_PER_ROW;
    const isCursorRow = Math.floor(state.cursorOffset / BYTES_PER_ROW) === r;

    if (state.isSingleMode) {
      let g1 = '';
      let g2 = '';
      let ascii = '';

      for (let c = 0; c < BYTES_PER_ROW; c++) {
        const off = rowOff + c;
        if (off >= len2) {
          const padSpan = '<span class="hb pad">  </span>';
          if (c < 8) g1 += padSpan;
          else g2 += padSpan;
          ascii += '<span class="ascii-cell"> </span>';
          continue;
        }

        const b = state.activeBytes[off];
        const hexStr = b.toString(16).toUpperCase().padStart(2, '0');
        const isCursor = off === state.cursorOffset;
        const isEdited = isEditedAt(off);

        let cls = 'hb';
        if (isEdited) cls += ' edited';
        if (inSel(off)) cls += ' sel';
        if (isCursor && state.cursorPane === 'hex') {
          cls += ' cursor';
          if (state.nibbleBuffer) cls += ' editing';
        }

        const span = `<span class="${cls}" data-off="${off}">${hexStr}</span>`;
        if (c < 8) g1 += span;
        else g2 += span;

        let aCls = 'ascii-cell';
        if (isEdited) aCls += ' edited';
        if (inSel(off)) aCls += ' sel';
        if (isCursor && state.cursorPane === 'ascii') aCls += ' cursor';
        ascii += `<span class="${aCls}" data-off="${off}">${formatAsciiChar(b)}</span>`;
      }

      html += `<div class="hex-row ${isCursorRow ? 'cursor-row' : ''}">
        <span class="hex-addr">${fmtAddr(rowOff)}</span>
        <span class="hex-group">${g1}</span>
        <span class="hex-sep"> </span>
        <span class="hex-group">${g2}</span>
        <span class="hex-sep">│</span>
        <span>${ascii}</span>
      </div>`;
    } else {
      // Side-by-side mode: File 1 (green on diff) | File 2 (red on diff, editable) | ASCII F1 / F2
      let f1g1 = '';
      let f1g2 = '';
      let f2g1 = '';
      let f2g2 = '';
      let ascii1 = '';
      let ascii2 = '';

      for (let c = 0; c < BYTES_PER_ROW; c++) {
        const off = rowOff + c;
        const has1 = off < len1;
        const has2 = off < len2;
        const b1 = has1 ? state.baseBytes[off] : null;
        const b2 = has2 ? state.activeBytes[off] : null;

        const isCursor = off === state.cursorOffset;
        const isEdited = isEditedAt(off);
        const isDiff = (has1 && has2 && b1 !== b2) || (has1 !== has2);

        // --- File 1 (left - green) ---
        if (!has1) {
          const pad1 = '<span class="hb pad">--</span>';
          if (c < 8) f1g1 += pad1;
          else f1g2 += pad1;
          ascii1 += '<span class="ascii-cell"> </span>';
        } else {
          const hex1 = b1.toString(16).toUpperCase().padStart(2, '0');
          let cls1 = 'hb f1-byte';
          if (isDiff) cls1 += ' diff-f1';
          if (inSel(off) && state.copySource === 'f1') cls1 += ' sel';
          if (isCursor) cls1 += ' cursor-mirror';
          const span1 = `<span class="${cls1}" data-off="${off}" data-src="f1" title="File 1: ${hex1}">${hex1}</span>`;
          if (c < 8) f1g1 += span1;
          else f1g2 += span1;

          let aCls1 = 'ascii-cell';
          if (isDiff) aCls1 += ' diff-f1';
          if (inSel(off) && state.copySource === 'f1') aCls1 += ' sel';
          if (isCursor) {
            aCls1 += state.cursorPane === 'ascii' ? ' cursor' : ' cursor-mirror';
          }
          ascii1 += `<span class="${aCls1}" data-off="${off}" data-src="f1">${formatAsciiChar(b1)}</span>`;
        }

        // --- File 2 (right - red) ---
        if (!has2) {
          const pad2 = '<span class="hb pad">--</span>';
          if (c < 8) f2g1 += pad2;
          else f2g2 += pad2;
          ascii2 += '<span class="ascii-cell"> </span>';
        } else {
          const hex2 = b2.toString(16).toUpperCase().padStart(2, '0');
          let cls2 = 'hb f2-byte';
          if (isEdited) cls2 += ' edited';
          else if (isDiff) cls2 += ' diff-f2';
          if (inSel(off) && state.copySource !== 'f1') cls2 += ' sel';
          if (isCursor && state.cursorPane === 'hex') {
            cls2 += ' cursor';
            if (state.nibbleBuffer) cls2 += ' editing';
          }
          const span2 = `<span class="${cls2}" data-off="${off}" title="File 2: ${hex2}">${hex2}</span>`;
          if (c < 8) f2g1 += span2;
          else f2g2 += span2;

          let aCls2 = 'ascii-cell';
          if (isEdited) aCls2 += ' edited';
          else if (isDiff) aCls2 += ' diff-f2';
          if (inSel(off) && state.copySource !== 'f1') aCls2 += ' sel';
          if (isCursor) {
            aCls2 += state.cursorPane === 'ascii' ? ' cursor' : ' cursor-mirror';
          }
          ascii2 += `<span class="${aCls2}" data-off="${off}">${formatAsciiChar(b2)}</span>`;
        }
      }

      html += `<div class="hex-row side-by-side ${isCursorRow ? 'cursor-row' : ''}">
        <span class="hex-addr">${fmtAddr(rowOff)}</span>
        <span class="hex-group">${f1g1}</span>
        <span class="hex-sep"> </span>
        <span class="hex-group">${f1g2}</span>
        <span class="hex-pane-divider">│</span>
        <span class="hex-group">${f2g1}</span>
        <span class="hex-sep"> </span>
        <span class="hex-group">${f2g2}</span>
        <span class="hex-pane-divider">│</span>
        <span class="ascii-block">${ascii1}</span>
        <span class="hex-sep">/</span>
        <span class="ascii-block">${ascii2}</span>
      </div>`;
    }
  }

  viewport.innerHTML = html;
}

// --- Mouse selection: click = cursor, Shift+click or drag = selection ---
let hexDragAnchor = null;

function hexCellFromEvent(e) {
  const cell = e.target.closest('.hb[data-off], .ascii-cell[data-off]');
  if (!cell) return null;
  return {
    off: Number(cell.dataset.off),
    pane: cell.classList.contains('hb') ? 'hex' : 'ascii',
    src: cell.dataset.src === 'f1' ? 'f1' : 'f2',
  };
}

document.getElementById('hex-viewport')?.addEventListener('mousedown', (e) => {
  const cell = hexCellFromEvent(e);
  if (!cell || e.button !== 0) return;
  e.preventDefault();
  state.cursorPane = cell.pane;
  if (e.shiftKey) {
    setCursorOffset(cell.off, false, true);
  } else {
    state.copySource = cell.src;
    setCursorOffset(cell.off, false);
    hexDragAnchor = state.cursorOffset;
  }
  hexScroller?.focus();
});

document.getElementById('hex-viewport')?.addEventListener('mousemove', (e) => {
  if (hexDragAnchor === null || !(e.buttons & 1)) return;
  const cell = hexCellFromEvent(e);
  if (!cell || cell.off === state.cursorOffset) return;
  state.selAnchor = hexDragAnchor;
  setCursorOffset(cell.off, false, true);
});

window.addEventListener('mouseup', () => {
  hexDragAnchor = null;
});

/** Selected range [start, end] (inclusive), or null. */
export function selRange() {
  if (state.selAnchor === null || state.selAnchor === state.cursorOffset) return null;
  return [Math.min(state.selAnchor, state.cursorOffset), Math.max(state.selAnchor, state.cursorOffset)];
}

/**
 * Is the byte selected? Usually: inside selRange(). When the selection comes
 * from a rectangle in the map table (state.selRect, still matching the
 * current anchor / cursor), only the bytes of the cells inside the rectangle.
 */
export function isOffsetSelected(off, sel = selRange()) {
  if (!sel || off < sel[0] || off > sel[1]) return false;
  const r = state.selRect;
  if (!r || r.anchor !== state.selAnchor || r.cursor !== state.cursorOffset) return true;
  if (off < r.base) return false;
  const i = Math.floor((off - r.base) / r.step);
  const row = Math.floor(i / r.cols);
  const col = i % r.cols;
  return row >= r.r0 && row <= r.r1 && col >= r.c0 && col <= r.c1;
}

/**
 * Selects the range [anchor, cursor] for a rectangle of map table cells
 * (rect: { base, step, cols, r0, r1, c0, c1 }), shared with the hex, 2D and 3D.
 */
export function setRectSelection(anchor, cursor, rect) {
  if (!state.activeBytes.length) return;
  state.selRect = { ...rect, anchor, cursor };
  state.selAnchor = anchor;
  moveCursor(cursor, true);
}

export function updateSelectionInfo() {
  const info = document.getElementById('hex-selection-info');
  const sel = selRange();
  if (info) {
    info.textContent = sel
      ? `│ Sel: ${fmtHex(sel[0], 8)} – ${fmtHex(sel[1], 8)} (${sel[1] - sel[0] + 1} bytes)`
      : '';
  }
  // Pre-fills the "Fill" tool with the selected range.
  if (sel) {
    const from = document.getElementById('hex-fill-from');
    const to = document.getElementById('hex-fill-to');
    if (from) from.value = fmtHex(sel[0], 6);
    if (to) to.value = fmtHex(sel[1], 6);
  }
}

/**
 * Moves the cursor. With `extendSelection`, the selection extends from
 * the old position (Shift+arrows, Shift+click, drag); otherwise it is cleared.
 */
export function setCursorOffset(offset, scrollIntoView = false, extendSelection = false) {
  if (!state.activeBytes.length) return;
  const clamped = Math.max(0, Math.min(viewLength() - 1, offset));
  if (extendSelection) {
    if (state.selAnchor === null) state.selAnchor = state.cursorOffset;
  } else {
    state.selAnchor = null;
  }
  moveCursor(clamped, scrollIntoView);
}

function moveCursor(clamped, scrollIntoView) {
  state.cursorOffset = clamped;
  state.nibbleBuffer = '';
  updateSelectionInfo();

  const hexInd = document.getElementById('hex-offset-indicator');
  const posInd = document.getElementById('hex-cursor-pos');
  const paneInd = document.getElementById('hex-cursor-pane');
  if (hexInd) hexInd.textContent = fmtIndicator(clamped);
  if (posInd) posInd.textContent = `Cursor: ${fmtHex(clamped, 8)} (${clamped})`;
  if (paneInd) paneInd.textContent = `Pane: ${state.cursorPane.toUpperCase()}`;


  if (scrollIntoView && hexScroller) {
    const row = Math.floor(clamped / BYTES_PER_ROW);
    // Hidden (display: none): scrollTop would be ignored, scroll once shown.
    if (hexScroller.clientHeight) {
      pendingScrollRow = null;
      scrollToRow(row);
    } else {
      pendingScrollRow = row;
    }
  }

  renderHexViewport();

  updateDataInspector(clamped);

  // Shared signal: the 2D and 3D sync with the cursor / selection
  // (see view2d.js and view3d.js, 'hexregius:cursor' event).
  window.dispatchEvent(new CustomEvent('hexregius:cursor'));
}


function updateDataInspector(off) {
  const buf = state.activeBytes;
  const rem = buf.length - off;
  if (rem <= 0) {
    // Past the end of File 2 (longer File 1): no File 2 value here.
    for (const id of ['insp-u8', 'insp-i8', 'insp-u16le', 'insp-u16be', 'insp-u32le', 'insp-u32be', 'insp-bin', 'insp-ascii']) {
      const el = document.getElementById(id);
      if (el) el.textContent = '—';
    }
    return;
  }

  const dv = new DataView(buf.buffer, buf.byteOffset + off, Math.min(4, rem));
  const u8 = dv.getUint8(0);
  const i8 = dv.getInt8(0);

  document.getElementById('insp-u8').textContent = String(u8);
  document.getElementById('insp-i8').textContent = String(i8);
  document.getElementById('insp-u16le').textContent = rem >= 2 ? String(dv.getUint16(0, true)) : '—';
  document.getElementById('insp-u16be').textContent = rem >= 2 ? String(dv.getUint16(0, false)) : '—';
  document.getElementById('insp-u32le').textContent = rem >= 4 ? String(dv.getUint32(0, true)) : '—';
  document.getElementById('insp-u32be').textContent = rem >= 4 ? String(dv.getUint32(0, false)) : '—';
  document.getElementById('insp-bin').textContent = u8.toString(2).padStart(8, '0');
  document.getElementById('insp-ascii').textContent = u8 >= 32 && u8 <= 126 ? `'${String.fromCharCode(u8)}'` : '.';
}

hexScroller?.addEventListener('keydown', (e) => {
  if (!state.activeBytes.length) return;
  // Ctrl+Z / Ctrl+Y are handled by the global shortcut (window).
  const ctrl = e.ctrlKey || e.metaKey;

  if (ctrl && !e.altKey) {
    const key = e.key.toLowerCase();
    if (key === 'a') {
      e.preventDefault();
      state.selAnchor = 0;
      setCursorOffset(viewLength() - 1, false, true);
    } else if (key === 'c' || key === 'v') {
      // No preventDefault: the browser then fires the copy / paste
      // event (handled below, no permission needed). Fallback if nothing comes.
      armClipboardFallback(key === 'c' ? 'copy' : 'paste');
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      setCursorOffset(e.key === 'Home' ? 0 : viewLength() - 1, true, e.shiftKey);
    }
    return;
  }

  // Moves: with Shift, the selection extends.
  const rowStart = state.cursorOffset - (state.cursorOffset % BYTES_PER_ROW);
  const moves = {
    ArrowRight: state.cursorOffset + 1,
    ArrowLeft: state.cursorOffset - 1,
    ArrowDown: state.cursorOffset + BYTES_PER_ROW,
    ArrowUp: state.cursorOffset - BYTES_PER_ROW,
    PageDown: state.cursorOffset + BYTES_PER_ROW * 16,
    PageUp: state.cursorOffset - BYTES_PER_ROW * 16,
    Home: rowStart,
    End: rowStart + BYTES_PER_ROW - 1,
  };

  if (e.key in moves) {
    e.preventDefault();
    setCursorOffset(moves[e.key], true, e.shiftKey);
  } else if (e.key === 'Escape') {
    if (state.selAnchor !== null || state.nibbleBuffer) {
      e.preventDefault();
      setCursorOffset(state.cursorOffset, false);
    }
  } else if (e.key === 'Tab' && !e.shiftKey) {
    // Tab: switches between the HEX column and the ASCII column.
    e.preventDefault();
    state.cursorPane = state.cursorPane === 'hex' ? 'ascii' : 'hex';
    setCursorOffset(state.cursorOffset, false);
  } else if (state.cursorPane === 'hex' && /^[0-9a-fA-F]$/.test(e.key) && !e.ctrlKey && !e.metaKey) {
    e.preventDefault();
    state.nibbleBuffer += e.key.toUpperCase();
    if (state.nibbleBuffer.length === 2) {
      const val = parseInt(state.nibbleBuffer, 16);
      applyByteEdit(state.cursorOffset, val);
      state.nibbleBuffer = '';
      setCursorOffset(state.cursorOffset + 1, true);
      render2DView();
    } else {
      renderHexViewport();
    }
  } else if (state.cursorPane === 'ascii' && e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
    e.preventDefault();
    const code = e.key.charCodeAt(0);
    // A character outside Latin-1 (e.g. '€') doesn't fit in one byte: ignore it
    // instead of writing a truncated byte.
    if (code > 0xff) return;
    applyByteEdit(state.cursorOffset, code);
    setCursorOffset(state.cursorOffset + 1, true);
    render2DView();
  }
});
