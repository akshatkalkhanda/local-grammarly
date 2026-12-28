// NSWorkspace reads the app receiving key events without a System Events
// scripting query. Keep the returned PID so we can restore the same process.
export const FRONTMOST_APP_SCRIPT = 'ObjC.import("AppKit"); var front = $.NSWorkspace.sharedWorkspace.frontmostApplication; front.isNil() ? "" : JSON.stringify({pid: Number(front.processIdentifier), bundleId: ObjC.unwrap(front.bundleIdentifier), name: ObjC.unwrap(front.localizedName)});';

export function parseFrontmostApp(output, ownPid) {
  let candidate;
  try { candidate = JSON.parse(String(output).trim()); }
  catch { return null; }
  if (!Number.isSafeInteger(candidate?.pid) || candidate.pid <= 0 || candidate.pid === ownPid) return null;
  return {
    pid: candidate.pid,
    ...(typeof candidate.name === 'string' && candidate.name ? { name: candidate.name } : {}),
    ...(typeof candidate.bundleId === 'string' && candidate.bundleId ? { bundleId: candidate.bundleId } : {})
  };
}

export function parseFrontmostPid(output, ownPid) {
  const pid = Number(String(output).trim());
  return Number.isSafeInteger(pid) && pid > 0 && pid !== ownPid ? { pid } : null;
}

export async function readFrontmostMacApp(execFileAsync, ownPid) {
  const { stdout } = await execFileAsync('osascript', ['-l', 'JavaScript', '-e', FRONTMOST_APP_SCRIPT]);
  return parseFrontmostApp(stdout, ownPid);
}

export async function activateMacApp(execFileAsync, pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid source app process.');
  const script = `ObjC.import("AppKit"); var target = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid}); target.isNil() ? "false" : String(target.activateWithOptions(2));`;
  const { stdout } = await execFileAsync('osascript', ['-l', 'JavaScript', '-e', script]);
  if (stdout.trim() !== 'true') throw new Error('The original app could not be activated.');
}

export function isMacInputPermissionError(error) {
  const detail = `${error?.stderr ?? ''} ${error?.message ?? ''}`;
  return /not allowed assistive access|not authorized to send apple events|not authorized to send keystrokes|(?:-25211|-1743)/i.test(detail);
}

// Physical shortcut keys work even with a non-Latin input source. Bound the
// automation call so a permission dialog cannot leave Replace stuck forever.
export async function sendMacCommandKey(execFileAsync, key) {
  const codes = { c: 8, v: 9, z: 6 };
  if (!(key in codes)) throw new Error('Unsupported command key.');
  return execFileAsync('osascript', ['-e', `tell application "System Events" to key code ${codes[key]} using command down`], { timeout: 5000 });
}

// The change count detects a new copy without clearing what is already there.
// Password managers mark their copies with the nspasteboard.org types below.
export const PASTEBOARD_SCRIPT = 'ObjC.import("AppKit"); var board = $.NSPasteboard.generalPasteboard; JSON.stringify({ changeCount: Number(board.changeCount), types: ObjC.deepUnwrap(board.types) || [] });';
const PRIVATE_TYPES = ['org.nspasteboard.concealedtype', 'org.nspasteboard.transienttype', 'com.agilebits.onepassword'];

export function parsePasteboard(output) {
  const state = JSON.parse(String(output).trim());
  if (!Number.isSafeInteger(state?.changeCount) || !Array.isArray(state.types)) throw new Error('Could not read the clipboard state.');
  return { changeCount: state.changeCount, isPrivate: state.types.some(type => PRIVATE_TYPES.includes(String(type).toLowerCase())) };
}

export async function readPasteboard(execFileAsync) {
  const { stdout } = await execFileAsync('osascript', ['-l', 'JavaScript', '-e', PASTEBOARD_SCRIPT], { timeout: 2500 });
  return parsePasteboard(stdout);
}
