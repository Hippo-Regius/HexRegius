// Builds the test data of tests/app/run.mjs in <dataDir>. Every file is
// synthetic (written here), so the test needs no dump kept on the side; the
// optional arguments replace the synthetic ones with real files (copies: the
// originals are not touched).
//
//   node tests/app/gen-data.mjs <dataDir> [8 MiB dump] [dir with ori.bin, mod.bin, test.a2l]
//
// Also writes <dataDir>/audit (large.hxr, curve.hxr), used by section 5.
import fs from 'node:fs';
import path from 'node:path';

const [, , outDir, bigDump, testsDir] = process.argv;
if (!outDir) {
  console.error('usage: node tests/app/gen-data.mjs <dataDir> [8 MiB dump] [dir with ori.bin, mod.bin, test.a2l]');
  process.exit(2);
}
fs.mkdirSync(path.join(outDir, 'audit'), { recursive: true });
const P = (f) => path.resolve(outDir, f);

function fnv1a32(bytes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}
const info = (p, b) => ({ path: path.resolve(p), size: b.length, hash: fnv1a32(b) });
const hex = (b) => Buffer.from(b).toString('hex');
const project = (fields) => ({
  format: 'hexregius-project', version: 1, app: 'test', saved: new Date().toISOString(),
  file2: null, mapDefs: {}, bookmarks: [], edits: [], a2l: null,
  view: { cursor: 0, view3d: {}, format: '16-bit LoHi', cols: '16', mapView: '3d' },
  ...fields,
});
// Deterministic pseudo-random bytes (same data on every run).
function noise(len, seed) {
  const b = Buffer.alloc(len);
  let x = seed >>> 0;
  for (let i = 0; i < len; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    b[i] = x >>> 24;
  }
  return b;
}

// ------------------------------------------------------- 1. Big project
// An 8 MiB dump, every byte edited (one run of 8 Mi bytes).
const big = bigDump ? fs.readFileSync(bigDump) : noise(8 * 1024 * 1024, 1);
fs.writeFileSync(P('big.bin'), big);
const bigEdited = Buffer.from(big.map((v) => v ^ 0xff));
fs.writeFileSync(P('big-expected.bin'), bigEdited);
fs.writeFileSync(
  P('big.hxr'),
  JSON.stringify(
    project({
      file1: info(P('big.bin'), big),
      bookmarks: [{ offset: 0x10, label: 'start' }, { offset: big.length - 1, label: 'last byte' }],
      edits: [{ offset: 0, hex: hex(bigEdited) }],
      view: { cursor: 0x7ffff0, view3d: {}, format: '16-bit LoHi', cols: '16', mapView: '3d' },
    }),
    null,
    1
  )
);

