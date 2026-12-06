// exhaust.mjs — per-model quota exhaustion tracking for the delegation economy.
// A 429/RESOURCE_EXHAUSTED marks ONLY the failing model, never its pool or sibling models.

export function parseResetMs(text) {
  if (!text || typeof text !== 'string') return null;

  // 1. JSON retryDelay like `retryDelay\":\"62690s` or `retryDelay: 62690s`
  const mRetry = text.match(/retryDelay["']?\s*:\s*["']?(\d+)s?["']?/i);
  if (mRetry) {
    return parseInt(mRetry[1], 10) * 1000;
  }

  // 2. Phrase `Resets in 68h54m32s` (any subset of h/m/s, e.g. `12m`, `45s`, `2h5m`)
  const mResets = text.match(/resets\s+in\s+(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?/i);
  if (mResets && (mResets[1] || mResets[2] || mResets[3])) {
    const h = parseInt(mResets[1] || '0', 10);
    const m = parseInt(mResets[2] || '0', 10);
    const s = parseInt(mResets[3] || '0', 10);
    return (h * 3600 + m * 60 + s) * 1000;
  }

  // 3. Bare <n>s (e.g. `45s`, `62690s`)
  // shortcut: in a quota blob a bare "<n>s" is taken as the retry delay; upgrade if false resets appear.
  const mBare = text.match(/(?<![\w.])(\d+)s(?![\w])/i);
  if (mBare) {
    return parseInt(mBare[1], 10) * 1000;
  }

  // 4. Daily free-tier caps (e.g. OpenRouter "free-models-per-day") reset at 00:00 UTC.
  if (/free-models-per-day|per[-\s]?day|daily limit/i.test(text)) {
    const now = new Date();
    const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0);
    return next - now.getTime();
  }

  return null;
}

export function markModelExhausted(poolStatus, modelId, text) {
  if (!poolStatus) poolStatus = {};
  poolStatus.exhausted_models = poolStatus.exhausted_models || {};
  const ms = parseResetMs(text);
  poolStatus.exhausted_models[modelId] = {
    reset: (ms != null ? new Date(Date.now() + ms).toISOString() : null),
    reason: 'quota',
    at: new Date().toISOString()
  };
  return poolStatus;
}

export function modelExhausted(poolStatus, modelId) {
  const e = poolStatus && poolStatus.exhausted_models && poolStatus.exhausted_models[modelId];
  if (!e) return false;
  if (!e.reset) return true;
  return Date.parse(e.reset) > Date.now();
}

export function pruneExhausted(poolStatus) {
  if (poolStatus && poolStatus.exhausted_models) {
    for (const [k, v] of Object.entries(poolStatus.exhausted_models)) {
      if (v && v.reset && Date.parse(v.reset) <= Date.now()) {
        delete poolStatus.exhausted_models[k];
      }
    }
  }
  return poolStatus;
}
