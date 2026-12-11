// Updates: a few seconds after start-up the app looks for a newer version
// (latest.json of the latest GitHub release, see plugins.updater in
// tauri.conf.json). If there is one, a "What's new" window shows what it
// brings (the "What's new" part of its release notes) with Install now /
// Later, once per version; then a link stays in the home screen footer and
// About has the update button. The installer is checked against the public
// key before it runs, then the app closes and reopens.
//
// After an update, the first start shows what changed since the version used
// before: the notes of CHANGELOG.md, bundled in the app (the version last
// started is kept in localStorage).

/* global __APP_VERSION__ */
import { check } from '@tauri-apps/plugin-updater';
import changelog from '../../CHANGELOG.md?raw';
import { confirmDiscardEdits } from './session.js';
import { changelogBetween, compareVersions, escapeHtml, renderNotes, setStatus, whatsNewOf } from './utils.js';

const STARTUP_DELAY_MS = 4000;
/** Version of the last start (the "updated" window compares with it). */
const VERSION_KEY = 'hexregius.lastVersion';
/** Version whose window was shown by the start-up check (shown once). */
const OFFERED_KEY = 'hexregius.updateOffered';

const chip = document.getElementById('update-chip');
const aboutLine = document.getElementById('about-update');
const btnCheck = document.getElementById('btn-check-update');
const overlay = document.getElementById('update-overlay');
const titleEl = document.getElementById('update-title');
const subEl = document.getElementById('update-sub');
const notesEl = document.getElementById('update-notes');
const btnInstall = document.getElementById('btn-update-install');
const btnClose = document.getElementById('btn-update-close');

/** Update found by the last check (null: none, or not checked yet). */
let pending = null;
/** The installer of `pending` is already downloaded (install declined once). */
let downloaded = false;
let busy = false;

function setAboutLine(text) {
  if (aboutLine) aboutLine.textContent = text;
}

function storageGet(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function storageSet(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage unavailable */
  }
}

// ---------------------------------------------------------------------------
// "What's new" window
// ---------------------------------------------------------------------------

const isOpen = () => !!overlay && !overlay.classList.contains('hidden');

/** Opens the window. withInstall: "Install now" / "Later", else one "OK". */
function openWindow(title, sub, notesHtml, withInstall) {
  if (!overlay) return;
  if (titleEl) titleEl.textContent = title;
  if (subEl) subEl.textContent = sub;
  if (notesEl) {
    notesEl.innerHTML = notesHtml;
    notesEl.scrollTop = 0;
  }
  btnInstall?.classList.toggle('hidden', !withInstall);
  if (btnClose) btnClose.textContent = withInstall ? 'Later' : 'OK';
  overlay.classList.remove('hidden');
  (withInstall ? btnInstall : btnClose)?.focus();
}

function closeWindow() {
  overlay?.classList.add('hidden');
}

/** The update found: what it brings, Install now / Later. */
function offerUpdate(update) {
  const notes = renderNotes(whatsNewOf(update.body));
  openWindow(
    `HexRegius v${update.version} is available`,
    `You have v${__APP_VERSION__}. Install it now? HexRegius will close and restart.`,
    notes || '<p>No details were published for this version.</p>',
    true
  );
}

/**
 * First start after an update: what changed since the version started
 * before. A first install shows nothing. 0.9.0 and older did not record
 * their version: a start without it, on a computer where HexRegius was
 * already used (tour done or recent files), is taken as an update.
 */
function showUpdated() {
  const current = __APP_VERSION__;
  const last = storageGet(VERSION_KEY);
  const usedBefore = !!(storageGet('hexregius.tourDone') || storageGet('hexregius.recent'));
  storageSet(VERSION_KEY, current);
  if (last ? compareVersions(current, last) <= 0 : !usedBefore) return;
  const sections = changelogBetween(changelog, last, current);
  if (!sections.length) return;
  const several = sections.length > 1;
  const html = sections.map((s) => (several ? `<h4>v${escapeHtml(s.version)}</h4>` : '') + renderNotes(s.text)).join('');
  openWindow(
    `HexRegius was updated to v${current}`,
    last ? `The update from v${last} was installed. What's new:` : "The update was installed. What's new:",
    html,
    false
  );
}

btnInstall?.addEventListener('click', () => {
  closeWindow();
  install();
});
btnClose?.addEventListener('click', closeWindow);
overlay?.addEventListener('click', (e) => {
  if (e.target === overlay) closeWindow();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && isOpen()) closeWindow();
});

// ---------------------------------------------------------------------------
// Check, download, install
// ---------------------------------------------------------------------------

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

// The footer link and the About button show what the update brings first.
chip?.addEventListener('click', () => {
  if (pending) offerUpdate(pending);
});

btnCheck?.addEventListener('click', async () => {
  if (pending) {
    offerUpdate(pending);
    return;
  }
  if (busy) return;
  busy = true;
  btnCheck.disabled = true;
  setAboutLine('Checking…');
  try {
    const update = await lookForUpdate();
    if (update) offerUpdate(update);
    else setAboutLine('HexRegius is up to date.');
  } catch (err) {
    setAboutLine(`Cannot check for updates: ${err}`);
  } finally {
    busy = false;
    btnCheck.disabled = false;
  }
});

showUpdated();

// Silent check at start-up: offline or no release yet is not an error worth
// showing; the About button reports it when asked. The window opens once per
// version, and not over another one.
setTimeout(() => {
  lookForUpdate()
    .then((update) => {
      if (!update || storageGet(OFFERED_KEY) === update.version || isOpen()) return;
      storageSet(OFFERED_KEY, update.version);
      offerUpdate(update);
    })
    .catch((err) => console.warn('Update check failed:', err));
}, STARTUP_DELAY_MS);
