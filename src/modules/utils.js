// Stateless helpers: formatting, HTML escaping, conversions.

function hexPreviewToBytes(str) {
  return String(str || '')
    .split(/\s+/)
    .filter((t) => /^[0-9A-Fa-f]{2}$/.test(t))
    .map((t) => parseInt(t, 16));
}

export function normalizeBlock(b) {
  return {
    ...b,
    rows: b.rows ?? b.suggested_rows,
    cols: b.cols ?? b.suggested_cols,
    file1_preview: b.file1_preview ?? hexPreviewToBytes(b.file1_hex),
    file2_preview: b.file2_preview ?? hexPreviewToBytes(b.file2_hex),
  };
}

/**
 * Bytes per value of a map found by the engine (detected map or difference
 * block): 1 when it holds one byte per cell, else 2. The only rule: labels,
 * thumbnails, cursor cell and edits must all read the same values.
 */
export function mapValueBytes(m) {
  const cells = (m.rows ?? m.suggested_rows) * (m.cols ?? m.suggested_cols);
  return m.length === cells ? 1 : 2;
}

/**
 * Breakpoints of an axis of an 8-bit ECU (Bosch Motronic, see maps8.rs),
 * stored as steps that add up to 256 at the end of the range: the last point is
 * 256 - last step, the one before it 256 - the last two steps, and so on.
 * null when the steps do not fit (edited bytes).
 */
export function deltaAxis(steps) {
  let v = 256;
  for (const s of steps) v -= s;
  if (!steps.length || v < 0) return null;
  return Array.from(steps, (s) => {
    const point = v;
    v += s;
    return point;
  });
}

function normalizeMap(m) {
  return {
    ...m,
    rows: m.rows ?? m.suggested_rows,
    cols: m.cols ?? m.suggested_cols,
    // Signed maps (temperatures, offsets...) are 16S.
    data_width: m.data_width || (mapValueBytes(m) === 1 ? '8U' : m.signed ? '16S' : '16U'),
  };
}

export function normalizeMaps(list) {
  return (list || []).map(normalizeMap);
}

export function setStatus(text, stateType = 'idle') {
  const pill = document.getElementById('status-pill');
  const lbl = document.getElementById('status-text');
  if (pill) pill.dataset.state = stateType;
  if (lbl) lbl.textContent = text;
}

export function fmtHex(val, pad = 6) {
  return '0x' + (val >>> 0).toString(16).toUpperCase().padStart(pad, '0');
}

export function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}

export function isTextInput(el) {
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
}

// Converts text to Latin-1 bytes. Returns null if a character doesn't fit
// in one byte (e.g. '€'), instead of looking for a truncated byte.
export function latin1Bytes(text) {
  const out = [];
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code > 0xff) return null;
    out.push(code);
  }
  return out;
}

/**
 * Hex bytes typed or pasted by the user: the single grammar of paste, find
 * and replace. Bytes are pairs of hex digits; 0x prefixes, spaces, commas,
 * ; : and - are separators ("0xAA 0xBB", "AA,BB", "AABB" are all AA BB).
 * Anything else is an error, never silently dropped (dropping the x of
 * "0xAA" read it as 0A A…). Returns { bytes: number[] } or { error }.
 */
