// Updates: a few seconds after start-up the app looks for a newer version
// (latest.json of the latest GitHub release, see plugins.updater in
// tauri.conf.json). If there is one, a link shows up in the home screen
// footer; About has a "Check for updates" button. The installer is checked
// against the public key before it runs, then the app closes and reopens.

import { check } from '@tauri-apps/plugin-updater';
import { confirmDiscardEdits } from './session.js';
import { setStatus } from './utils.js';

const STARTUP_DELAY_MS = 4000;

const chip = document.getElementById('update-chip');
const aboutLine = document.getElementById('about-update');
const btnCheck = document.getElementById('btn-check-update');

/** Update found by the last check (null: none, or not checked yet). */
let pending = null;
/** The installer of `pending` is already downloaded (install declined once). */
let downloaded = false;
let busy = false;

function setAboutLine(text) {
  if (aboutLine) aboutLine.textContent = text;
}

function showAvailable(update) {
  pending = update;
  const label = `Update to v${update.version}`;
  if (chip) {
    chip.textContent = `· ${label} available`;
    chip.classList.remove('hidden');
  }
  if (btnCheck) btnCheck.textContent = label;
  setAboutLine(`Version ${update.version} is available.`);
}

async function lookForUpdate() {
  const update = await check();
  if (update) showAvailable(update);
  return update;
}

async function install() {
  if (!pending || busy) return;
  busy = true;
  if (btnCheck) btnCheck.disabled = true;
  try {
    let total = 0;
    let received = 0;
    if (!downloaded) await pending.download((event) => {
      if (event.event === 'Started') {
        total = event.data.contentLength || 0;
      } else if (event.event === 'Progress') {
        received += event.data.chunkLength;
        const pct = total ? ` ${Math.min(100, Math.round((received / total) * 100))} %` : '';
        setStatus(`Downloading the update…${pct}`, 'busy');
        setAboutLine(`Downloading…${pct}`);
      }
    });
    downloaded = true;
    // Asked only now: edits made during the download count too. The
    // installer closes the app without going through onCloseRequested.
    if (!(await confirmDiscardEdits())) {
      setStatus('Update downloaded, not installed: save your work, then install it from About.', 'idle');
      setAboutLine('Downloaded. Save your work, then install it.');
      return;
    }
    setStatus('Installing the update…', 'busy');
    setAboutLine('Installing… HexRegius will restart.');
    await pending.install();
  } catch (err) {
    setStatus(`Update failed: ${err}`, 'error');
    setAboutLine(`Update failed: ${err}`);
  } finally {
    busy = false;
    if (btnCheck) btnCheck.disabled = false;
  }
}

chip?.addEventListener('click', install);

btnCheck?.addEventListener('click', async () => {
  if (pending) {
    install();
    return;
  }
  if (busy) return;
  busy = true;
  btnCheck.disabled = true;
  setAboutLine('Checking…');
  try {
    if (!(await lookForUpdate())) setAboutLine('HexRegius is up to date.');
  } catch (err) {
    setAboutLine(`Cannot check for updates: ${err}`);
  } finally {
    busy = false;
    btnCheck.disabled = false;
  }
});

// Silent check at start-up: offline or no release yet is not an error worth
// showing; the About button reports it when asked.
setTimeout(() => {
  lookForUpdate().catch((err) => console.warn('Update check failed:', err));
}, STARTUP_DELAY_MS);
