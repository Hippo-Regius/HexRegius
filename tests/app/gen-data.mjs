// Builds the synthetic test data of tests/app/run.mjs (copies; the original
// dumps are not touched).
//
//   node tests/app/gen-data.mjs <dataDir> <8 MiB dump> <dir with ori.bin, mod.bin, test.a2l>
import fs from 'node:fs';
import path from 'node:path';

const [, , outDir, bigDump, testsDir] = process.argv;
const P = (f) => path.join(outDir, f);
const win = (p) => path.resolve(p);

function fnv1a32(bytes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}
const info = (p, b) => ({ path: win(p), size: b.length, hash: fnv1a32(b) });
const hex = (b) => Buffer.from(b).toString('hex');

// 1. Big project: an 8 MiB real dump, every byte edited (one run of 8 Mi bytes).
const big = fs.readFileSync(bigDump);
fs.writeFileSync(P('big.bin'), big);
const bigEdited = Buffer.from(big.map((v) => v ^ 0xff));
fs.writeFileSync(P('big-expected.bin'), bigEdited);
const bigProject = {
  format: 'hexregius-project', version: 1, app: 'test', saved: new Date().toISOString(),
  file1: info(P('big.bin'), big), file2: null, mapDefs: {},
  bookmarks: [{ offset: 0x10, label: 'start' }, { offset: big.length - 1, label: 'last byte' }],
  edits: [{ offset: 0, hex: hex(bigEdited) }],
  a2l: null,
  view: { cursor: 0x7ffff0, view3d: {}, format: '16-bit LoHi', cols: '16', mapView: '3d' },
};
fs.writeFileSync(P('big.hxr'), JSON.stringify(bigProject, null, 1));

// 2. Compare, File 1 longer than File 2: ori.bin + 16 KiB vs mod.bin.
const ori = fs.readFileSync(path.join(testsDir, 'ori.bin'));
const mod = fs.readFileSync(path.join(testsDir, 'mod.bin'));
const tail = Buffer.alloc(16384);
for (let i = 0; i < tail.length; i++) tail[i] = (i * 7) & 0xff;
const long = Buffer.concat([ori, tail]);
fs.writeFileSync(P('long-f1.bin'), long);
// One isolated byte 00 -> FF (a change from a zero reference).
const short = Buffer.from(mod);
let z = 0x4000;
const same = (k) => ori[k] === mod[k];
while (z < mod.length - 16 && !(ori[z] === 0 && [-2, -1, 0, 1, 2].every((d) => same(z + d)))) z++;
if (z >= mod.length - 16) throw new Error('no zero zone in mod.bin');
short[z] = 0xff;
fs.writeFileSync(P('short-f2.bin'), short);
fs.writeFileSync(P('zero-offset.txt'), String(z));
fs.copyFileSync(path.join(testsDir, 'test.a2l'), P('test.a2l'));

// 3. Single file with the A2L: ori.bin, count of TORQUE_LIMIT's X axis
//    (0x1000, 8 points) edited to 6 in the project's unsaved edits.
fs.writeFileSync(P('a2l-dump.bin'), ori);

console.log(JSON.stringify({ big: big.length, long: long.length, short: mod.length, hxr: fs.statSync(P('big.hxr')).size }));
