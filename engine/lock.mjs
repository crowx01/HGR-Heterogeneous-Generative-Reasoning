import { openSync, closeSync, unlinkSync, writeFileSync, writeSync, readFileSync, renameSync, statSync } from 'node:fs';

const sleep = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

// A lock is stale when the process that wrote it is gone. A lock with no readable pid is only
// stale once it is old enough that its writer cannot still be between open() and write().
function isStale(lockPath, content) {
  const pid = Number.parseInt(content, 10);
  if (pid > 0) {
    try { process.kill(pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; }
  }
  try { return Date.now() - statSync(lockPath).mtimeMs > 5000; } catch { return false; }
}

function breakStale(lockPath) {
  let content;
  try { content = readFileSync(lockPath, 'utf8'); } catch { return; }
  if (!isStale(lockPath, content)) return;
  // One process at a time may break a lock, and it looks again before it does. Otherwise a slow
  // contender could remove the fresh lock of whoever took over first.
  const breaker = `${lockPath}.break`;
  let fd;
  try { fd = openSync(breaker, 'wx'); } catch {
    try { if (Date.now() - statSync(breaker).mtimeMs > 5000) unlinkSync(breaker); } catch {}
    return;
  }
  closeSync(fd);
  try { if (readFileSync(lockPath, 'utf8') === content) unlinkSync(lockPath); } catch {}
  finally { try { unlinkSync(breaker); } catch {} }
}

// Cross-process lock on a lockfile. Waits for a live holder, takes over from a dead one, and
// throws on timeout. It never runs fn unlocked: a lost ledger update is an uncounted dispatch.
export function withFileLock(lockPath, fn, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let fd;
    try { fd = openSync(lockPath, 'wx'); } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      breakStale(lockPath);
      if (Date.now() > deadline) throw new Error(`could not get lock ${lockPath} within ${timeoutMs}ms`);
      sleep(20);
      continue;
    }
    try {
      try { writeSync(fd, String(process.pid)); } finally { closeSync(fd); }
      return fn();
    } finally { try { unlinkSync(lockPath); } catch { /* already gone */ } }
  }
}

// Readers never see a half-written file.
export function writeJsonAtomic(path, value) {
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
    renameSync(tmp, path);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* never written */ }
    throw e;
  }
}
