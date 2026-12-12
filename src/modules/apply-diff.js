// "Apply to…": applies the changes File 1 (ORI) -> File 2 (MOD, as it is in
// the editor, edits included) to another file of the same ECU / software.
//
// 1. pick the target file; 2. Rust checks each changed zone (target = ORI ->
// written, = MOD -> already done, else conflict -> left untouched) and the
// ECU identification; 3. confirmation with the counts; 4. save as a new
// file; 5. optionally open target vs patched file to check the result.

import { invoke } from '@tauri-apps/api/core';
import { ask, message, open, save } from '@tauri-apps/plugin-dialog';
import { state } from './state.js';
import { binaryName, fmtHex, setStatus } from './utils.js';
import { pushBufferToRust } from './session.js';
import { openFiles } from './files.js';

const btn = document.getElementById('btn-apply-diff');

const nameOf = (p) => String(p).split(/[\\/]/).pop();
const plural = (n, word) => `${n} ${word}${n > 1 ? 's' : ''}`;

/** "car_b.bin" -> "car_b_patched.bin", in the target's folder. */
function patchedPath(target) {
  const m = /^(.*?)(\.[^.\\/]+)?$/.exec(target);
  return binaryName(`${m[1]}_patched${m[2] || '.bin'}`);
}

function summaryText(plan, target) {
  const lines = [`${nameOf(state.file1Name)} → ${nameOf(state.file2Name)} applied to ${nameOf(target)}:`, ''];
  lines.push(`• ${plural(plan.applied, 'zone')} will be written (${plural(plan.changed_bytes, 'byte')})`);
  if (plan.already) lines.push(`• ${plural(plan.already, 'zone')} already modified the same way (kept)`);
  if (plan.conflicts) {
    const list = plan.conflict_zones.slice(0, 8).map((z) => fmtHex(z.offset)).join(', ');
    const more = plan.conflicts > 8 ? '…' : '';
    lines.push(`• ${plural(plan.conflicts, 'zone')} NOT applied: the target differs from the ORI there (${list}${more})`);
  }
  if (plan.target_warning) lines.push('', `⚠ ${plan.target_warning}`);
  if (plan.ecu_mismatches.length) {
    lines.push('', '⚠ The ECU identification differs from the ORI:');
    for (const [label, a, b] of plan.ecu_mismatches) lines.push(`   ${label}: ORI ${a} — target ${b}`);
  }
  return lines.join('\n');
}

async function applyDiff() {
  if (state.isSingleMode || !state.activeBytes.length) return;
  try {
    const target = await open({
      multiple: false,
      title: 'File to apply the changes to',
      filters: [{ name: 'Binary / ECU Dumps', extensions: ['bin', 'ori', 'mod', 'hex', 's19', 'mot', 'srec', 'rom', 'ecu', '*'] }],
    });
    if (typeof target !== 'string') return;

    setStatus('Checking the target file…', 'busy');
    // The MOD is the editor buffer (edits included).
    await pushBufferToRust();
    const plan = await invoke('cmd_apply_diff', { targetPath: target, outputPath: null, expected: null });
    const text = summaryText(plan, target);

    if (!plan.applied) {
      await message(`${text}\n\nNothing to write.`, { title: 'Apply changes', kind: plan.conflicts ? 'warning' : 'info' });
      setStatus(`Apply: nothing to write to ${nameOf(target)}`, 'idle');
      return;
    }
    const warn = plan.conflicts > 0 || plan.ecu_mismatches.length > 0 || !!plan.target_warning;
    const go = await ask(`${text}\n\nSave the patched file?`, {
      title: 'Apply changes',
      kind: warn ? 'warning' : 'info',
      okLabel: 'Save as…',
      cancelLabel: 'Cancel',
    });
    if (!go) {
      setStatus('Apply: cancelled', 'idle');
      return;
    }
    const out = await save({
      defaultPath: patchedPath(target),
      filters: [{ name: 'Binary File', extensions: ['bin', 'mod', 'ori', '*'] }],
    });
    if (!out) {
      setStatus('Apply: cancelled', 'idle');
      return;
    }
    // Same buffer as the check (edits made meanwhile are sent too), and the
    // fingerprint of the confirmed plan: Rust writes nothing if anything changed.
    await pushBufferToRust();
    await invoke('cmd_apply_diff', { targetPath: target, outputPath: out, expected: plan.fingerprint });
    setStatus(
      `Applied ${plural(plan.applied, 'zone')} to ${nameOf(out)}${plan.conflicts ? ` — ${plural(plan.conflicts, 'zone')} skipped` : ''}`,
      warn ? 'idle' : 'ready'
    );

    const check = await ask(`Saved as ${nameOf(out)}.\n\nOpen ${nameOf(target)} vs ${nameOf(out)} to check the result?`, {
      title: 'Apply changes',
      kind: 'info',
      okLabel: 'Open',
      cancelLabel: 'Not now',
    });
    if (check) await openFiles(target, out);
  } catch (err) {
    setStatus(`Apply failed: ${err}`, 'error');
    try {
      await message(String(err), { title: 'Apply changes', kind: 'error' });
    } catch {
      /* dialog unavailable */
    }
  }
}

btn?.addEventListener('click', applyDiff);