// ------------------------------------- Synthetic ORI / MOD (64 KiB) and A2L
// ECU addresses 0x80000000 + offset. Layout of the curves and maps: point
// counts, axes, then values, all 16-bit LoHi (Bosch style).
const EPK = '40/1/MED17/1/HEXREGIUS_TEST//T1/D1/010126/';
function synthetic() {
  const ori = Buffer.alloc(0x10000);
  noise(0x9000, 7).copy(ori, 0x7000); // code-like bytes at the end
  ori.write('HEXREGIUS TEST ECU', 0x20, 'latin1');
  ori.write(EPK, 0x100, 'latin1');
  const chars = [];
  // TORQUE_LIMIT: X count (8) at 0x1000, axis rpm, values Nm.
  const curve = (name, off, n, axis, value) => {
    ori.writeUInt16LE(n, off);
    for (let i = 0; i < n; i++) ori.writeUInt16LE(axis(i), off + 2 + 2 * i);
    for (let i = 0; i < n; i++) ori.writeUInt16LE(value(i), off + 2 + 2 * n + 2 * i);
    chars.push(`/begin CHARACTERISTIC ${name} "${name}" CURVE 0x${(0x80000000 + off).toString(16).toUpperCase()} RL_CURVE 0 CM_RAW 0 65535
   /begin AXIS_DESCR STD_AXIS NO_INPUT_QUANTITY CM_RAW ${n} 0 65535 /end AXIS_DESCR
  /end CHARACTERISTIC`);
  };
  curve('TORQUE_LIMIT', 0x1000, 8, (i) => 1000 + 500 * i, (i) => 2000 + 150 * i);
  curve('BOOST_LIMIT', 0x1100, 10, (i) => 800 + 400 * i, (i) => 1000 + 90 * i);
  // 16x16 maps: smooth surfaces.
  const map = (name, off, scale) => {
    const nx = 16, ny = 16;
    ori.writeUInt16LE(nx, off);
    ori.writeUInt16LE(ny, off + 2);
    let p = off + 4;
    for (let i = 0; i < nx; i++, p += 2) ori.writeUInt16LE(500 + 250 * i, p);
    for (let j = 0; j < ny; j++, p += 2) ori.writeUInt16LE(100 * (j + 1), p);
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++, p += 2) ori.writeUInt16LE(Math.round(scale * (200 + 30 * i + 20 * j + 2 * i * j)), p);
    chars.push(`/begin CHARACTERISTIC ${name} "${name}" MAP 0x${(0x80000000 + off).toString(16).toUpperCase()} RL_MAP 0 CM_RAW 0 65535
   /begin AXIS_DESCR STD_AXIS NO_INPUT_QUANTITY CM_RAW ${nx} 0 65535 /end AXIS_DESCR
   /begin AXIS_DESCR STD_AXIS NO_INPUT_QUANTITY CM_RAW ${ny} 0 65535 /end AXIS_DESCR
  /end CHARACTERISTIC`);
    return { values: off + 4 + 2 * (nx + ny), count: nx * ny };
  };
  const maps = [map('INJ_QUANTITY', 0x2000, 1), map('IGN_ANGLE', 0x2400, 0.5), map('LAMBDA_TARGET', 0x2800, 2), map('RAIL_PRESSURE', 0x3000, 3)];
  // 0x6000-0x6FFF stays zero (the isolated 00 -> FF change of section 2).

  // MOD: two maps raised by 10 %, a few bytes of code changed.
  const mod = Buffer.from(ori);
  for (const m of [maps[0], maps[3]]) {
    for (let k = 0; k < m.count; k++) {
      const o = m.values + 2 * k;
      mod.writeUInt16LE(Math.min(0xffff, Math.round(ori.readUInt16LE(o) * 1.1)), o);
    }
  }
  for (const o of [0x8123, 0x9abc, 0xc000]) mod[o] ^= 0x5a;

  const a2l = `/* HexRegius app test (synthetic) */
ASAP2_VERSION 1 61
/begin PROJECT HEXREGIUS_TEST ""
 /begin MODULE ECU ""
  /begin MOD_PAR "" ADDR_EPK 0x80000100 EPK "${EPK}" /end MOD_PAR
  /begin MOD_COMMON "" BYTE_ORDER MSB_LAST ALIGNMENT_BYTE 1 ALIGNMENT_WORD 2 /end MOD_COMMON
  /begin COMPU_METHOD CM_RAW "" IDENTICAL "%6.0" "" /end COMPU_METHOD
  /begin RECORD_LAYOUT RL_CURVE NO_AXIS_PTS_X 1 UWORD AXIS_PTS_X 2 UWORD INDEX_INCR DIRECT FNC_VALUES 3 UWORD COLUMN_DIR DIRECT /end RECORD_LAYOUT
  /begin RECORD_LAYOUT RL_MAP NO_AXIS_PTS_X 1 UWORD NO_AXIS_PTS_Y 2 UWORD AXIS_PTS_X 3 UWORD INDEX_INCR DIRECT AXIS_PTS_Y 4 UWORD INDEX_INCR DIRECT FNC_VALUES 5 UWORD ROW_DIR DIRECT /end RECORD_LAYOUT
  ${chars.join('\n  ')}
 /end MODULE
/end PROJECT
`;
  return { ori, mod, a2l };
}

