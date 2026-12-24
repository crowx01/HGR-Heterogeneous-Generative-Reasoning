// guard.mjs — snapshot critical config files before a dispatch, restore them if the dispatch mutated them.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";

// live-tier.mjs stamps every roster it writes. A dispatch can run for half an hour, and another
// mission may re-tier in that time: a roster that matches the stamp is the engine's own work.
const stampPath = (dir) => `${dir}/models.json.sha256`;
const digest = (text) => createHash("sha256").update(text).digest("hex");
export function stampRoster(dir) {
  writeFileSync(stampPath(dir), digest(readFileSync(`${dir}/models.json`, "utf8")) + "\n");
}
function engineWrote(dir, text) {
  try { return readFileSync(stampPath(dir), "utf8").trim() === digest(text); } catch { return false; }
}

export function snapshotCritical(dir) {
  const snapshots = {};
  for (const name of ["models.json", "config.json"]) {
    try {
      snapshots[name] = existsSync(`${dir}/${name}`) ? readFileSync(`${dir}/${name}`, "utf8") : null;
    } catch { snapshots[name] = null; }
  }
  return {
    restore() {
      for (const name of ["models.json", "config.json"]) {
        try {
          const path = `${dir}/${name}`;
          const now = existsSync(path) ? readFileSync(path, "utf8") : null;
          const before = snapshots[name];
          const changed =
            (now !== null && before !== null && now !== before) ||
            (now === null && before !== null);
          if (changed && !(name === "models.json" && now !== null && engineWrote(dir, now))) {
            // It may have been the user's own edit, so keep it.
            const aside = `${path}.rejected-${Date.now()}`;
            if (now !== null) writeFileSync(aside, now);
            writeFileSync(path, before);
            console.error(`GUARD: restored ${name}, it changed during a dispatch.${now !== null ? ` The changed version is in ${aside}` : ""}`);
          }
        } catch { /* never throw into the caller */ }
      }
    },
  };
}
