// exhaust.mjs — per-model quota exhaustion tracking for the delegation economy.
// A 429/RESOURCE_EXHAUSTED marks ONLY the failing model, never its pool or sibling models.

// How long a quota mark lasts when the error names no reset time. Without a limit, one unexplained
// 429 would remove a model from the fleet for good.
export const DEFAULT_EXHAUST_MS = 6 * 3600 * 1000;

const PROVIDER_QUOTA_RE = /resource_exhausted|resource has been exhausted|exceeded your current quota|insufficient_quota|RateLimitError|quota[^\n]{0,20}exceeded|payment method is required|add (a )?payment method|free-models-per-day|\b429\b[^\n]{0,40}(quota|too many requests)/i;
const QUOTA_RE = /resource.?exhausted|exceeded your current quota|insufficient_quota|quota.*exceeded|\b429\b|too many requests|rate.?limit|payment method is required|add (a )?payment method|no longer free|requires? (a )?paid|free-models-per-day/i;

// An answer that is itself an error message, as opposed to a report that mentions one.
const ERROR_ANSWER_RE = /^\W*(\w*error\b|429\b|resource_exhausted|rate.?limit|quota|you('ve| have)? exceeded|too many requests)/i;

const MAX_WAIT_MS = 7 * 86400 * 1000;
const duration = (d, h, m, s) => (Number(d || 0) * 86400 + Number(h || 0) * 3600 + Number(m || 0) * 60 + Number(s || 0)) * 1000;

export function parseResetMs(text) {
  if (!text || typeof text !== 'string') return null;

  // 1. JSON retryDelay: `retryDelay": "62690s"`
  const mRetry = text.match(/retryDelay[\\"']*\s*:\s*[\\"']*(\d+(?:\.\d+)?)s?/i);
  if (mRetry) return Math.ceil(Number(mRetry[1]) * 1000);

  // 2. `Resets in 68h54m32s`, `try again in 7m12.5s`, `retry after 45s`. The words are required:
  // a bare "5s" in a log is far more often a timeout or a latency than a quota reset.
  const re = /(?:resets?|try again|retry|wait)(?:[ -](?:in|after))?:?\s+(?:(\d+)\s*d(?:ays?)?)?\s*(?:(\d+)\s*h(?:(?:ou)?rs?)?)?\s*(?:(\d+(?:\.\d+)?)\s*m(?:in(?:ute)?s?)?(?!s))?\s*(?:(\d+(?:\.\d+)?)\s*s(?:ec(?:onds?)?)?)?\b/gi;
  // The longest one counts: "wait 5s and retry, your quota resets in 20h" is a 20 hour limit.
  const waits = [...text.matchAll(re)].map((m) => duration(m[1], m[2], m[3], m[4])).filter((ms) => ms > 0);
  if (waits.length) return Math.ceil(Math.min(MAX_WAIT_MS, Math.max(...waits)));

  // 3. HTTP header, plain seconds: `Retry-After: 30`
  const mHeader = text.match(/retry-after["']?\s*[:=]\s*["']?(\d+)\b/i);
  if (mHeader) return parseInt(mHeader[1], 10) * 1000;

  // 4. Daily free-tier caps (e.g. OpenRouter "free-models-per-day") reset at 00:00 UTC.
  if (/free-models-per-day|per[-\s]?day|daily limit/i.test(text)) {
    const now = new Date();
    const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0);
    return next - now.getTime();
  }

  return null;
}

const asText = (v) => (Array.isArray(v) ? v.join('\n') : String(v || ''));

// Error events only. The rest of an event stream is tool output, where a scanned target's own
// "429 Too Many Requests" says nothing about the model's quota.
function errorEvents(events) {
  return String(events || '').split('\n').filter((line) => {
    try {
      const e = JSON.parse(line);
      return /error/i.test(e.type || '') || Boolean(e.error);
    } catch { return false; }
  }).join('\n');
}

// Returns the provider's quota error from a relay result, or null. A run that worked (exit 0, or a
// fresh handoff: `productive`) has to show a provider's own wording, because a pentest report can
// well say "no rate limiting" or quote a target's 429.
export function quotaError(result, { failed, productive = false } = {}) {
  if (!result) return null;
  const finalMessage = asText(result.finalMessage);
  // Exit 0 with a real answer: whatever went wrong on the way was recovered from.
  if (!failed && finalMessage.trim() && !(finalMessage.length < 600 && ERROR_ANSWER_RE.test(finalMessage))) return null;
  const own = [asText(result.error), asText(result.stderrTail), errorEvents(result._events)].join('\n');
  // Some CLIs print the quota error as their answer, some at the end of a long log. A long answer
  // from a run that worked is a report, so it is not searched.
  const answer = failed || finalMessage.length < 600 ? finalMessage.slice(-600) : '';
  const hit = (failed && !productive && QUOTA_RE.test(own)) || PROVIDER_QUOTA_RE.test(own) || (!productive && PROVIDER_QUOTA_RE.test(answer));
  return hit ? `${own}\n${answer}` : null;
}

// Pool health, shared by every selector so they cannot disagree about which pools are usable.
export function poolUp(poolStatus, pool) {
  const p = poolStatus?.pools?.[pool];
  if (!p) return false;
  if (p.status === 'UP' || p.status === 'UP_THROTTLED') return true;
  return (p.status === 'EXHAUSTED' || p.status === 'DOWN_429') && Boolean(p.reset) && Date.parse(p.reset) <= Date.now();
}

export function markModelExhausted(poolStatus, modelId, text) {
  if (!poolStatus) poolStatus = {};
  poolStatus.exhausted_models = poolStatus.exhausted_models || {};
  const ms = parseResetMs(text);
  poolStatus.exhausted_models[modelId] = {
    reset: new Date(Date.now() + (ms ?? DEFAULT_EXHAUST_MS)).toISOString(),
    reason: 'quota',
    at: new Date().toISOString()
  };
  return poolStatus;
}

// Marks written without a reset time (older files too) expire DEFAULT_EXHAUST_MS after they were made.
function resetTime(e) {
  const reset = Date.parse(e.reset);
  if (!Number.isNaN(reset)) return reset;
  const at = Date.parse(e.at);
  return Number.isNaN(at) ? 0 : at + DEFAULT_EXHAUST_MS;
}

export function modelExhausted(poolStatus, modelId) {
  const e = poolStatus && poolStatus.exhausted_models && poolStatus.exhausted_models[modelId];
  if (!e) return false;
  return resetTime(e) > Date.now();
}

export function pruneExhausted(poolStatus) {
  if (poolStatus && poolStatus.exhausted_models) {
    for (const [k, v] of Object.entries(poolStatus.exhausted_models)) {
      if (!v || resetTime(v) <= Date.now()) {
        delete poolStatus.exhausted_models[k];
      }
    }
  }
  return poolStatus;
}