const gen = testsDir
  ? {
      ori: fs.readFileSync(path.join(testsDir, 'ori.bin')),
      mod: fs.readFileSync(path.join(testsDir, 'mod.bin')),
      a2l: fs.readFileSync(path.join(testsDir, 'test.a2l'), 'latin1'),
    }
  : synthetic();
const { ori, mod } = gen;
fs.writeFileSync(P('ori.bin'), ori);
fs.writeFileSync(P('mod.bin'), mod);
fs.writeFileSync(P('test.a2l'), gen.a2l, 'latin1');

// ------------------------------- 2. Compare, File 1 longer than File 2
// ori.bin + 16 KiB vs mod.bin.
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

// ---------------------------------------- 3. Single file with the A2L
// ori.bin; the test edits the count of TORQUE_LIMIT's X axis (0x1000, 8
// points) to 6 before importing.
fs.writeFileSync(P('a2l-dump.bin'), ori);

// ------------------------------------- 5. Audit reproduction projects
// large.hxr: 4 MiB of zeros, one byte in two edited (one run of 4,194,303
// bytes, edited bytes at even offsets).
const A = (f) => P(path.join('audit', f));
const zeros = Buffer.alloc(4 * 1024 * 1024);
fs.writeFileSync(A('zeros-4m.bin'), zeros);
const run = Buffer.alloc(zeros.length - 1);
for (let i = 0; i < run.length; i += 2) run[i] = 0x5a;
fs.writeFileSync(A('large.hxr'), JSON.stringify(project({ file1: info(A('zeros-4m.bin'), zeros), edits: [{ offset: 0, hex: hex(run) }] })));
// curve.hxr: A2L curve SAMPLE at 0x40 (count, axis, values: 8-bit) saved
// with 2 points, its count edited to 3 in the project: the values move to
// 0x44 (count 0x40, axis 0x41-0x43).
const curveBin = Buffer.alloc(0x100);
Buffer.from([2, 10, 20, 1, 2]).copy(curveBin, 0x40);
fs.writeFileSync(A('curve.bin'), curveBin);
fs.writeFileSync(
  A('curve.a2l'),
  `/begin PROJECT P ""
 /begin MODULE M ""
  /begin COMPU_METHOD CM_RAW "" IDENTICAL "%6.0" "" /end COMPU_METHOD
  /begin RECORD_LAYOUT RL NO_AXIS_PTS_X 1 UBYTE AXIS_PTS_X 2 UBYTE INDEX_INCR DIRECT FNC_VALUES 3 UBYTE COLUMN_DIR DIRECT /end RECORD_LAYOUT
  /begin CHARACTERISTIC SAMPLE "sample curve" CURVE 0x40 RL 0 CM_RAW 0 255
   /begin AXIS_DESCR STD_AXIS NO_INPUT_QUANTITY CM_RAW 8 0 255 /end AXIS_DESCR
  /end CHARACTERISTIC
 /end MODULE
/end PROJECT
`
);
fs.writeFileSync(
  A('curve.hxr'),
  JSON.stringify(
    project({
      file1: info(A('curve.bin'), curveBin),
      edits: [{ offset: 0x40, hex: '03' }],
      a2l: { path: A('curve.a2l'), base: 0 },
      // Saved with the map table shown: the test reads the curve there.
      view: { cursor: 0, view3d: {}, format: '8-bit', cols: '16', mapView: 'table' },
    }),
    null,
    1
  )
);

