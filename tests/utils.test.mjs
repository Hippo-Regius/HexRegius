// Regression tests of the frontend's pure helpers (utils.js has no imports:
// it runs in Node as is). Run with `npm test`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  binaryName,
  changelogBetween,
  changelogSections,
  compareVersions,
  decimalBytes,
  deltaAxis,
  evalProgram,
  familyKey,
  hexToBytes,
  isHexRun,
  mapValueBytes,
  normalizeMaps,
  parseHexBytes,
  parseOffset,
  patchZones,
  pctChange,
  renderNotes,
  sameEcuType,
  staleChanges,
  whatsNewOf,
} from '../src/modules/utils.js';

test('project edit runs of millions of bytes are validated without a stack overflow', () => {
  // A single run of 16 MiB (a whole dump changed): the former check
  // /^([0-9a-f]{2})*$/ threw "Maximum call stack size exceeded" from ~8 MiB.
  const big = 'a5'.repeat(16 * 1024 * 1024);
  assert.equal(isHexRun(big), true);
  assert.equal(isHexRun(`${big}0`), false, 'odd number of digits');
  assert.equal(isHexRun(`${big}zz`), false, 'not hex');
  assert.equal(isHexRun(''), true);
  assert.equal(isHexRun(null), false);
});

test('no percentage from a zero reference, sign kept', () => {
  assert.equal(pctChange(0, 7), null);
  assert.equal(pctChange(0, 0), null);
  assert.equal(pctChange(100, 50), -50);
  assert.equal(pctChange(-100, -50), 50);
  assert.equal(pctChange(null, 3), null);
});

test('signed engine maps are labelled 16S, unsigned ones 16U', () => {
  const [s, u, a] = normalizeMaps([
    { offset: 0, suggested_rows: 2, suggested_cols: 8, signed: true },
    { offset: 64, suggested_rows: 2, suggested_cols: 8, signed: false },
    { offset: 128, rows: 1, cols: 4, data_width: '8U', signed: true },
  ]);
  assert.equal(s.data_width, '16S');
  assert.equal(u.data_width, '16U');
  assert.equal(a.data_width, '8U', 'an explicit width is kept');
  assert.equal(s.rows, 2);
  assert.equal(s.cols, 8);
});

test('a map of one byte per cell is read and labelled 8-bit', () => {
  const [bytes, words] = normalizeMaps([
    { offset: 0, length: 99, suggested_rows: 9, suggested_cols: 11 },
    { offset: 0, length: 100, suggested_rows: 5, suggested_cols: 10 },
  ]);
  assert.deepEqual([bytes.data_width, mapValueBytes(bytes)], ['8U', 1]);
  assert.deepEqual([words.data_width, mapValueBytes(words)], ['16U', 2]);
});

test('offsets: every character must be a digit of the base', () => {
  assert.equal(parseOffset('1000', 'hex'), 0x1000);
  assert.equal(parseOffset('1000', 'dec'), 1000);
  assert.equal(parseOffset(' 0x1F ', 'dec'), 0x1f, '0x forces hex');
  for (const [text, radix] of [['10O0', 'hex'], ['1G', 'hex'], ['12F', 'dec'], ['-5', 'dec'], ['0x', 'hex'], ['', 'hex'], [null, 'dec'], ['1 000', 'dec']]) {
    assert.ok(Number.isNaN(parseOffset(text, radix)), `${text} (${radix})`);
  }
});

test('ECU types: a maker without a model is not a difference', () => {
  assert.equal(familyKey('Bosch EDC17_C46'), familyKey('EDC17C46'));
  assert.equal(sameEcuType('Continental SID310', 'Continental'), true);
  assert.equal(sameEcuType('Continental', 'Siemens SID803'), true);
  assert.equal(sameEcuType('Continental', 'Bosch EDC17C46'), false);
  assert.equal(sameEcuType('EDC17', 'Bosch EDC17_C46'), true);
  assert.equal(sameEcuType('EDC17C6', 'EDC17C64'), false);
});

test('one hex grammar for paste, find and replace', () => {
  assert.deepEqual(parseHexBytes('0xAA 0xBB').bytes, [0xaa, 0xbb]);
  assert.deepEqual(parseHexBytes('AA,BB;CC').bytes, [0xaa, 0xbb, 0xcc]);
  assert.ok(parseHexBytes('AA ZZ').error);
  assert.ok(parseHexBytes('AAB').error);
});

