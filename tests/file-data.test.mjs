// What is kept per file (file-data.js), with a Map in place of local storage.

import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { FILE_DATA, fileSavedInPlace, fnv1a32, isFileDataStale, openFileData, readFileData, writeFileData } from '../src/modules/file-data.js';

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
  key: (i) => [...store.keys()][i] ?? null,
  get length() {
    return store.size;
  },
};
beforeEach(() => store.clear());

const carA = Uint8Array.of(1, 2, 3, 4);
const carB = Uint8Array.of(9, 9, 9, 9);
const { bookmarks: BM, mapDefs: DEFS } = FILE_DATA;
const marks = () => readFileData(BM)?.bookmarks;

test('data follows the path and the content of a file', () => {
  openFileData('C:\\d\\a.bin', carA);
  writeFileData(BM, { bookmarks: ['A'] });
  // Same file, another case of the path.
  assert.equal(isFileDataStale('c:\\D\\A.BIN', carA), false);
  openFileData('c:\\D\\A.BIN', carA);
  assert.deepEqual(marks(), ['A']);
  // Moved: found by its content.
  openFileData('D:\\moved.bin', carA);
  assert.deepEqual(marks(), ['A']);
  // Unrelated file.
  openFileData('D:\\other.bin', carB);
  assert.equal(readFileData(BM), null);
});

test('another dump under the same path does not take the former data', () => {
  openFileData('read.bin', carA);
  writeFileData(BM, { bookmarks: ['A'] });
  writeFileData(DEFS, { defs: { 0: {} } });

  assert.equal(isFileDataStale('read.bin', carB), true);
  openFileData('read.bin', carB, false);
  assert.equal(readFileData(BM), null);
  // Until something is kept for the new content, the question is asked again.
  assert.equal(isFileDataStale('read.bin', carB), true);
  writeFileData(BM, { bookmarks: ['B'] });
  assert.equal(isFileDataStale('read.bin', carB), false);
  assert.equal(readFileData(DEFS), null);

  // The first dump is back: its data was not lost.
  assert.equal(isFileDataStale('read.bin', carA), false);
  openFileData('read.bin', carA);
  assert.deepEqual(marks(), ['A']);
  assert.ok(readFileData(DEFS));
});

test('the former data is used again when the user says so', () => {
  openFileData('read.bin', carA);
  writeFileData(BM, { bookmarks: ['A'] });
  openFileData('read.bin', carB, true);
  assert.deepEqual(marks(), ['A']);
  assert.equal(isFileDataStale('read.bin', carB), false, 'asked once');
});

test('a file saved in place keeps its data', () => {
  openFileData('a.bin', carA);
  writeFileData(BM, { bookmarks: ['A'] });
  fileSavedInPlace('copy.bin', carB); // another file: nothing changes
  assert.equal(isFileDataStale('a.bin', carB), true);
  fileSavedInPlace('A.bin', carB);
  assert.equal(isFileDataStale('a.bin', carB), false);
  writeFileData(BM, { bookmarks: ['A', 'later'] });
  openFileData('a.bin', carB);
  assert.deepEqual(marks(), ['A', 'later']);
});

test('records without a content fingerprint (older versions) are still read', () => {
  const old = JSON.stringify({ updated: 1, bookmarks: ['old'] });
  store.set(`${BM}path:a.bin`, old);
  store.set(`${BM}hash:${carA.length}:${fnv1a32(carA)}`, old);
  assert.equal(isFileDataStale('a.bin', carA), false);
  assert.equal(isFileDataStale('a.bin', carB), true);
  openFileData('a.bin', carA);
  assert.deepEqual(marks(), ['old']);
});

test('unreadable records are ignored, removal forgets both keys', () => {
  store.set(`${BM}path:a.bin`, '{broken');
  openFileData('a.bin', carA);
  assert.equal(readFileData(BM), null);
  writeFileData(BM, { bookmarks: ['A'] });
  writeFileData(BM, null);
  assert.equal(store.size, 0);
});

test('the oldest files are forgotten', () => {
  for (let i = 0; i < 305; i++) {
    openFileData(`f${i}.bin`, Uint8Array.of(i & 255, i >> 8));
    writeFileData(BM, { bookmarks: [i] });
  }
  assert.equal(store.size, 600);
  assert.deepEqual(marks(), [304]);
});