export function parseHexBytes(text) {
  const cleaned = String(text).replace(/0x/gi, '').replace(/[\s,;:-]/g, '');
  if (/[^0-9a-fA-F]/.test(cleaned)) return { error: 'not hex (digits 0-9 / A-F; spaces, commas and 0x prefixes are allowed)' };
  if (cleaned.length % 2 !== 0) return { error: 'odd number of hex digits' };
  const bytes = new Array(cleaned.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(cleaned.substr(i * 2, 2), 16);
  return { bytes };
}

/**
 * Offset typed by the user, in the chosen base ('hex' / 'dec'); the 0x prefix
 * always forces hexadecimal. NaN unless every character is a digit of the
 * base: parseInt stops at the first wrong one ("10O0" was read as 0x10).
 */
export function parseOffset(raw, radix) {
  const t = String(raw ?? '').trim();
  const prefixed = /^0x/i.test(t);
  const digits = prefixed ? t.slice(2) : t;
  if (prefixed || radix !== 'dec') return /^[0-9a-f]+$/i.test(digits) ? parseInt(digits, 16) : NaN;
  return /^\d+$/.test(digits) ? parseInt(digits, 10) : NaN;
}

// ---------------------------------------------------------------------------
// ECU types (same rules as family_key / same_ecu_type in ecu_id.rs)
// ---------------------------------------------------------------------------

const ECU_MAKERS = new Set(['BOSCH', 'SIEMENS', 'CONTINENTAL', 'DELPHI', 'MARELLI', 'TEMIC', 'DENSO', 'VALEO', 'VISTEON']);
const ecuWords = (v) => String(v || '').toUpperCase().match(/[A-Z]+|[0-9]+/g) || [];

/** Comparison key of an ECU type: "Bosch EDC17_C46" and "EDC17C46" both give "EDC.17.C.46". */
export function familyKey(v) {
  return ecuWords(v)
    .filter((p) => !ECU_MAKERS.has(p))
    .join('.');
}

/** Maker named in an ECU type, or null. Siemens VDO became Continental: one maker. */
function ecuMaker(v) {
  const found = ecuWords(v).find((p) => ECU_MAKERS.has(p)) || null;
  return found === 'SIEMENS' ? 'CONTINENTAL' : found;
}

/**
 * Two ECU types (with their family keys) that can be the same ECU: same
 * family, or one is a less precise reading of the other. A type that only
 * names the maker ("Continental") has no family: the model is unknown, so only
 * two different makers tell the types apart.
 */
export function sameEcuType(a, b, familyA = familyKey(a), familyB = familyKey(b)) {
  if (!familyA || !familyB) {
    const x = ecuMaker(a);
    const y = ecuMaker(b);
    return !x || !y || x === y;
  }
  const x = familyA.split('.');
  const y = familyB.split('.');
  const n = Math.min(x.length, y.length);
  return x.slice(0, n).every((p, k) => p === y[k]);
}

export function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Value format of the 3D / table "Format" list ("8-bit", "16-bit LoHi",
 * "32-bit HiLo", "float LoHi"...): width for readSampleValue, bytes per
 * value, bits, byte order, and whether it is a 32-bit IEEE float.
 */
export function parseFormat(value = '16-bit LoHi') {
  const endian = String(value).includes('HiLo') ? 'HiLo' : 'LoHi';
  if (value.startsWith('float')) return { width: 'float', step: 4, bits: 32, endian, float: true };
  if (value.startsWith('32-bit')) return { width: '32-bit', step: 4, bits: 32, endian, float: false };
  if (value.startsWith('16-bit')) return { width: '16-bit', step: 2, bits: 16, endian, float: false };
  return { width: '8-bit', step: 1, bits: 8, endian, float: false };
}

/** Format chosen in the 3D / table toolbar. */
export function currentFormat() {
  return parseFormat(document.getElementById('bit-mode')?.value || '16-bit LoHi');
}

/**
 * Change from `a` to `b` in % of |a|, sign kept (-100 -> -50: +50 %;
 * 100 -> 50: -50 %). null when `a` is 0 (no percentage exists) or a value
 * is missing. Same convention as pct_change in engine.rs: every view uses it.
 */
export function pctChange(a, b) {
  if (a === null || b === null || a === 0 || !Number.isFinite(a) || !Number.isFinite(b)) return null;
  return ((b - a) / Math.abs(a)) * 100;
}

/** Unsigned value of `bits` bits read as signed (two's complement). */
export function toSigned(raw, bits) {
  const half = 2 ** (bits - 1);
  return raw >= half ? raw - 2 * half : raw;
}

/**
 * Hex text of a project edit run: an even number of hex digits. Not tested
 * with a repeated group (/^(..)*$/): the regex engine keeps one backtrack
 * entry per repetition and overflows its stack past ~8 million bytes in one
 * run ("Maximum call stack size exceeded" when opening a big project).
 */
export function isHexRun(hex) {
  return typeof hex === 'string' && hex.length % 2 === 0 && !/[^0-9a-f]/i.test(hex);
}

/** Bytes of a hex text checked before (isHexRun, or written by Rust). */
export function hexToBytes(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

/**
 * Changes proposed by an extension ({ offset, before: hex }) whose place in
 * `bytes` no longer holds what the extension read.
 */
export function staleChanges(bytes, changes) {
  return changes.filter((c) => {
    const before = hexToBytes(c.before);
    return c.offset + before.length > bytes.length || before.some((b, k) => bytes[c.offset + k] !== b);
  });
}

/** Differing bytes at most this far apart form one zone (same as patch.rs). */
const PATCH_GAP = 16;

/**
 * Zones of a patch extension made from ORI -> MOD (same size): the changed
 * bytes grouped like "Apply to…", each zone that lies inside a known map
 * widened to the whole map so that it opens as one, then overlapping zones
 * merged. `maps`: [{ offset, length, name, description?, format?, cols?, rows? }]
 * (format, cols and rows together: the shape of the map); the smallest map
 * holding a zone names it, the first one listed when two are as small.
 * Returns [{ offset, length, changed, name, description, format?, cols?,
 * rows?, small }], `small` for a short zone outside any map (a checksum?).
 */
export function patchZones(ori, mod, maps = []) {
  const raw = [];
  const n = Math.min(ori.length, mod.length);
  for (let i = 0; i < n; i++) {
    if (ori[i] === mod[i]) continue;
    const last = raw[raw.length - 1];
    if (last && i - last.end < PATCH_GAP) last.end = i + 1;
    else raw.push({ start: i, end: i + 1 });
  }
  const zones = raw.map(({ start, end }) => {
    let map = null;
    for (const m of maps) {
      const inside = m.offset <= start && end <= m.offset + m.length && m.offset + m.length <= n;
      if (inside && (!map || m.length < map.length)) map = m;
    }
    if (!map) return { start, end, name: `Zone ${fmtHex(start)}`, description: '', shape: null, small: end - start <= 4 };
    const shape = map.format && map.cols && map.rows ? { format: map.format, cols: map.cols, rows: map.rows } : null;
    return { start: map.offset, end: map.offset + map.length, name: map.name, description: map.description || '', shape, small: false };
  });
  const merged = [];
  for (const z of zones) {
    const last = merged[merged.length - 1];
    if (!last || z.start >= last.end) {
      merged.push({ ...z, names: [z.name] });
      continue;
    }
    // Same map twice (two zones of one map): nothing to merge.
    if (z.start === last.start && z.end === last.end && z.name === last.name) continue;
    last.end = Math.max(last.end, z.end);
    if (!last.names.includes(z.name)) last.names.push(z.name);
    last.shape = null;
    last.description = '';
    last.small = false;
  }
  return merged.map((z) => {
    let changed = 0;
    for (let i = z.start; i < z.end; i++) if (ori[i] !== mod[i]) changed++;
    const names = z.names.length > 3 ? [...z.names.slice(0, 3), '…'] : z.names;
    return {
      offset: z.start,
      length: z.end - z.start,
      changed,
      name: names.join(' + '),
      description: z.description,
      ...(z.shape || {}),
      small: z.small,
    };
  });
}

/**
 * Bytes of decimal values typed in the "Decimal" find / replace mode, in a
 * format of parseFormat ("16-bit LoHi", "float HiLo"...). Several values are
 * separated by spaces or ';' and written one after the other (an axis, a row
 * of a map). Integers take the signed or the unsigned range of their width
 * (-1 and 65535 are both FF FF in 16 bits); floats take a ',' or a '.' as
 * decimal mark. Returns { bytes: number[] } or { error }.
 */
export function decimalBytes(text, formatValue) {
  const fmt = parseFormat(formatValue);
  const tokens = String(text).trim().split(/[\s;]+/).filter(Boolean);
  const bytes = [];
  for (const tok of tokens) {
    let raw;
    if (fmt.float) {
      const v = /^[+-]?(\d+([.,]\d*)?|[.,]\d+)(e[+-]?\d+)?$/i.test(tok) ? Number(tok.replace(',', '.')) : NaN;
      if (!Number.isFinite(v) || Math.abs(Math.fround(v)) === Infinity) return { error: `"${tok}" is not a 32-bit float` };
      const dv = new DataView(new ArrayBuffer(4));
      dv.setFloat32(0, v);
      raw = dv.getUint32(0);
    } else {
      if (!/^[+-]?\d+$/.test(tok)) return { error: `"${tok}" is not a whole number` };
      const v = Number(tok);
      const max = 2 ** fmt.bits;
      if (v < -(max / 2) || v >= max) return { error: `${tok} does not fit in ${fmt.bits} bits (${-(max / 2)} to ${max - 1})` };
      raw = v < 0 ? v + max : v;
    }
    const value = [];
    for (let i = fmt.step - 1; i >= 0; i--) value.push(Math.floor(raw / 2 ** (8 * i)) % 256);
    if (fmt.endian === 'LoHi') value.reverse();
    bytes.push(...value);
  }
  return { bytes };
}

// Intel HEX / S-record files are opened as flat images and always saved as
// raw binary: their name gets a .bin extension (Rust refuses a .hex name).
export function binaryName(name) {
  return String(name).replace(/\.(hex|ihex|s19|s28|s37|mot|srec)$/i, '.bin');
}

// ---------------------------------------------------------------------------
// XDF conversion programs
// ---------------------------------------------------------------------------

const PROGRAM_ARITY = new Map([
  ['neg', 1],
  ['abs', 1],
  ['min', 2],
  ['max', 2],
  ['if', 3],
]);
const PROGRAM_BINARY = new Set(['+', '-', '*', '/', '%', '&', '|', '<<', '>>', '<', '>', '<=', '>=', '==', '!=', '&&', '||']);
const MAX_PROGRAM = 1024;

/** Operand of a bitwise operation: a whole number, 0 to 2^53 (exact), else null. */
const wholeOperand = (v) => (Number.isInteger(v) && v >= 0 && v <= 2 ** 53 ? v : null);

function programBinary(op, a, b) {
  if (Number.isNaN(a) || Number.isNaN(b)) return NaN;
  switch (op) {
    case '+':
      return a + b;
    case '-':
      return a - b;
    case '*':
      return a * b;
    case '/':
      return a / b;
    case '%':
      return a % b;
    case '&':
    case '|': {
      // Bitwise operations need whole, non-negative operands: the sign
      // extension of a negative or fractional value is not known.
      const x = wholeOperand(a);
      const y = wholeOperand(b);
      if (x === null || y === null) return NaN;
      return Number(op === '&' ? BigInt(x) & BigInt(y) : BigInt(x) | BigInt(y));
    }
    case '<<':
    case '>>': {
      const x = wholeOperand(a);
      const n = wholeOperand(b);
      if (x === null || n === null || n >= 64) return NaN;
      return op === '<<' ? x * 2 ** n : Math.floor(x / 2 ** n);
    }
    case '<':
      return a < b ? 1 : 0;
    case '>':
      return a > b ? 1 : 0;
    case '<=':
      return a <= b ? 1 : 0;
    case '>=':
      return a >= b ? 1 : 0;
    case '==':
      return a === b ? 1 : 0;
    case '!=':
      return a !== b ? 1 : 0;
    case '&&':
      return a !== 0 && b !== 0 ? 1 : 0;
    case '||':
      return a !== 0 || b !== 0 ? 1 : 0;
    default:
      return NaN;
  }
}

function programCall(f, args) {
  if (args.some((v) => Number.isNaN(v))) return NaN;
  switch (f) {
    case 'neg':
      return -args[0];
    case 'abs':
      return Math.abs(args[0]);
    case 'min':
      return Math.min(args[0], args[1]);
    case 'max':
      return Math.max(args[0], args[1]);
    case 'if':
      return args[0] !== 0 ? args[1] : args[2];
    default:
      return NaN;
  }
}

/**
 * Physical value of the raw value `x` with the conversion program of an XDF
 * equation that is not linear (xdf.rs turns the equation into numbers and
 * operation codes on a stack: [655.36, "x", "/"] for 655.36 / X). The
 * equation itself is never executed as code. NaN when the value cannot be
 * computed (a bitwise operation on a fraction, a broken program...): shown
 * as "—", never as a guess. Same rules as expr::eval in xdf.rs.
 */
export function evalProgram(program, x) {
  if (!Array.isArray(program) || program.length > MAX_PROGRAM) return NaN;
  const stack = [];
  for (const op of program) {
    if (typeof op === 'number') {
      stack.push(op);
      continue;
    }
    if (op === 'x') {
      stack.push(typeof x === 'number' ? x : NaN);
      continue;
    }
    const binary = typeof op === 'string' && PROGRAM_BINARY.has(op);
    const n = binary ? 2 : typeof op === 'string' ? PROGRAM_ARITY.get(op) || 0 : 0;
    if (!n || stack.length < n) return NaN;
    const args = stack.splice(stack.length - n, n);
    stack.push(binary ? programBinary(op, args[0], args[1]) : programCall(op, args));
  }
  return stack.length === 1 ? stack[0] : NaN;
}

// ---------------------------------------------------------------------------
// Release notes: CHANGELOG.md (bundled in the app, read by the release
// workflow through scripts/release-notes.mjs) and the notes of latest.json.
// ---------------------------------------------------------------------------

/** Order of two "X.Y.Z" versions (a leading "v" is ignored): -1, 0 or 1. */
export function compareVersions(a, b) {
  const parts = (v) =>
    String(v ?? '')
      .trim()
      .replace(/^v/i, '')
      .split(/[.+-]/)
      .slice(0, 3)
      .map((n) => parseInt(n, 10) || 0);
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < 3; i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * Sections of CHANGELOG.md, in file order: [{ version, text }]. A section
 * starts at a "## X.Y.Z" line (a "v" before the number and text after it,
 * such as a date, are allowed) and ends at the next "## " or "# " line.
 */
export function changelogSections(md) {
  const out = [];
  let cur = null;
  for (const line of String(md ?? '').split(/\r?\n/)) {
    const m = /^##\s+v?(\d+\.\d+\.\d+)(?![\w.])/.exec(line);
    if (m) {
      cur = { version: m[1], lines: [] };
      out.push(cur);
    } else if (/^#{1,2}\s/.test(line)) {
      cur = null;
    } else if (cur) {
      cur.lines.push(line);
    }
  }
  return out.map((s) => ({ version: s.version, text: s.lines.join('\n').trim() }));
}

/**
 * Notes of the versions after `from` up to `to` included, newest first.
 * Without `from`, only the notes of `to`.
 */
export function changelogBetween(md, from, to) {
  return changelogSections(md)
    .filter((s) => (from ? compareVersions(s.version, from) > 0 : compareVersions(s.version, to) === 0) && compareVersions(s.version, to) <= 0)
    .sort((a, b) => compareVersions(b.version, a.version));
}

/**
 * The "### What's new" part of release notes (the notes of latest.json):
 * its lines up to the next heading of level 1 to 3. '' when there is none.
 */
export function whatsNewOf(notes) {
  const lines = String(notes ?? '').split(/\r?\n/);
  const start = lines.findIndex((l) => /^###\s+What['’]s new\s*$/i.test(l.trim()));
  if (start < 0) return '';
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^#{1,3}\s/.test(l));
  return (end < 0 ? rest : rest.slice(0, end)).join('\n').trim();
}

/** Inline Markdown of release notes: **bold**, `code`; links keep their text only. */
function notesInline(text) {
  return escapeHtml(text)
    .replace(/\[([^\]]+)\]\((?:[^()]|\([^()]*\))*\)/g, '$1')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
}

/**
 * Release notes (a small Markdown subset: "- " lists, "#### " headings,
 * paragraphs, **bold**, `code`) as HTML. Every text is escaped: the notes
 * come from the network (latest.json), nothing in them becomes markup.
 */
export function renderNotes(md) {
  const html = [];
  let list = null;
  let para = null;
  const flush = () => {
    if (list) html.push(`<ul>${list.map((li) => `<li>${notesInline(li)}</li>`).join('')}</ul>`);
    if (para) html.push(`<p>${notesInline(para.join(' '))}</p>`);
    list = null;
    para = null;
  };
  for (const raw of String(md ?? '').split(/\r?\n/)) {
    const line = raw.trimEnd();
    const item = /^\s*[-*]\s+(.*)$/.exec(line);
    const head = /^#{1,6}\s+(.*)$/.exec(line);
    if (!line.trim()) {
      flush();
    } else if (head) {
      flush();
      html.push(`<h4>${notesInline(head[1])}</h4>`);
    } else if (item) {
      if (para) flush();
      (list ??= []).push(item[1]);
    } else if (list && /^\s/.test(raw)) {
      list[list.length - 1] += ` ${line.trim()}`; // continuation of a list item
    } else {
      if (list) flush();
      (para ??= []).push(line.trim());
    }
  }
  flush();
  return html.join('');
}
