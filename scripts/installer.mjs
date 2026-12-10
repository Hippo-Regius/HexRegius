// npm run installer: release build of the Windows installers.
//
// The updater files (signed installer + .sig) need the private update key.
// With the key in ~/.tauri (hexregius-updater.key and .password, kept out
// of the repository), they are built and signed like in the release
// workflow; without it, the installers are built without them instead of
// failing.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

rmSync('src-tauri/target/release/bundle', { recursive: true, force: true });

const env = { ...process.env };
// The CLI run by node itself, without a shell (the --config JSON keeps its quotes).
const args = ['node_modules/@tauri-apps/cli/tauri.js', 'build'];
const keyFile = join(homedir(), '.tauri', 'hexregius-updater.key');
const passwordFile = join(homedir(), '.tauri', 'hexregius-updater.password');

if (env.TAURI_SIGNING_PRIVATE_KEY) {
  console.log('Update key: from the environment.');
} else if (existsSync(keyFile)) {
  env.TAURI_SIGNING_PRIVATE_KEY = readFileSync(keyFile, 'utf8').trim();
  if (existsSync(passwordFile)) env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD = readFileSync(passwordFile, 'utf8').trim();
  console.log(`Update key: ${keyFile}`);
} else {
  console.log('No update key found: installers built without the updater files.');
  args.push('--config', JSON.stringify({ bundle: { createUpdaterArtifacts: false } }));
}

const result = spawnSync(process.execPath, args, { stdio: 'inherit', env });
process.exit(result.status ?? 1);
