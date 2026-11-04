import { openSync, closeSync, unlinkSync } from 'node:fs';

// Cross-process best-effort lock on an arbitrary lockfile path. Spins ~2s then proceeds.
export function withFileLock(lockPath, fn) {
  const sleep = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {} };
  for (let i = 0; i < 100; i++) {
    let fd;
    try { fd = openSync(lockPath, 'wx'); } catch (e) { if (e.code !== 'EEXIST') throw e; sleep(20); continue; }
    try { return fn(); } finally { try { closeSync(fd); } catch {} try { unlinkSync(lockPath); } catch {} }
  }
  return fn();
}
