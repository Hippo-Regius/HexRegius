// Functional tests in the real Windows app (release exe), driven through the
// WebView2 DevTools protocol. Dialogs are answered by a hook on the Tauri IPC
// (test paths instead of the native dialogs); the bytes are checked on disk.
// Not part of `npm test` (needs the built app and a Windows desktop).
//
//   npx tauri build --no-bundle
//   node tests/app/gen-data.mjs <dataDir>      (synthetic data, see its header)
//   node tests/app/run.mjs src-tauri/target/release/hexregius.exe <dataDir> [port]
//
// ONLY="6" runs only the listed sections (section 6, decimal find, needs no
// test data: ONLY=6 with an empty dataDir works). Section 10: TunerPro XDF
// import (synthetic data of gen-data.mjs). Section 11: "What's new" windows
// (update installed, update found: the updater's check is answered by the
// hook), run last as it reloads the page. Section 12: another dump under the
// same path, offsets typed, a .hex cut short, 16-bit difference zones (its
// files are written by the section itself).
// Optional: ECU_SPEC=<spec.json> runs sections 7 (ECU type / HW / SW shown for
// real dumps), 8 (A2L imported on its flash) and 9 (the same flashes opened
// from their .hex / .s19, "src" in the a2l entries): format in section 7.
// Optional: SIGNED_DUMPS="<dump>;<dump>" checks the 16S / 16U map labels on
// real dumps. The app runs with its own WebView2 profile in <dataDir>: the
// bookmarks / recent files of the installed app are not touched.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [, , exe, dataDir, portArg = '9333'] = process.argv;
const port = Number(portArg);
const D = (f) => path.resolve(dataDir, f);
const profile = path.resolve(dataDir, `profile-${port}`);
fs.rmSync(profile, { recursive: true, force: true });
for (const f of ['out-big.bin', 'cmp.hxr', 'a2l.hxr', 'xdf.hxr', 'report.txt']) fs.rmSync(D(f), { force: true });

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

