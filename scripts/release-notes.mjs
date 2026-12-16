// Body of the GitHub release of a version: its section of CHANGELOG.md as
// "What's new", then the install instructions and the official source. tauri-action also writes it
// into latest.json ("notes"), which the app shows when it finds the update
// (updater.js). Used by .github/workflows/release.yml.
//
//   node scripts/release-notes.mjs 1.0.0
//
// Fails when CHANGELOG.md has no section (or an empty one) for the version.
import fs from 'node:fs';
import { changelogSections, compareVersions } from '../src/modules/utils.js';

const version = String(process.argv[2] || '').replace(/^v/i, '');
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error('usage: node scripts/release-notes.mjs X.Y.Z');
  process.exit(2);
}
const md = fs.readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
const section = changelogSections(md).find((s) => compareVersions(s.version, version) === 0);
if (!section?.text) {
  console.error(`CHANGELOG.md has no notes for ${version}: add a "## ${version}" section first.`);
  process.exit(1);
}

process.stdout.write(`### What's new

${section.text}

### Install

Download **HexRegius_*_x64-setup.exe** below and run it.

On first launch, Windows may show "Windows protected your PC": click **More info**, then **Run anyway**.

### Official source

HexRegius is published only on https://github.com/Hippo-Regius/HexRegius. Copies of the **.exe** on other websites are not checked by this project and may contain malware. HexRegius is free and the author never sells it: if you paid for it, you were scammed. The SHA-256 of each file is shown next to its name below.
`);
