// run.mjs: starts relays and makes sure none outlives the engine. A relay drives an agent that can run
// commands unattended, so killing the mission has to stop it too.
import { spawn } from 'node:child_process';
import { constants } from 'node:os';

const live = new Set();
let stopping = false;

// Resolves when the relay is gone, however it ended. Its result.json tells the rest.
export function runRelay(args) {
  return new Promise((resolve) => {
    if (stopping) return; // the engine is on its way out: start nothing new, and never resolve
    const child = spawn(process.execPath, args, { stdio: 'inherit' });
    live.add(child);
    const done = () => { live.delete(child); if (!stopping) resolve(); };
    child.on('exit', done);
    child.on('error', (e) => { console.warn('WARN relay spawn error:', e.message); done(); });
  });
}

// On a kill: stop the relays (they stop their CLI and write an "aborted" result), then clean up, then
// exit with the usual 128+n. SIGKILL cannot be caught by any program.
export function onAbort(cleanup, graceMs = 8000) {
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, async () => {
      if (stopping) return;
      stopping = true;
      console.error(`${sig}: stopping ${live.size} relay(s)`);
      for (const c of live) c.kill('SIGTERM');
      const deadline = Date.now() + graceMs;
      while (live.size && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      for (const c of live) c.kill('SIGKILL');
      try { cleanup(sig); } catch (e) { console.error('WARN cleanup failed:', e.message); }
      process.exit(128 + constants.signals[sig]);
    });
  }
}

// Checked before anything is spent: with a bad value every relay would refuse to start.
export function assertRunArgs({ timeout, cd }, isDir) {
  if (timeout !== undefined && !/^(?=\d)(\d+h)?(\d+m)?(\d+s)?$/.test(timeout)) throw new Error(`invalid --timeout ${JSON.stringify(timeout)}: use 90s, 30m or 1h30m`);
  if (!isDir(cd)) throw new Error(`--cd is not a directory: ${cd}`);
}