test('decimal find values become bytes in the chosen format', () => {
  assert.deepEqual(decimalBytes('1500', '16-bit HiLo').bytes, [0x05, 0xdc]);
  assert.deepEqual(decimalBytes('1500', '16-bit LoHi').bytes, [0xdc, 0x05]);
  assert.deepEqual(decimalBytes('-1', '16-bit LoHi').bytes, [0xff, 0xff]);
  assert.deepEqual(decimalBytes('65535', '16-bit LoHi').bytes, [0xff, 0xff]);
  assert.deepEqual(decimalBytes('123456', '32-bit HiLo').bytes, [0x00, 0x01, 0xe2, 0x40]);
  assert.deepEqual(decimalBytes('123456', '32-bit LoHi').bytes, [0x40, 0xe2, 0x01, 0x00]);
  assert.deepEqual(decimalBytes('200 -56', '8-bit').bytes, [0xc8, 0xc8]);
  assert.deepEqual(decimalBytes('1,5', 'float HiLo').bytes, [0x3f, 0xc0, 0x00, 0x00]);
  assert.deepEqual(decimalBytes('1.5', 'float LoHi').bytes, [0x00, 0x00, 0xc0, 0x3f]);
  assert.deepEqual(decimalBytes('10; 20', '16-bit HiLo').bytes, [0, 10, 0, 20]);
  assert.deepEqual(decimalBytes('', '16-bit HiLo').bytes, []);
  assert.ok(decimalBytes('65536', '16-bit LoHi').error, 'out of range');
  assert.ok(decimalBytes('-129', '8-bit').error, 'out of range');
  assert.ok(decimalBytes('1.5', '16-bit LoHi').error, 'not an integer');
  assert.ok(decimalBytes('0x10', '16-bit LoHi').error, 'hex is not decimal');
  assert.ok(decimalBytes('1e39', 'float LoHi').error, 'beyond float range');
});

test('images opened from .hex / .s19 are saved under a .bin name', () => {
  assert.equal(binaryName('edited_flash.HEX'), 'edited_flash.bin');
  assert.equal(binaryName('C:\d\ecu_patched.s19'), 'C:\d\ecu_patched.bin');
  assert.equal(binaryName('edited_dump.ori'), 'edited_dump.ori');
  assert.equal(binaryName('hex.bin'), 'hex.bin');
});

test('XDF conversion programs give the physical value, never a guess', () => {
  // 655.36 / X: the program xdf.rs makes of a non-linear equation.
  assert.equal(evalProgram([655.36, 'x', '/'], 256), 2.56);
  // (X*2+40)*5/9-40 evaluated in order.
  assert.equal(evalProgram(['x', 2, '*', 40, '+', 5, '*', 9, '/', 40, '-'], 50), ((50 * 2 + 40) * 5) / 9 - 40);
  assert.equal(evalProgram(['x', 'neg'], 3), -3);
  assert.equal(evalProgram(['x', 'abs'], -3), 3);
  assert.equal(evalProgram(['x', 10, 'min'], 12), 10);
  assert.equal(evalProgram(['x', 10, 'max'], 12), 12);
  assert.equal(evalProgram(['x', 128, '>=', 'x', 256, '-', 'x', 'if'], 200), -56, 'if(X >= 128; X - 256; X)');
  assert.equal(evalProgram(['x', 128, '>=', 'x', 256, '-', 'x', 'if'], 100), 100);
  assert.equal(evalProgram(['x', 3, '%'], 7), 1);
  assert.equal(evalProgram([1, 2, '<', 3, 3, '==', '&&'], 0), 1);
  assert.equal(evalProgram([0, 1, '||', 2, 2, '!=', '&&'], 0), 0);
  // Bitwise operations on whole, non-negative values (exact up to 2^53).
  assert.equal(evalProgram(['x', 0xff00, '&', 8, '>>'], 0x1234), 0x12);
  assert.equal(evalProgram(['x', 1, '|'], 2), 3);
  assert.equal(evalProgram(['x', 4, '<<'], 3), 48);
  assert.equal(evalProgram(['x', 0xffff_ffff, '&'], 2 ** 52 + 7), 7, 'past 32 bits');
  assert.ok(Number.isNaN(evalProgram(['x', 1, '&'], -1)), 'negative operand: sign extension unknown');
  assert.ok(Number.isNaN(evalProgram(['x', 1, '|'], 1.5)), 'fraction');
  assert.ok(Number.isNaN(evalProgram(['x', 64, '<<'], 1)), 'shift past 63');
  // Division by zero is not a number to show.
  assert.equal(evalProgram([1, 'x', '/'], 0), Infinity);
  assert.ok(Number.isNaN(evalProgram(['x', 0, '%'], 5)));
});