// ------------------------------------------- 10. TunerPro XDF (read only)
// xdf-dump.bin (512 bytes, 16-bit LoHi): map axis 1000 / 2000 / 3000 at
// 0x40, map 2×3 at 0x100, constant 0x0100 at 0x50, flag byte 0x05 at 0x60.
// test.xdf: the map, the constant (655.36 / X: 2.560 s), the flag (mask
// 0x04: set) and a patch (listed, not supported). bad.xdf does not parse.
const xdfBin = Buffer.alloc(0x200);
[1000, 2000, 3000].forEach((v, k) => xdfBin.writeUInt16LE(v, 0x40 + 2 * k));
[1, 2, 3, 0xffff, 5, 6].forEach((v, k) => xdfBin.writeUInt16LE(v, 0x100 + 2 * k));
xdfBin.writeUInt16LE(0x0100, 0x50);
xdfBin[0x60] = 0x05;
fs.writeFileSync(P('xdf-dump.bin'), xdfBin);
fs.writeFileSync(
  P('test.xdf'),
  `<!-- Written by gen-data.mjs -->
<XDFFORMAT version="1.70">
<XDFHEADER>
  <deftitle>HexRegius test XDF</deftitle>
  <description>Synthetic definition</description>
  <BASEOFFSET offset="0" subtract="0" />
  <REGION type="0xFFFFFFFF" startaddress="0x0" size="0x200" regionflags="0x0" name="Binary File" desc="" />
  <CATEGORY index="0x0" name="Ignition" />
  <CATEGORY index="0x1" name="Fuel" />
</XDFHEADER>
<XDFTABLE uniqueid="0x10" flags="0x30">
  <title>Ignition map</title>
  <description>Timing base</description>
  <CATEGORYMEM index="0" category="1" />
  <XDFAXIS id="x" uniqueid="0x0">
    <EMBEDDEDDATA mmedtypeflags="0x02" mmedaddress="0x40" mmedelementsizebits="16" mmedmajorstridebits="16" mmedminorstridebits="0" />
    <units>rpm</units><indexcount>3</indexcount><decimalpl>0</decimalpl>
    <embedinfo type="1" />
    <MATH equation="X"><VAR id="X" /></MATH>
  </XDFAXIS>
  <XDFAXIS id="y" uniqueid="0x0">
    <EMBEDDEDDATA mmedelementsizebits="16" mmedmajorstridebits="-32" />
    <units>load</units><indexcount>2</indexcount>
    <LABEL index="0" value="Low" /><LABEL index="1" value="High" />
    <MATH equation="X"><VAR id="X" /></MATH>
  </XDFAXIS>
  <XDFAXIS id="z">
    <EMBEDDEDDATA mmedtypeflags="0x03" mmedaddress="0x100" mmedelementsizebits="16" mmedrowcount="2" mmedcolcount="3" mmedmajorstridebits="0" mmedminorstridebits="0" />
    <units>deg</units><decimalpl>1</decimalpl><outputtype>1</outputtype>
    <MATH equation="X/2"><VAR id="X" /></MATH>
  </XDFAXIS>
</XDFTABLE>
<XDFCONSTANT uniqueid="0x20">
  <title>Injector</title>
  <CATEGORYMEM index="0" category="2" />
  <EMBEDDEDDATA mmedtypeflags="0x02" mmedaddress="0x50" mmedelementsizebits="16" />
  <units>s</units><decimalpl>3</decimalpl>
  <MATH equation="655.36 / X"><VAR id="X" /></MATH>
</XDFCONSTANT>
<XDFFLAG uniqueid="0x30">
  <title>Switch</title>
  <EMBEDDEDDATA mmedaddress="0x60" mmedelementsizebits="8" />
  <mask>0x04</mask>
</XDFFLAG>
<XDFPATCH uniqueid="0x40">
  <title>Patch</title>
  <XDFPATCHENTRY name="e" address="0x30" datasize="0x2" patchdata="0102" basedata="0000" />
</XDFPATCH>
</XDFFORMAT>
`
);
fs.writeFileSync(P('bad.xdf'), '<XDFFORMAT version="1.70"><XDFHEADER><deftitle>broken');

console.log(JSON.stringify({ big: big.length, long: long.length, short: mod.length, zero: z, hxr: fs.statSync(P('big.hxr')).size }));