const app = spawn(exe, [], {
  env: {
    ...process.env,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
    WEBVIEW2_USER_DATA_FOLDER: profile,
  },
  stdio: 'ignore',
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function connect() {
  for (let i = 0; i < 100; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((t) => t.type === 'page');
      if (page) return page.webSocketDebuggerUrl;
    } catch {
      /* not up yet */
    }
    await sleep(300);
  }
  throw new Error('DevTools endpoint not reachable');
}

let ws;
let seq = 0;
const pending = new Map();
function send(method, params = {}) {
  const id = ++seq;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}
async function js(expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(`page: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
  return r.result.value;
}
async function until(expr, what, timeout = 60000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await js(expr);
    if (v) return v;
    await sleep(150);
  }
  throw new Error(`timeout waiting for ${what}`);
}
const status = () => js(`document.getElementById('status-text').textContent`);
const clearStatus = () => js(`document.getElementById('status-text').textContent = ''`);
const text = (id) => js(`document.getElementById(${JSON.stringify(id)})?.textContent ?? null`);

/** Hook: dialogs answered from a queue, A2L results and buffers recorded. */
const HOOK = `(() => {
  if (window.__T) return 'already';
  const T = (window.__T = { queue: [], dialogs: [], a2l: [], loads: [], errors: [] });
  window.addEventListener('error', (e) => T.errors.push(String(e.message)));
  window.addEventListener('unhandledrejection', (e) => T.errors.push(String(e.reason?.message || e.reason)));
  const origFetch = window.fetch.bind(window);
  const reply = (v) => new Response(JSON.stringify(v), { status: 200, headers: { 'Content-Type': 'application/json', 'Tauri-Response': 'ok' } });
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    if (!url.startsWith('http://ipc.localhost/')) return origFetch(input, init);
    const cmd = decodeURIComponent(url.slice('http://ipc.localhost/'.length).split('?')[0]);
    let args = null;
    try { args = typeof init?.body === 'string' ? JSON.parse(init.body) : null; } catch {}
    if (cmd === 'plugin:dialog|open' || cmd === 'plugin:dialog|save') { const p = T.queue.shift() ?? null; T.dialogs.push([cmd, p, args?.options?.defaultPath ?? null]); return reply(p); }
    // The official repository: recorded, the browser is not opened.
    if (cmd === 'cmd_open_repo') { T.repo = (T.repo || 0) + 1; return reply(null); }
    // Section 11: the update "found" by the updater, set by the test.
    if (cmd === 'plugin:updater|check' && 'fakeUpdate' in T) return reply(T.fakeUpdate);
    if (cmd === 'plugin:dialog|ask' || cmd === 'plugin:dialog|confirm') { T.dialogs.push([cmd, args?.message]); return reply(true); }
    if (cmd === 'plugin:dialog|message') {
      // ask() / confirm() are messages with buttons: answer "yes" with the
      // dialog's own label (Yes, Ok or a custom okLabel).
      const b = args?.buttons;
      const yes = b === 'YesNo' || b === 'YesNoCancel' ? 'Yes' : b?.OkCancelCustom ? b.OkCancelCustom[0] : b?.YesNoCancelCustom ? b.YesNoCancelCustom[0] : b?.OkCustom ? b.OkCustom : 'Ok';
      // T.refuse (set by the test): the next question is answered "no".
      const no = T.refuse && b?.OkCancelCustom ? b.OkCancelCustom[1] : null;
      if (no) T.refuse = false;
      T.dialogs.push([cmd, args?.message, no ?? yes]);
      return reply(no ?? yes);
    }
    const res = await origFetch(input, init);
    if (cmd === 'cmd_import_a2l' || cmd === 'cmd_load_binaries') {
      try {
        const r = await res.clone().json();
        if (cmd === 'cmd_import_a2l' && r && r.entries) T.a2l.push({ base: r.base, detected: r.base_detected, candidates: r.base_candidates, chars: r.characteristics, skipped: r.skipped, epk: r.epk ?? null, entries: r.entries.map((e) => ({ name: e.name, offset: e.offset, cols: e.cols, rows: e.rows })) });
        if (cmd === 'cmd_load_binaries' && r) T.loads.push((r.map_candidates ?? r.maps ?? []).map((m) => ({ offset: m.offset, signed: !!m.signed, pct: m.max_diff_pct ?? null })));
      } catch (e) { T.errors.push('hook: ' + e); }
    }
    return res;
  };
  return window.fetch !== origFetch ? 'hooked' : 'not hooked';
})()`;

const queue = (...paths) => js(`window.__T.queue.push(...${JSON.stringify(paths)})`);
const click = (id) => js(`document.getElementById(${JSON.stringify(id)}).click()`);
const menu = async (label) => {
  const has = `[...document.querySelectorAll('.ctx-menu *')].some((e) => e.textContent.trim() === ${JSON.stringify(label)})`;
  for (let k = 0; k < 3 && !(await js(has)); k++) {
    await click('btn-project');
    await sleep(300);
  }
  if (!(await js(has))) {
    const dump = await js(`({ menu: [...document.querySelectorAll('.ctx-menu')].map((m) => m.outerHTML.slice(0, 300)), disabled: document.getElementById('btn-project').disabled, status: document.getElementById('status-text').textContent })`);
    throw new Error(`menu ${label} not shown: ${JSON.stringify(dump)}`);
  }
  await js(`[...document.querySelectorAll('.ctx-menu *')].filter((e) => e.textContent.trim() === ${JSON.stringify(label)}).pop().click()`);
};
const setField = (id, value) =>
  js(`(() => { const e = document.getElementById(${JSON.stringify(id)}); e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); })()`);
async function waitStatus(re, what, timeout = 120000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const s = await status();
    if (re.test(s)) return s;
    await sleep(150);
  }
  throw new Error(`timeout waiting for status ${what} (last: ${await status()})`);
}
async function openSingle(file) {
  await queue(D(file));
  await click('btn-file1');
  const s = await waitStatus(/^Loaded |^Compared |ECU mismatch|Error/, `load ${file}`);
  if (/^Loaded |Error/.test(s)) return s;
  await click('btn-clear-file2'); // "Open File 1" keeps File 2: back to a single file
  return waitStatus(/^Loaded |Error/, `single ${file}`);
}
// A new file opens on the Overview page: back to the views (Hex tab).
async function leaveOverview() {
  await js(`document.querySelector('.view-tab[data-view="pane-hex"]')?.click()`);
  await sleep(100);
}
async function openProject(file) {
  await queue(D(file));
  await clearStatus(); // the last "Project … opened" would match at once
  await menu('Open project…');
  return waitStatus(/^Project .* opened|Project not opened/, `project ${file}`);
}
const cursor = async () => {
  const t = await text('hex-cursor-pos');
  const m = /0x([0-9A-F]+)/i.exec(t || '');
  return m ? parseInt(m[1], 16) : null;
};
const gotoOffset = async (off) => {
  await setField('hex-goto-input', `0x${off.toString(16)}`);
  await click('btn-hex-goto');
};

// ONLY="6" (or "2,6"): run only the sections whose number is listed.
const ONLY = (process.env.ONLY || '').split(',').map((s) => s.trim()).filter(Boolean);
async function section(name, fn) {
  if (ONLY.length && !ONLY.includes(name.split('.')[0])) return;
  await js(`window.__T.queue.length = 0`);
  try {
    await fn();
  } catch (err) {
    check(`${name}: section ran to the end`, false, err.message);
  }
}

async function main() {
  const url = await connect();
  ws = new WebSocket(url);
  await new Promise((r, j) => {
    ws.onopen = r;
    ws.onerror = j;
  });
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id).resolve(msg.result ?? msg);
      pending.delete(msg.id);
    }
  };
  await until(`!!document.getElementById('status-text') && !!window.__TAURI_INTERNALS__`, 'app ready');
  check('IPC hook installed', (await js(HOOK)) === 'hooked');

  // ---------------------------------------------------------------- 1. Big project
  await section("1. big project", async () => {
    const t0 = Date.now();
    const s = await openProject('big.hxr');
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    check('big project (8 MiB, one run of 8,388,608 edited bytes) opens', / opened — /.test(s), `${s} [${secs} s]`);
    check('all edited bytes restored', /8388608 edited byte\(s\) restored/.test(s));
    check('big project: cursor restored', (await cursor()) === 0x7ffff0, `cursor ${(await cursor())?.toString(16)}`);
    check('big project: bookmarks restored', (await text('bookmark-count')) === '2', `count ${await text('bookmark-count')}`);
    await queue(D('out-big.bin'));
    await click('btn-hex-save');
    await waitStatus(/^Saved edited binary|Save error/, 'save big');
    const out = fs.readFileSync(D('out-big.bin'));
    const exp = fs.readFileSync(D('big-expected.bin'));
    let diff = out.length === exp.length ? 0 : -1;
    if (diff === 0) for (let i = 0; i < exp.length; i++) if (out[i] !== exp[i]) diff++;
    check('big project: bytes written = expected, byte by byte', diff === 0 && out.length === exp.length, `${out.length} bytes, ${diff} differing`);
  });

  // ------------------------------------------------- 2. Compare, File 1 longer
  await section("2. compare, F1 longer", async () => {
    await openSingle('long-f1.bin');
    await queue(D('short-f2.bin'));
    await click('btn-file2');
    await waitStatus(/^Compared |ECU mismatch|Error/, 'compare');
    await js(`document.querySelector('.ecu-dialog-close, #ecu-dialog-ok')?.click?.()`);
    await leaveOverview();
    // 2D: offset typed past the end of File 2 (0x10000), inside File 1 (0x14000).
    await setField('nav2d-offset', '0x12345');
    await sleep(200);
    const nav = await js(`document.getElementById('nav2d-offset').value`);
    check('2D: offset past the end of File 2 is kept (F1 longer)', parseInt(nav, 16) === 0x12345, `nav ${nav}`);
    // 2D: minimap click at the far right reaches the end of File 1.
    await js(`(() => { const c = document.getElementById('map2d-minimap-canvas'); const r = c.getBoundingClientRect(); c.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: r.right - 1, clientY: r.top + r.height / 2 })); })()`);
    await sleep(200);
    const navEnd = parseInt(await js(`document.getElementById('nav2d-offset').value`), 16);
    check('2D: minimap reaches the end of File 1', navEnd > 0x10000, `nav 0x${navEnd.toString(16)}`);
    // 2D: wheel scroll forward many times stays past the end of File 2.
    for (let k = 0; k < 40; k++) {
      await js(`document.getElementById('map2d-canvas').dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 100, shiftKey: true }))`);
    }
    const navWheel = parseInt(await js(`document.getElementById('nav2d-offset').value`), 16);
    check('2D: wheel scroll reaches past the end of File 2', navWheel > 0x10000, `nav 0x${navWheel.toString(16)}`);

    // Cursor and bookmark past the end of File 2, saved in a project.
    await gotoOffset(0x13abc);
    check('cursor can be placed past the end of File 2', (await cursor()) === 0x13abc);
    await setField('bookmark-label-input', 'tail of F1');
    await click('btn-add-bookmark');
    await gotoOffset(0x200);
    await setField('bookmark-label-input', 'inside both');
    await click('btn-add-bookmark');
    await gotoOffset(0x13abc);
    await queue(D('cmp.hxr'));
    await menu('Save project…');
    await waitStatus(/^Project saved|Project not saved/, 'save cmp project');
    const saved = JSON.parse(fs.readFileSync(D('cmp.hxr'), 'utf8'));
    check('project keeps cursor and both bookmarks', saved.view.cursor === 0x13abc && saved.bookmarks.length === 2, `cursor 0x${saved.view.cursor.toString(16)}, ${saved.bookmarks.length} bookmark(s)`);

    // Report: blocks from 0 / past the end of File 2 have no percentage.
    await queue(D('report.txt'));
    await click('btn-export');
    await waitStatus(/^Report exported|Export failed/, 'report');
    await sleep(300);
    const rep = fs.existsSync(D('report.txt')) ? fs.readFileSync(D('report.txt'), 'utf8') : '';
    const zl = Number(fs.readFileSync(D('zero-offset.txt'), 'utf8'));
    const hx = (o) => `0x${o.toString(16).toUpperCase().padStart(6, '0')}`;
    const lineAt = (o) => rep.split('\n').find((l) => l.startsWith(hx(o))) || '';
    check('report: 00 -> FF has no percentage', /\(no %\)/.test(lineAt(zl)), lineAt(zl).trim());
    check('report: block past the end of File 2 has no percentage', /\(no %\)/.test(lineAt(0x10000)), lineAt(0x10000).trim());

    // Reopen: another file first, then the project.
    await openSingle('a2l-dump.bin');
    const s = await openProject('cmp.hxr');
    check('compare project reopens', / opened — /.test(s), s);
    check('cursor past the end of File 2 restored', (await cursor()) === 0x13abc, `cursor 0x${(await cursor())?.toString(16)}`);
    const bms = await js(`[...document.querySelectorAll('#bookmark-list .map-card .cyan')].map((e) => e.textContent)`);
    check('bookmarks restored, including the one past the end of File 2', (await text('bookmark-count')) === '2', `${JSON.stringify(bms)}`);
  });

  // --------------------------------------------- 3. A2L offsets after reopening
  await section("3. A2L reopen", async () => {
    await openSingle('a2l-dump.bin');
    // Unsaved edit before the import: X point count of TORQUE_LIMIT 8 -> 6.
    await setField('hex-fill-from', '0x1000');
    await setField('hex-fill-to', '0x1000');
    await setField('hex-fill-byte', '06');
    await click('btn-hex-fill');
    await queue(D('test.a2l'));
    await click('btn-a2l-import');
    await until(`window.__T.a2l.length > 0`, 'first A2L import');
    await waitStatus(/^A2L /, 'a2l status');
    const n0 = await js(`window.__T.a2l.length`);
    const before = await js(`window.__T.a2l[${n0 - 1}]`);
    await queue(D('a2l.hxr'));
    await menu('Save project…');
    await waitStatus(/^Project saved|Project not saved/, 'save a2l project');
    await openSingle('long-f1.bin');
    const s = await openProject('a2l.hxr');
    check('A2L project reopens', / opened — /.test(s), s);
    const after = await js(`window.__T.a2l[window.__T.a2l.length - 1]`);
    const key = (r) => JSON.stringify([...r.entries].sort((a, b) => a.name.localeCompare(b.name)));
    const tq = (r) => r.entries.find((e) => e.name === 'TORQUE_LIMIT');
    check('A2L: same base before / after reopening', before.base === after.base, `0x${before.base.toString(16)} / 0x${after.base.toString(16)}`);
    check('A2L: same offsets and sizes before / after reopening', key(before) === key(after), `TORQUE_LIMIT ${JSON.stringify(tq(before))} / ${JSON.stringify(tq(after))}`);
  });

  // ------------------------------------------- 4. Signed maps label (real dumps)
  await section("4. signed labels", async () => {
    const dumps = (process.env.SIGNED_DUMPS || '').split(';').filter(Boolean);
    for (const dump of dumps) {
      await queue(dump);
      await click('btn-file1');
      await waitStatus(/^Loaded |Error/, `load ${path.basename(dump)}`);
      const maps = await js(`window.__T.loads[window.__T.loads.length - 1]`);
      const signed = maps.filter((m) => m.signed);
      if (!signed.length) {
        console.log(`      (no signed map found in ${path.basename(dump)})`);
        continue;
      }
      // All cards (filter "All", search cleared), then the label of each.
      await js(`document.querySelector('#map-kind-group .seg-btn[data-kind="all"]')?.click()`);
      await setField('map-search', '');
      const labels = await js(`Object.fromEntries([...document.querySelectorAll('#map-cards .map-card[data-map-idx]')].map((c) => [c.querySelector('.cyan')?.textContent, c.querySelector('.amber')?.textContent]))`);
      const fmt = (o) => `0x${o.toString(16).toUpperCase().padStart(6, '0')}`;
      const wrong = maps.filter((m) => {
        const l = Object.entries(labels).find(([k]) => k && parseInt(k, 16) === m.offset)?.[1];
        return l && !l.includes(m.signed ? '16S' : '16U');
      });
      check(`signed maps labelled 16S (${path.basename(dump).slice(0, 40)}…)`, wrong.length === 0, `${signed.length} signed / ${maps.length} maps, ${wrong.length} wrong label(s)${wrong[0] ? ` e.g. ${fmt(wrong[0].offset)} ${labels[fmt(wrong[0].offset)]}` : ''}`);
    }
  });

  // ------------------------- 5. Reproduction projects of the 0.6.0 audit
  // AUDIT_DIR (default <dataDir>/audit, written by gen-data.mjs): folder holding large.hxr (4 MiB of zeros, one byte in two
  // edited: one run of 4,194,303 bytes) and curve.hxr (A2L curve whose axis
  // count was edited from 2 to 3 points). Only read: the output goes to dataDir.
  const audit = process.env.AUDIT_DIR || (fs.existsSync(D('audit/large.hxr')) ? D('audit') : null);
  if (audit) {
    await section('5. audit large.hxr', async () => {
      const A = (f) => path.resolve(audit, f);
      const proj = JSON.parse(fs.readFileSync(A('large.hxr'), 'utf8'));
      const size = proj.file1.size;
      const expected = Buffer.alloc(size);
      for (const r of proj.edits) Buffer.from(r.hex, 'hex').copy(expected, r.offset);
      const original = fs.readFileSync(proj.file1.path);
      let nEdited = 0;
      for (let i = 0; i < size; i++) if (expected[i] !== original[i]) nEdited++;
      await queue(A('large.hxr'));
      await clearStatus(); // the last "Project … opened" would match at once
      await menu('Open project…');
      const s = await waitStatus(/^Project .* opened|Project not opened/, 'large.hxr');
      check('audit large.hxr reopens with all its edits', / opened — /.test(s) && s.includes(`${nEdited} edited byte(s) restored`), s);
      await queue(D('out-audit-large.bin'));
      await click('btn-hex-save');
      await waitStatus(/^Saved edited binary|Save error/, 'save large');
      const out = fs.readFileSync(D('out-audit-large.bin'));
      let diff = out.length === size ? 0 : -1;
      if (diff === 0) for (let i = 0; i < size; i++) if (out[i] !== expected[i]) diff++;
      check('audit large.hxr: bytes = project, byte by byte', diff === 0, `${out.length} bytes, ${diff} differing, ${nEdited} edited`);
    });
    await section('5. audit curve.hxr', async () => {
      const A = (f) => path.resolve(audit, f);
      const n0 = await js(`window.__T.a2l.length`);
      await queue(A('curve.hxr'));
      await clearStatus(); // the last "Project … opened" would match at once
      await menu('Open project…');
      const s = await waitStatus(/^Project .* opened|Project not opened/, 'curve.hxr');
      check('audit curve.hxr reopens', / opened — /.test(s), s);
      await until(`window.__T.a2l.length > ${n0}`, 'A2L import of curve.hxr');
      const r = await js(`window.__T.a2l[window.__T.a2l.length - 1]`);
      const e = r.entries.find((x) => x.name === 'SAMPLE');
      check('audit curve.hxr: curve back at 0x44 with 3 values', e && e.offset === 0x44 && e.cols * e.rows === 3, JSON.stringify(e));
      // As a user would: the curve opened from the A2L panel, in the table.
      await js(`document.querySelector('#a2l-list .map-card[data-k]')?.click()`);
      await sleep(500);
      const cells = await js(`document.querySelectorAll('#map-table td[data-i]').length`);
      const head = (await js(`document.getElementById('map-table-status')?.textContent ?? ''`)).trim();
      check('audit curve.hxr: table shows the 3 cells at 0x44', cells === 3 && /^0x000044/i.test(head), `${cells} cell(s) — ${head.slice(0, 60)}`);
    });
  }

  // ------------------------------------------- 6. Decimal find / replace
  // Synthetic file (written here, needs no test data): the same decimal
  // value stored in several formats, each found only with its own format.
  await section('6. decimal find', async () => {
    const buf = Buffer.alloc(0x10000);
    buf.writeUInt16LE(1500, 0x100);
    buf.writeUInt16BE(1500, 0x200);
    buf.writeUInt32LE(123456, 0x300);
    buf.writeFloatLE(1.5, 0x400);
    [10, 20, 30].forEach((v, k) => buf.writeUInt16LE(v, 0x500 + 2 * k));
    buf.writeInt16LE(-2, 0x600);
    buf.writeUInt32LE(340000, 0x700);
    fs.writeFileSync(D('dec.bin'), buf);
    fs.rmSync(D('out-dec.bin'), { force: true });

    await openSingle('dec.bin');
    await leaveOverview();
    await js(`document.querySelector('[data-side="side-search"]')?.click()`);
    await setField('hex-find-mode', 'dec');
    check('decimal: "Value as" row shown in Decimal mode', await js(`!document.getElementById('hex-find-format-row').classList.contains('hidden')`));

    const find = async (format, value, offset, label) => {
      await setField('hex-find-format', format);
      await setField('hex-find-input', value);
      await sleep(400); // search debounce
      const st = await until(`(() => { const t = document.getElementById('hex-find-status').textContent; return /Searching/.test(t) ? '' : t || 'empty'; })()`, `find ${value}`);
      const at = await cursor();
      const hint = await text('hex-find-bytes');
      check(`decimal: ${label}`, st === '1 / 1' && at === offset, `${st}, cursor 0x${at?.toString(16)}, ${hint}`);
      return hint;
    };
    const hint = await find('16-bit LoHi', '1500', 0x100, '1500 in 16-bit LoHi found at 0x100 only');
    check('decimal: converted bytes shown', /Find: DC 05/.test(hint || ''), hint);
    await find('16-bit HiLo', '1500', 0x200, '1500 in 16-bit HiLo found at 0x200 only');
    await find('32-bit LoHi', '123456', 0x300, '123456 in 32-bit LoHi found at 0x300');
    await find('float LoHi', '1,5', 0x400, '1,5 in float LoHi found at 0x400');
    await find('16-bit LoHi', '10 20 30', 0x500, 'axis "10 20 30" found at 0x500');
    await find('16-bit LoHi', '-2', 0x600, 'negative value -2 found at 0x600');

    // 16-bit chosen, value too large: searched as 32-bit, same byte order.
    await setField('hex-find-format', '16-bit LoHi');
    await setField('hex-find-input', '340000');
    await sleep(400);
    const wide = await js(`document.getElementById('hex-find-format').value`);
    const wideSt = await text('hex-find-status');
    const wideHint = await text('hex-find-bytes');
    check('decimal: 340000 typed in 16-bit searched as 32-bit LoHi, found at 0x700', wide === '32-bit LoHi' && wideSt === '1 / 1' && (await cursor()) === 0x700, `${wide}, ${wideSt}, ${wideHint}`);

    await setField('hex-find-input', '5000000000');
    await sleep(400);
    const err = await text('hex-find-status');
    check('decimal: value beyond 32 bits refused', /does not fit in 32 bits/.test(err || ''), err);

    await find('16-bit LoHi', '1500', 0x100, '1500 found again before replacing');
    await setField('hex-replace-input', '1650');
    const repHint = await text('hex-find-bytes');
    check('decimal: replacement bytes shown', /Replace: 72 06/.test(repHint || ''), repHint);
    await setField('hex-replace-input', '1650 1');
    await click('btn-hex-replace');
    const lenErr = await text('hex-find-status');
    check('decimal: replacement with another count of values refused', /Same number of values/.test(lenErr || ''), lenErr);
    await setField('hex-replace-input', '1650');
    await click('btn-hex-replace-all');
    await until(`/replaced/.test(document.getElementById('hex-find-status').textContent)`, 'replace all');

    await queue(D('out-dec.bin'));
    await click('btn-hex-save');
    await waitStatus(/^Saved edited binary|Save error/, 'save dec');
    const out = fs.readFileSync(D('out-dec.bin'));
    const exp = Buffer.from(buf);
    exp.writeUInt16LE(1650, 0x100);
    let diff = out.length === exp.length ? 0 : -1;
    if (diff === 0) for (let i = 0; i < exp.length; i++) if (out[i] !== exp[i]) diff++;
    check('decimal: 1500 -> 1650 written as 72 06 at 0x100, nothing else changed', diff === 0, `${out.length} bytes, ${diff} differing, 0x100 = ${out.subarray(0x100, 0x102).toString('hex')}`);
    await setField('hex-find-mode', 'hex');
  });

  // ECU_SPEC: JSON { ecu: [{ file, type, hw, sw, fromName }], a2l: [{ label,
  // flash, a2l, lo, src, base }] } (absolute paths, real dumps and DAMOS: not
  // in git). src: the .hex / .s19 of the flash; base (optional): the right
  // base when it is not `lo`.
  const spec = process.env.ECU_SPEC ? JSON.parse(fs.readFileSync(process.env.ECU_SPEC, 'utf8')) : { ecu: [], a2l: [] };
  const short = (p) => path.basename(p).slice(0, 48);

  // ------------------------------------------- 7. ECU identification shown
  await section('7. ECU identification', async () => {
    for (const e of spec.ecu) {
      const s = await openSingle(e.file);
      if (!/^Loaded /.test(s)) {
        check(`ECU ${e.type}: ${short(e.file)} opens`, false, s);
        continue;
      }
      const head = ((await text('kpi-ecu-type')) || '').replace(/^⚠\s*/, '').trim();
      const panel = await js(`document.getElementById('ecu-info')?.innerText ?? ''`);
      const bad = [];
      if (head !== e.type) bad.push(`header "${head}"`);
      for (const v of [e.hw, e.sw]) if (v && !panel.includes(v)) bad.push(`${v} not in the panel`);
      if (e.fromName && !/file name/.test(panel)) bad.push('no "file name" card');
      check(`ECU ${e.type}: ${short(e.file)}`, bad.length === 0, bad.join(', ') || `${head} | HW ${e.hw ?? '-'} | SW ${e.sw ?? '-'}`);
    }
  });

  // --------------------------------------- 8. DAMOS: A2L imported on its flash
  // The flashes come from .hex / .s19 files converted to binary from their
  // first address (`lo`): the A2L base found must be that address.
  await section('8. A2L on DAMOS flashes', async () => {
    for (const p of spec.a2l) {
      const s = await openSingle(p.flash);
      if (!/^Loaded /.test(s)) {
        check(`A2L ${p.label}: flash opens`, false, s);
        continue;
      }
      const n0 = await js(`window.__T.a2l.length`);
      const t0 = Date.now();
      await queue(p.a2l);
      await click('btn-a2l-import');
      const st = await waitStatus(/^A2L |A2L not imported|several base/, `A2L ${p.label}`, 300000);
      const secs = ((Date.now() - t0) / 1000).toFixed(1);
      const r = (await js(`window.__T.a2l.length`)) > n0 ? await js(`(() => { const r = window.__T.a2l[window.__T.a2l.length - 1]; return { base: r.base, detected: r.detected, chars: r.chars, skipped: r.skipped, n: r.entries.length, cands: r.candidates.length }; })()`) : null;
      // `base`: the right base when it is not the first address (checked by
      // the EPK the A2L declares).
      const lo = parseInt(p.base ?? p.lo, 16);
      const ok = r && r.n > 0 && r.base === lo;
      const detail = r
        ? `${r.n}/${r.chars} maps placed, base 0x${r.base.toString(16)} (expected 0x${lo.toString(16)})${r.detected ? '' : ' given'}${r.cands ? `, ${r.cands} candidates` : ''} [${secs} s] — ${st.slice(0, 80)}`
        : `${st.slice(0, 120)} [${secs} s]`;
      check(`A2L ${p.label}: ${short(p.a2l)}`, ok, detail);
      // Other base found: the expected one typed in the "Base" field (what
      // the user does), to compare how many maps each places.
      if (!ok && r) {
        const maps = (t) => Number((/\((\d+) map\(s\)\)/.exec(t) || [])[1] ?? -1);
        await setField('a2l-base', p.lo);
        await click('btn-a2l-base');
        const st2 = await waitStatus(/^A2L |A2L not imported/, `A2L ${p.label} base ${p.lo}`, 300000);
        check(`A2L ${p.label}: base ${p.lo} applied by hand`, /^A2L /.test(st2) && maps(st2) >= 0, `maps: detected base ${maps(st)}, base ${p.lo} ${maps(st2)} — ${st2.slice(0, 90)}`);
      }
    }
  });

  // ------------------------- 9. .hex / .s19 opened directly, A2L on top
  // The image starts at the first address rounded down to 64 KB: that is
  // the A2L base expected. Saving keeps the bytes but never a .hex name.
  await section('9. hex and s19 opened directly', async () => {
    let saved = false;
    for (const p of spec.a2l.filter((x) => /\.(hex|s19|s28|s37|mot|srec)$/i.test(x.src || ''))) {
      const s = await openSingle(p.src);
      if (!/^Loaded /.test(s)) {
        check(`HEX ${p.label}: ${short(p.src)} opens`, false, s);
        continue;
      }
      const n0 = await js(`window.__T.a2l.length`);
      await queue(p.a2l);
      await click('btn-a2l-import');
      const st = await waitStatus(/^A2L |A2L not imported|several base/, `A2L ${p.label}`, 300000);
      const r = (await js(`window.__T.a2l.length`)) > n0 ? await js(`(() => { const r = window.__T.a2l[window.__T.a2l.length - 1]; return { base: r.base, n: r.entries.length, epk: r.epk }; })()`) : null;
      const lo = parseInt(p.lo, 16);
      const want = p.base ? parseInt(p.base, 16) : lo - (lo % 0x10000);
      const epkText = r?.epk ? (r.epk.matches ? 'EPK ok' : `EPK differs (${r.epk.found.slice(0, 40)})`) : 'no EPK';
      check(`HEX ${p.label}: ${short(p.src)}`, !!r && r.n > 0 && r.base === want, r ? `${r.n} maps, base 0x${r.base.toString(16)} (expected 0x${want.toString(16)}), ${epkText}` : st.slice(0, 120));
      // The A2L panel shows the EPK check.
      if (r?.epk) {
        const shown = await js(`document.getElementById('a2l-epk')?.textContent ?? ''`);
        check(`HEX ${p.label}: EPK shown in the A2L panel`, r.epk.matches ? /EPK matches/.test(shown) : /EPK differs/.test(shown), shown.slice(0, 100));
      }
      if (!saved) {
        saved = true;
        // Save is enabled by an edit: enabled here to save the image as opened.
        await js(`document.getElementById('btn-hex-save').disabled = false`);
        await queue(D('saved-image.hex'));
        await click('btn-hex-save');
        const e = await waitStatus(/^Save error|^Saved /, 'save as .hex');
        const dlg = await js(`window.__T.dialogs.filter((d) => d[0] === 'plugin:dialog|save').pop()`);
        check('HEX: default save name is .bin', /\.bin$/i.test(dlg?.[2] || ''), String(dlg?.[2]));
        check('HEX: binary never written under a .hex name', /binary images/.test(e) && !fs.existsSync(D('saved-image.hex')), e.slice(0, 120));
        fs.rmSync(D('saved-image.bin'), { force: true });
        await js(`document.getElementById('btn-hex-save').disabled = false`);
        await js(`document.getElementById('status-text').textContent = ''`);
        await queue(D('saved-image.bin'));
        await click('btn-hex-save');
        const e2 = await waitStatus(/^Save error|^Saved /, 'save as .bin');
        // The reference conversion (p.flash) starts at the first address.
        const len = lo - want + fs.statSync(p.flash).size;
        const size = fs.existsSync(D('saved-image.bin')) ? fs.statSync(D('saved-image.bin')).size : -1;
        check('HEX: image saved as .bin', /^Saved /.test(e2) && size === len, `${size} bytes (expected ${len}) — ${e2.slice(0, 80)}`);
        fs.rmSync(D('saved-image.bin'), { force: true });
      }
    }
  });

  // ------------------------------------------- 10. TunerPro XDF (read only)
  // xdf-dump.bin and test.xdf of gen-data.mjs: import report, items opened
  // from the panel, map read only in the table, BIN never changed, XDF
  // remembered per file, kept in a project (reopened without the .xdf),
  // removal, and an XDF that does not parse.
  await section('10. XDF import', async () => {
    const xdfCount = () => text('xdf-count');
    const openItem = async (name) => {
      await setField('xdf-search', name);
      await clearStatus();
      await js(`[...document.querySelectorAll('#xdf-list .xdf-card')].find((c) => c.querySelector('.map-name')?.textContent === ${JSON.stringify(name)})?.click()`);
      return waitStatus(new RegExp(`^${name}`), `open ${name}`, 10000);
    };
    const bin = fs.readFileSync(D('xdf-dump.bin'));

    await openSingle('xdf-dump.bin');
    await js(`document.querySelector('.side-tab-btn[data-side="side-xdf"]')?.click()`);
    await queue(D('bad.xdf'));
    await click('btn-xdf-import');
    const bad = await waitStatus(/^XDF /, 'bad.xdf');
    check('XDF: a broken file is refused', /^XDF not imported/.test(bad) && (await xdfCount()) === '0', bad.slice(0, 120));

    await queue(D('test.xdf'));
    await click('btn-xdf-import');
    const st = await waitStatus(/^XDF test\.xdf|^XDF not imported/, 'test.xdf');
    check('XDF: imported, 3 of 4 items usable, 1 map', /3 of 4 item\(s\) usable \(1 map\(s\)\), read only/.test(st), st);
    check('XDF: patch listed as not shown', /1 not shown/.test(st), st);
    check('XDF: badge counts 3 items', (await xdfCount()) === '3', await xdfCount());
    const report = (await js(`document.getElementById('xdf-report').textContent`)).replace(/\s+/g, ' ');
    check('XDF: report shows the title and the statuses', /HexRegius test XDF/.test(report) && /3 usable/.test(report) && /1 not supported/.test(report), report.slice(0, 160));
    const cats = await js(`[...document.querySelectorAll('#xdf-list .xdf-cat-name')].map((e) => e.textContent)`);
    check('XDF: items grouped by category', ['Ignition', 'Fuel', 'Uncategorized'].every((c) => cats.includes(c)), JSON.stringify(cats));

    const inj = await openItem('Injector');
    check('XDF: constant converted (655.36 / 256 = 2.560 s)', /Injector = 2\.560 s \(raw 256\) at 0x000050/.test(inj), inj);
    const sw = await openItem('Switch');
    check('XDF: flag read (0x05 & 0x04: set)', /Switch: set/.test(sw), sw);
    const pt = await openItem('Patch');
    check('XDF: patch not supported, shown as such', /not supported|not placed/.test(pt), pt);

    // The map, in the table: XDF tag, 2×3 cells, an edit refused.
    await js(`document.querySelector('#map-view-group .seg-btn[data-mapview="table"]')?.click()`);
    const mp = await openItem('Ignition map');
    check('XDF: map opened (2×3 at 0x100)', /Ignition map \(2×3\) at 0x000100 — XDF, read only/.test(mp), mp);
    await sleep(500);
    const cells = await js(`document.querySelectorAll('#map-table td[data-i]').length`);
    const title = await js(`document.querySelector('#map-table .mt-title')?.textContent ?? document.querySelector('.mt-title')?.textContent ?? ''`);
    check('XDF: table shows 6 cells, tagged read only', cells === 6 && /XDF · read only/.test(title), `${cells} cell(s) — ${title}`);
    const heads = await js(`[...document.querySelectorAll('#map-table th.mt-col, #map-table th.mt-row')].map((e) => e.textContent)`);
    check('XDF: axes shown (rpm 1000..3000, labels Low / High)', /1000/.test(heads.join(' ')) && heads.includes('Low') && heads.includes('High'), JSON.stringify(heads));
    await clearStatus();
    await js(`(() => {
      const td = document.querySelector('#map-table td[data-i]');
      td.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      window.dispatchEvent(new MouseEvent('mouseup'));
      document.getElementById('map-table-scroll').dispatchEvent(new KeyboardEvent('keydown', { key: '+', bubbles: true }));
    })()`);
    const ro = await waitStatus(/read only|Table:/, 'edit refused', 5000).catch((e) => e.message);
    const edited = await js(`!document.getElementById('hex-edited-badge').classList.contains('hidden')`);
    check('XDF: table edit refused, no byte edited', /XDF maps are read only/.test(ro) && !edited, ro.slice(0, 100));
    check('XDF: the BIN on disk is unchanged', fs.readFileSync(D('xdf-dump.bin')).equals(bin));

    // Remembered for this file: re-imported when it is opened again.
    await openSingle('long-f1.bin');
    await until(`document.getElementById('xdf-count').textContent === '0'`, 'XDF cleared on another file', 10000).catch(() => {});
    check('XDF: not shown on another file', (await xdfCount()) === '0', await xdfCount());
    await openSingle('xdf-dump.bin');
    const back = await until(`document.getElementById('xdf-count').textContent === '3'`, 'XDF re-imported', 15000).catch(() => false);
    check('XDF: re-imported when the file is opened again', !!back, await xdfCount());

    // Project: keeps the XDF text, reopened without the .xdf file.
    await queue(D('xdf.hxr'));
    await menu('Save project…');
    await waitStatus(/^Project saved|Project not saved/, 'save xdf project');
    const moved = D('test.xdf.moved');
    fs.renameSync(D('test.xdf'), moved);
    try {
      await openSingle('long-f1.bin');
      const s = await openProject('xdf.hxr');
      check('XDF project reopens', / opened — /.test(s), s);
      const ok = await until(`document.getElementById('xdf-count').textContent === '3'`, 'XDF from the project', 15000).catch(() => false);
      check('XDF: restored from the project without the .xdf file', !!ok && (await text('xdf-source')) === 'test.xdf', `${await xdfCount()} item(s), source ${await text('xdf-source')}`);
    } finally {
      fs.renameSync(moved, D('test.xdf'));
    }

    // Removal: forgotten for this file, BIN unchanged.
    await clearStatus();
    await click('btn-xdf-clear');
    const rm = await waitStatus(/^XDF removed/, 'XDF removed', 5000);
    check('XDF: removed', (await xdfCount()) === '0', rm);
    await openSingle('long-f1.bin');
    await openSingle('xdf-dump.bin');
    await sleep(1500);
    check('XDF: not re-imported after removal', (await xdfCount()) === '0', await xdfCount());
    check('XDF: the BIN on disk is still unchanged', fs.readFileSync(D('xdf-dump.bin')).equals(bin));
  });

  // ------------------------------------------- 12. fixes of 1.0.1
  await section('12. fixes of 1.0.1', async () => {
    const count = () => text('bookmark-count');
    const asked = () => js(`window.__T.dialogs.filter((d) => /content it had last time/.test(d[1] || '')).length`);

    // Another dump under the same path: asked, kept apart when refused.
    const dump = (seed) => Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * seed) & 0xff));
    fs.writeFileSync(D('fix-read.bin'), dump(7));
    await openSingle('fix-read.bin');
    await leaveOverview();
    await setField('bookmark-label-input', 'first car');
    await click('btn-add-bookmark');
    await openSingle('fix-read.bin');
    check('same file: bookmark kept, nothing asked', (await count()) === '1' && (await asked()) === 0, `${await count()} bookmark(s), asked ${await asked()}`);
    fs.writeFileSync(D('fix-read.bin'), dump(11));
    await js(`window.__T.refuse = true`);
    await openSingle('fix-read.bin');
    check('other content, same path: asked, refused: no bookmark', (await asked()) === 1 && (await count()) === '0', `${await count()} bookmark(s), asked ${await asked()}`);
    await openSingle('fix-read.bin');
    check('other content, same path: accepted: bookmark used', (await asked()) === 2 && (await count()) === '1', `${await count()} bookmark(s), asked ${await asked()}`);
    await openSingle('fix-read.bin');
    check('other content, same path: asked once when accepted', (await asked()) === 2 && (await count()) === '1', `asked ${await asked()}`);

    // Offsets typed: a wrong character is refused, not cut.
    await leaveOverview();
    await setField('hex-fill-from', '10O0');
    await setField('hex-fill-to', '10F0');
    await setField('hex-fill-byte', '55');
    await clearStatus();
    await click('btn-hex-fill');
    const fill = await waitStatus(/^Fill/, 'fill refused', 5000);
    const edited = await js(`!document.getElementById('hex-edited-badge').classList.contains('hidden')`);
    check('fill: "10O0" refused, no byte edited', /invalid offset/.test(fill) && !edited, fill);
    await setField('hex-goto-input', '1G');
    await clearStatus();
    await click('btn-hex-goto');
    check('go to: "1G" refused', /not a hex offset/.test(await waitStatus(/^Go to/, 'go to refused', 5000)));
    await setField('nav2d-offset', '100');
    const nav = await js(`document.getElementById('nav2d-offset').value`);
    check('2D offset: "100" read in hex', /^0x0*100$/i.test(nav), nav);

    // A .hex without its end record: opened, with a warning.
    const rec = (b) => `:${Buffer.from([...b, -b.reduce((s, x) => s + x, 0) & 0xff]).toString('hex').toUpperCase()}\n`;
    const data = Array.from({ length: 16 }, (_, r) => rec([16, 0, r * 16, 0, ...Array.from({ length: 16 }, (_, c) => r + c)])).join('');
    fs.writeFileSync(D('fix-cut.hex'), data);
    await queue(D('fix-cut.hex'));
    await click('btn-file1');
    const cut = await waitStatus(/end-of-file|^Error/, 'fix-cut.hex', 15000);
    const warned = await js(`window.__T.dialogs.some((d) => /no end-of-file record/.test(d[1] || ''))`);
    check('HEX cut short: opened with a warning', /no end-of-file record/.test(cut) && warned, cut.slice(0, 140));

    // A 10x5 16-bit map raised by 2 %: 99 bytes differ from end to end.
    const f1 = Buffer.alloc(4096);
    const f2 = Buffer.alloc(4096);
    for (let r = 0; r < 5; r++) {
      for (let c = 0; c < 10; c++) {
        const v = 1000 + r * 37 + c * 21 + ((r * c) % 5);
        f1.writeUInt16LE(v, 1000 + (r * 10 + c) * 2);
        f2.writeUInt16LE(v + Math.floor(v / 50), 1000 + (r * 10 + c) * 2);
      }
    }
    fs.writeFileSync(D('fix-f1.bin'), f1);
    fs.writeFileSync(D('fix-f2.bin'), f2);
    await openSingle('fix-f1.bin');
    await queue(D('fix-f2.bin'));
    await click('btn-file2');
    await waitStatus(/^Compared |^Error/, 'compare fix-f1 / fix-f2');
    await js(`document.getElementById('bit-mode').value = '8-bit'`);
    const card = await js(`(() => { const c = [...document.querySelectorAll('#map-cards .map-card')].find((e) => /0x0003E8/i.test(e.textContent)); c?.click(); return c?.textContent.replace(/\\s+/g, ' ') ?? ''; })()`);
    await sleep(300);
    const format = await js(`document.getElementById('bit-mode').value`);
    check('16-bit difference zone: whole, opened in 16-bit', /16U/.test(card) && /100 B/.test(card) && format === '16-bit LoHi', `${card} — ${format}`);
    await click('btn-clear-file2');
    await waitStatus(/^Loaded |^Error/, 'back to a single file');
  });

  // ------------------------------------------- 11. "What's new" windows
  // After an update (version of the last start older than the app's): the
  // notes of CHANGELOG.md. An update found: the "What's new" part of its
  // notes (latest.json), once per version at start-up, and from About.
  await section("11. what's new", async () => {
    const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    const shown = () => js(`!document.getElementById('update-overlay').classList.contains('hidden')`);
    const win = () =>
      js(`({ title: document.getElementById('update-title').textContent, sub: document.getElementById('update-sub').textContent,
        notes: document.getElementById('update-notes').innerHTML, install: !document.getElementById('btn-update-install').classList.contains('hidden') })`);
    // Reload of the page (a new start of the UI), hook installed again at once.
    const reload = async (before = '', fake) => {
      await js(`(() => { ${before}; setTimeout(() => location.reload(), 0); return true; })()`);
      await sleep(800);
      for (let i = 0; i < 100; i++) {
        try {
          if (await js(`document.readyState === 'complete' && !!window.__TAURI_INTERNALS__ && !!document.getElementById('update-overlay') && !window.__T`)) break;
        } catch {
          /* page loading */
        }
        await sleep(100);
      }
      await js(HOOK);
      if (fake !== undefined) await js(`window.__T.fakeUpdate = ${JSON.stringify(fake)}`);
    };
    check('no "What\'s new" window on a first start', !(await shown()));

    // Official source: said on the home screen and in About, with its link.
    const warnings = await js(`(() => {
      window.__T.repo = 0;
      return ['#welcome', '#about-overlay'].map((box) => {
        const link = document.querySelector(box + ' .source-warning [data-repo]');
        link?.click();
        return { text: link?.textContent ?? '', icon: !!document.querySelector(box + ' .source-warning svg') };
      });
    })()`);
    await sleep(300);
    const opened = await js(`window.__T.repo`);
    check('official source: shown on the home screen and in About, links to the repository',
      warnings.every((w) => w.text === 'github.com/Hippo-Regius/HexRegius' && w.icon) && opened === 2, `${JSON.stringify(warnings)} — ${opened} opened`);

    await reload(`localStorage.setItem('hexregius.lastVersion', '0.9.0')`);
    const up = await until(`!document.getElementById('update-overlay').classList.contains('hidden')`, 'updated window', 5000).catch(() => false);
    const w = await win();
    check('updated: window shown after an update', !!up && w.title === `HexRegius was updated to v${pkg.version}`, w.title);
    check('updated: from the version used before, notes of CHANGELOG.md', /from v0\.9\.0/.test(w.sub) && /<li>/.test(w.notes) && !w.install, `${w.sub} — ${w.notes.slice(0, 80)}`);
    await click('btn-update-close');
    check('updated: closed by OK', !(await shown()));
    await reload();
    await sleep(1500);
    check('updated: shown once only', !(await shown()));
    // From 0.9.0, which did not record its version: the app was used before
    // (recent files, tour done), so this start follows an update.
    await reload(`localStorage.removeItem('hexregius.lastVersion'); localStorage.setItem('hexregius.tourDone', '1')`);
    const old = await until(`!document.getElementById('update-overlay').classList.contains('hidden')`, 'updated from 0.9.0', 5000).catch(() => false);
    const o = await win();
    check('updated: from 0.9.0 (version not recorded), notes of this version', !!old && o.title === `HexRegius was updated to v${pkg.version}` && /<li>/.test(o.notes), `${o.title} — ${o.sub}`);
    await click('btn-update-close');

    const fake = {
      rid: 999999,
      currentVersion: pkg.version,
      version: '9.9.9',
      date: null,
      body: "### What's new\n\n- **Test item** <img src=x onerror=\"window.__xss=1\">\n\n### Install\n\nDownload the installer.",
      rawJson: {},
    };
    // Start-up check (4 s after the start): the window opens by itself.
    await reload('', fake);
    const auto = await until(`!document.getElementById('update-overlay').classList.contains('hidden')`, 'available window', 9000).catch(() => false);
    const a = await win();
    check('available: window opened by the start-up check', !!auto && a.title === 'HexRegius v9.9.9 is available', a.title);
    check("available: What's new only, Install now offered", /<strong>Test item<\/strong>/.test(a.notes) && !/Download the installer/.test(a.notes) && a.install, a.notes.slice(0, 120));
    check('available: no markup from the notes', !/<img/.test(a.notes) && !(await js(`!!window.__xss`)), a.notes.slice(0, 120));
    await click('btn-update-close');
    const chipText = await js(`document.getElementById('update-chip').classList.contains('hidden') ? '' : document.getElementById('update-chip').textContent`);
    check('available: Later closes it, the footer link stays', !(await shown()) && /v9\.9\.9/.test(chipText), chipText);
    await reload('', fake);
    await sleep(6000);
    check('available: start-up window not shown again for the same version', !(await shown()));
    // From About: the update button shows the window again.
    await click('btn-check-update');
    const fromAbout = await until(`!document.getElementById('update-overlay').classList.contains('hidden')`, 'window from About', 5000).catch(() => false);
    check('available: About "Check for updates" shows the window', !!fromAbout && (await win()).title === 'HexRegius v9.9.9 is available');
    await click('btn-update-close');
  });

  const errs = await js(`window.__T.errors`);
  check('no uncaught error in the page', errs.length === 0, errs.join(' | '));
}

let code = 0;
try {
  await main();
} catch (err) {
  check('test run', false, err.message);
}
code = results.some((r) => !r.ok) ? 1 : 0;
console.log(`\n${results.filter((r) => r.ok).length}/${results.length} passed`);
try {
  ws?.close();
} catch {}
app.kill();
process.exit(code);