test('broken XDF conversion programs give NaN', () => {
  assert.ok(Number.isNaN(evalProgram(['+'], 1)), 'stack too short');
  assert.ok(Number.isNaN(evalProgram([1, 2], 1)), 'leftover value');
  assert.ok(Number.isNaN(evalProgram([], 1)));
  assert.ok(Number.isNaN(evalProgram(['x', '??'], 1)), 'unknown code');
  assert.ok(Number.isNaN(evalProgram(['x', 'constructor'], 1)), 'not an operation');
  assert.ok(Number.isNaN(evalProgram(['x', null, '+'], 1)), 'a NaN serialized as null');
  assert.ok(Number.isNaN(evalProgram(null, 1)));
  assert.ok(Number.isNaN(evalProgram(['x'], null)), 'no raw value');
  assert.ok(Number.isNaN(evalProgram(new Array(2000).fill(1), 1)), 'too long');
  assert.ok(Number.isNaN(evalProgram([Number.NaN, 'abs'], 1)));
});

test('versions are compared number by number', () => {
  assert.equal(compareVersions('1.0.0', '0.9.0'), 1);
  assert.equal(compareVersions('0.10.0', '0.9.0'), 1, 'not as text');
  assert.equal(compareVersions('v1.2.3', '1.2.3'), 0);
  assert.equal(compareVersions('1.2.3', '1.2.10'), -1);
  assert.equal(compareVersions('2.0.0', null), 1);
});

const CHANGELOG = `# Changelog

Intro text, not a version.

## 1.1.0 — 2027-01-02

- Second
  continued

## v1.0.0

- **First** with \`code\`

## 0.9.0
`;

test('changelog sections and the notes between two versions', () => {
  const s = changelogSections(CHANGELOG);
  assert.deepEqual(s.map((x) => x.version), ['1.1.0', '1.0.0', '0.9.0']);
  assert.equal(s[1].text, '- **First** with `code`');
  assert.equal(s[2].text, '', 'empty section');
  assert.deepEqual(changelogBetween(CHANGELOG, '0.9.0', '1.1.0').map((x) => x.version), ['1.1.0', '1.0.0'], 'skipped versions too, newest first');
  assert.deepEqual(changelogBetween(CHANGELOG, '1.0.0', '1.0.0'), [], 'same version: nothing');
  assert.deepEqual(changelogBetween(CHANGELOG, null, '1.0.0').map((x) => x.version), ['1.0.0'], 'unknown previous version: this one only');
  assert.deepEqual(changelogBetween(CHANGELOG, '0.9.0', '1.0.0').map((x) => x.version), ['1.0.0'], 'nothing newer than the running app');
});

test("the What's new part of release notes", () => {
  const notes = "### What's new\n\n- A\n- B\n\n### Install\n\nDownload it.";
  assert.equal(whatsNewOf(notes), '- A\n- B');
  assert.equal(whatsNewOf('### Install\n\nDownload it.'), '', 'older releases: none');
  assert.equal(whatsNewOf(null), '');
  assert.equal(whatsNewOf("### What's new\n- only"), '- only', 'up to the end');
});

test('release notes rendered as escaped HTML', () => {
  assert.equal(renderNotes('- **Bold** and `x`\n- Second\n  line'), '<ul><li><strong>Bold</strong> and <code>x</code></li><li>Second line</li></ul>');
  assert.equal(renderNotes('#### Title\nSome\ntext'), '<h4>Title</h4><p>Some text</p>');
  assert.equal(renderNotes('- <img src=x onerror=alert(1)>'), '<ul><li>&lt;img src=x onerror=alert(1)&gt;</li></ul>', 'never markup from the notes');
  assert.equal(renderNotes('[site](javascript:alert(1))'), '<p>site</p>', 'links keep their text only');
  assert.equal(renderNotes(''), '');
});

