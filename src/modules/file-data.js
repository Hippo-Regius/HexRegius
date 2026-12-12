// What HexRegius keeps for each file in local storage: bookmarks, map
// definitions, A2L and XDF (one record per kind, see FILE_DATA).
//
// Each record is saved under two keys: the File 1 path, and a fingerprint of
// the loaded content (found again when the file is moved or renamed). The
// record also holds that fingerprint: a path that now holds another content
// (a "read.bin" used for the next car) is noticed, and its data is only used
// if the user says so. No DOM here: tested in Node (tests/file-data.test.mjs).

export const FILE_DATA = {
  bookmarks: 'hexregius.bookmarks.',
  mapDefs: 'hexregius.mapdefs.',
  a2l: 'hexregius.a2l.',
  xdf: 'hexregius.xdf.',
};
const PREFIXES = Object.values(FILE_DATA);
/** Files remembered per kind (two keys each); the oldest are forgotten. */
const MAX_FILES = 300;

export function fnv1a32(bytes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

const contentOf = (bytes) => `${bytes.length}:${fnv1a32(bytes)}`;
const normPath = (path) => String(path || '').toLowerCase();
const pathKey = (prefix, file) => `${prefix}path:${file.path}`;
const hashKey = (prefix, file) => `${prefix}hash:${file.content}`;

/** The loaded File 1: { path, content }, or null. */
let current = null;
/** The user did not want the data kept for the former content of this path. */
let declined = false;

function read(key) {
  try {
    const v = JSON.parse(localStorage.getItem(key));
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null; // unreadable entry, or storage unavailable
  }
}

/**
 * Record of a file: { record, changed }. `changed`: it was saved for another
 * content of the same path. Older records do not hold the
 * content: they were always saved under both keys, so the content is the same
 * when its own key exists.
 */
function find(prefix, file) {
  const byPath = read(pathKey(prefix, file));
  const byHash = read(hashKey(prefix, file));
  if (byPath && (byPath.content ? byPath.content === file.content : byHash)) return { record: byPath, changed: false };
  if (byHash) return { record: byHash, changed: false };
  return { record: byPath, changed: !!byPath };
}

function store(prefix, file, value) {
  const text = JSON.stringify({ ...value, updated: Date.now(), content: file.content });
  localStorage.setItem(pathKey(prefix, file), text);
  localStorage.setItem(hashKey(prefix, file), text);
}

/** True when data is kept for `path`, but for another content than `bytes`. */
export function isFileDataStale(path, bytes) {
  const file = { path: normPath(path), content: contentOf(bytes) };
  return PREFIXES.some((p) => find(p, file).changed);
}

/**
 * The file now loaded. `reuse`: what is kept for a former content of this
 * path is used for this one too (see isFileDataStale); otherwise it stays
 * under the key of the former content and the file starts without it.
 */
export function openFileData(path, bytes, reuse = false) {
  current = { path: normPath(path), content: contentOf(bytes) };
  declined = false;
  for (const prefix of PREFIXES) {
    const { record, changed } = find(prefix, current);
    if (!changed) continue;
    if (!reuse) {
      declined = true;
      continue;
    }
    try {
      store(prefix, current, record);
    } catch (err) {
      console.warn('Data of this file could not be kept:', err);
    }
  }
}

/** Record kept for the loaded file, or null. */
export function readFileData(prefix) {
  if (!current) return null;
  const { record, changed } = find(prefix, current);
  return changed ? null : record;
}

/** Saves the record of the loaded file (null: forgets it). Throws when the storage is full. */
export function writeFileData(prefix, value) {
  if (!current) return;
  if (declined) {
    // This path now belongs to the new content, for every kind of data: not
    // asked again. The former data stays under its own content.
    declined = false;
    for (const p of PREFIXES) if (find(p, current).changed) localStorage.removeItem(pathKey(p, current));
  }
  if (value) {
    store(prefix, current, value);
    prune(prefix);
  } else {
    localStorage.removeItem(pathKey(prefix, current));
    localStorage.removeItem(hashKey(prefix, current));
  }
}

/** The loaded file was saved in place: what is kept for it follows its new content. */
export function fileSavedInPlace(path, bytes) {
  if (!current || normPath(path) !== current.path) return;
  const records = PREFIXES.map((p) => [p, readFileData(p)]);
  current = { path: current.path, content: contentOf(bytes) };
  for (const [prefix, record] of records) {
    if (!record) continue;
    try {
      store(prefix, current, record);
    } catch (err) {
      console.warn('Data of this file could not be kept:', err);
    }
  }
}

/** Keeps at most MAX_FILES files (the oldest are forgotten). */
function prune(prefix) {
  const keys = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key?.startsWith(prefix)) keys.push(key);
  }
  if (keys.length <= MAX_FILES * 2) return;
  const entries = keys.map((key) => ({ key, updated: read(key)?.updated || 0 }));
  entries.sort((a, b) => a.updated - b.updated);
  entries.slice(0, entries.length - MAX_FILES * 2).forEach((e) => localStorage.removeItem(e.key));
}
