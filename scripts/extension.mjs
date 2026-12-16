// npm run extension -- <command>: builds program extensions (.hxe).
// Format and interface: extensions/README.md. Patch extensions are made in
// HexRegius itself, from an ORI / MOD comparison.
//
//   pack <folder> [out]    builds the extension of <folder> (Cargo.toml +
//                          extension.json): <id>-<version>.hxe in
//                          src-tauri/target/extensions, or in [out]
//   test-fixture           extensions/demo packed into src-tauri/testdata
//                          (tests of extensions.rs)

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// Always inside src-tauri/target, like every Rust build of the project.
const target = join(root, 'src-tauri', 'target', 'extensions');
const MAGIC = Buffer.from('HXEXT1\0\0', 'latin1');

function fail(message) {
  console.error(message);
  process.exit(1);
}

function run(command, args, options = {}) {
  const r = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (r.status !== 0) fail(`Failed: ${r.error?.message ?? `exit code ${r.status}`}`);
}

const block = (bytes) => {
  const length = Buffer.alloc(4);
  length.writeUInt32LE(bytes.length);
  return Buffer.concat([length, bytes]);
};

function readManifest(folder) {
  const file = join(folder, 'extension.json');
  if (!existsSync(file)) fail(`No extension.json in ${folder}`);
  const m = JSON.parse(readFileSync(file, 'utf8'));
  if (!/^[a-z0-9-]{1,64}$/.test(m.id ?? '')) fail('extension.json: "id" takes lowercase letters, digits and dashes (64 at most)');
  if (!/^\d+\.\d+\.\d+$/.test(m.version ?? '')) fail('extension.json: "version" must be X.Y.Z');
  if (!m.name || m.api !== 1) fail('extension.json: "name" is missing, or "api" is not 1');
  return { ...m, kind: 'program' };
}

/** Builds the crate of `folder` to WebAssembly and returns the module. */
function build(folder) {
  const cargo = join(folder, 'Cargo.toml');
  if (!existsSync(cargo)) fail(`No Cargo.toml in ${folder}`);
  const lib = /^\s*name\s*=\s*"([^"]+)"/m.exec(readFileSync(cargo, 'utf8'))?.[1]?.replaceAll('-', '_');
  // The path of the sources (user name...) is not left in the module.
  const separator = '\x1f';
  const remap = [`--remap-path-prefix=${homedir()}=~`, `--remap-path-prefix=${folder}=.`].join(separator);
  run('cargo', ['build', '--release', '--target', 'wasm32-unknown-unknown', '--manifest-path', cargo, '--target-dir', target], {
    env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: remap },
  });
  return readFileSync(join(target, 'wasm32-unknown-unknown', 'release', `${lib}.wasm`));
}

function pack(folder, outFile) {
  const manifest = readManifest(folder);
  const wasm = build(folder);
  const out = outFile ?? join(target, `${manifest.id}-${manifest.version}.hxe`);
  writeFileSync(out, Buffer.concat([MAGIC, block(Buffer.from(JSON.stringify(manifest))), wasm]));
  console.log(`${manifest.name} ${manifest.version}: ${out}`);
}

const [command, ...args] = process.argv.slice(2);
mkdirSync(target, { recursive: true });

if (command === 'pack' && args[0]) {
  pack(resolve(args[0]), args[1] && resolve(args[1]));
} else if (command === 'test-fixture') {
  const data = join(root, 'src-tauri', 'testdata');
  mkdirSync(data, { recursive: true });
  pack(join(root, 'extensions', 'demo'), join(data, 'demo.hxe'));
} else {
  fail('npm run extension -- pack <folder> [out.hxe] | test-fixture');
}