test('CHANGELOG.md has notes for the version of package.json', async () => {
  const fs = await import('node:fs');
  const md = fs.readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
  const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const s = changelogSections(md).find((x) => x.version === version);
  assert.ok(s && s.text, `no "## ${version}" section with notes in CHANGELOG.md`);
});

test('axis of an 8-bit ECU: steps that end at 256', () => {
  const rpm = deltaAxis(Uint8Array.from([7, 13, 12, 13, 12, 13, 12, 13, 12, 13, 12, 106])).map((v) => v * 40);
  assert.deepEqual(rpm, [720, 1000, 1520, 2000, 2520, 3000, 3520, 4000, 4520, 5000, 5520, 6000]);
  assert.deepEqual(deltaAxis([100, 156]), [0, 100], 'the whole range');
  assert.equal(deltaAxis([200, 100]), null, 'more than 256: not an axis');
  assert.equal(deltaAxis([]), null);
});

test('changes proposed by an extension are refused where the file was edited since', () => {
  assert.deepEqual([...hexToBytes('00fFA5')], [0, 255, 165]);
  const bytes = Uint8Array.from([1, 2, 3, 4]);
  const a = { offset: 0, before: '0102' };
  const b = { offset: 2, before: '0304' };
  assert.deepEqual(staleChanges(bytes, [a, b]), []);
  bytes[3] = 9;
  assert.deepEqual(staleChanges(bytes, [a, b]), [b]);
  const past = { offset: 3, before: '0900' };
  assert.deepEqual(staleChanges(bytes, [past]), [past]);
});

test('patch zones: changes grouped, widened to the map that holds them, merged', () => {
  const ori = new Uint8Array(256);
  const mod = ori.slice();
  mod[0x10] = 1; // 0x10..0x14 inside map A (0x08, 32 bytes)
  mod[0x13] = 1;
  mod[0x24] = 1; // second zone of map A: one zone for the map
  mod[0x60] = 1; // 0x60 and 0x6F: 15 bytes apart, one zone outside any map
  mod[0x6f] = 1;
  mod[0xa0] = 1; // a short zone outside any map: a checksum?
  mod[0xc0] = 1; // inside B and inside C (smaller): named by C
  mod[0xf8] = 1; // inside D, which would end outside the file: not widened
  const maps = [
    { offset: 0x08, length: 32, name: 'A', description: 'a', format: '16-bit LoHi', cols: 4, rows: 4 },
    { offset: 0xb0, length: 64, name: 'B' },
    { offset: 0xc0, length: 2, name: 'C', format: '8-bit', cols: 2, rows: 1 },
    { offset: 0xf0, length: 32, name: 'D' },
  ];
  const z = patchZones(ori, mod, maps);
  assert.deepEqual(
    z.map((x) => [x.offset, x.length, x.changed, x.name, x.small]),
    [
      [0x08, 32, 3, 'A', false],
      [0x60, 16, 2, 'Zone 0x000060', false],
      [0xa0, 1, 1, 'Zone 0x0000A0', true],
      [0xc0, 2, 1, 'C', false],
      [0xf8, 1, 1, 'Zone 0x0000F8', true],
    ]
  );
  assert.deepEqual([z[0].format, z[0].cols, z[0].rows, z[0].description], ['16-bit LoHi', 4, 4, 'a']);
  assert.equal(z[1].format, undefined);

  // A change that crosses two maps once widened: one zone, no shape.
  const two = ori.slice();
  two[0x0f] = 1;
  two[0x10] = 1;
  const crossing = [
    { offset: 0x00, length: 0x10, name: 'X', format: '8-bit', cols: 16, rows: 1 },
    { offset: 0x10, length: 0x10, name: 'Y', format: '8-bit', cols: 16, rows: 1 },
    { offset: 0x0f, length: 2, name: 'W' },
  ];
  assert.deepEqual(
    patchZones(ori, two, crossing).map((x) => [x.offset, x.length, x.name, x.format]),
    [[0x0f, 2, 'W', undefined]]
  );
  assert.deepEqual(
    patchZones(ori, two, crossing.slice(0, 2)).map((x) => [x.offset, x.length, x.name]),
    [[0x0f, 2, 'Zone 0x00000F']]
  );
  assert.deepEqual(patchZones(ori, ori, maps), []);
});
