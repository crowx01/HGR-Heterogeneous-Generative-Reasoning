#!/usr/bin/env node
// fleet-proxy: one endpoint fronting every local coding CLI, spoken in BOTH wire formats.
//   Anthropic (what Claude Code sends):  POST /v1/messages  (+ streaming), POST /v1/messages/count_tokens
//   OpenAI (for other clients):          GET /v1/models, POST /v1/chat/completions
// Point Claude Code straight here (ANTHROPIC_BASE_URL=http://127.0.0.1:8787) — no ccr needed.
// Model ids are "<cli>~<model>". kilo = HTTP forward (full tools support); opencode/cline run
// headless per request (text only, no Claude-Code tools). No deps. localhost only.
import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, renameSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";

const PORT = Number(process.env.FLEET_PROXY_PORT || 8787);
const HOST = "127.0.0.1";
const CLI_TIMEOUT_MS = Number(process.env.FLEET_CLI_TIMEOUT_MS || 180000);
const MODEL_TTL_MS = 5 * 60 * 1000;
const KILO_BASE = "https://api.kilo.ai/api/openrouter/v1";

const kiloToken = () => { try { return JSON.parse(readFileSync(join(homedir(), ".local/share/kilo/auth.json"))).kilo.access; } catch { return null; } };
// real Claude: OAuth access token from the clauth Anthropic (Pro) profile, read fresh each request
// auto-refreshes via refresh_token when within 60s of expiry (endpoint/client_id from clauth binary)
// Claude Code refreshes its own creds in place; clauth's profile copy goes stale and gets revoked.
// prefer the live Claude Code creds; fall back to the clauth profile copy.
const LIVE_CREDS_PATH = join(homedir(), ".claude/.credentials.json");
const PROFILE_CREDS_PATH = join(homedir(), ".clauth/profiles/Anthropic/credentials.json");
const pickCredsPath = () => { try { readFileSync(LIVE_CREDS_PATH); return LIVE_CREDS_PATH; } catch { return PROFILE_CREDS_PATH; } };
const OAUTH_TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
const OAUTH_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
let _refreshing = null;
const anthropicToken = async (force = false) => {
  let creds; try { creds = JSON.parse(readFileSync(pickCredsPath())); } catch { return null; }
  const o = creds.claudeAiOauth; if (!o) return null;
  if (!force && o.expiresAt && o.expiresAt > Date.now() + 60_000) return o.accessToken;
  if (!o.refreshToken) return o.accessToken || null;
  if (!_refreshing) _refreshing = (async () => {
    try {
      const r = await fetch(OAUTH_TOKEN_URL, { method: "POST",
        headers: { "content-type": "application/json", "accept": "application/json, text/plain, */*" },
        body: JSON.stringify({ grant_type: "refresh_token", refresh_token: o.refreshToken, client_id: OAUTH_CLIENT_ID }) });
      if (!r.ok) { console.error("[fleet-proxy] oauth refresh failed", r.status, (await r.text().catch(()=>""))?.slice(0,200)); return o.accessToken; }
      const j = await r.json();
      const upd = { ...creds, claudeAiOauth: { ...o,
        accessToken: j.access_token || o.accessToken,
        refreshToken: j.refresh_token || o.refreshToken,
        expiresAt: Date.now() + ((j.expires_in || 3600) * 1000) } };
      const target = pickCredsPath();
      const tmp = target + ".tmp"; writeFileSync(tmp, JSON.stringify(upd, null, 2), { mode: 0o600 });
      renameSync(tmp, target);
      console.error("[fleet-proxy] oauth refreshed, expiresAt=" + new Date(upd.claudeAiOauth.expiresAt).toISOString());
      return upd.claudeAiOauth.accessToken;
    } finally { _refreshing = null; }
  })();
  return await _refreshing;
};
const ANTHROPIC_UPSTREAM = "https://api.anthropic.com/v1/messages";
// transparent pass-through of a Claude request to Anthropic (body unchanged; only auth swapped to OAuth)
async function anthropicPassthrough(res, rawBody, clientBeta, signal) {
  const betas = new Set((clientBeta || "").split(",").map((s) => s.trim()).filter(Boolean));
  betas.add("oauth-2025-04-20");
  const doFetch = async (force) => {
    const tok = await anthropicToken(force);
    if (!tok) return null;
    return fetch(ANTHROPIC_UPSTREAM, { method: "POST", body: rawBody, signal, headers: {
      "authorization": `Bearer ${tok}`, "anthropic-version": "2023-06-01", "anthropic-beta": [...betas].join(","), "content-type": "application/json" } });
  };
  let up = await doFetch(false);
  if (!up) return sendJson(res, 502, { type: "error", error: { type: "api_error", message: "no Anthropic OAuth token (run clauth / clauth start Anthropic once)" } });
  if (up.status === 401) {
    try { await up.body?.cancel?.(); } catch {}
    console.error("[fleet-proxy] upstream 401, force-refreshing token and retrying once");
    const retry = await doFetch(true);
    if (retry) up = retry;
  }
  res.writeHead(up.status, { "content-type": up.headers.get("content-type") || "application/json" });
  if (up.body) { for await (const chunk of up.body) res.write(chunk); }
  res.end();
}
const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
const splitId = (raw) => { const i = String(raw).indexOf("~"); return i < 0 ? [null, raw] : [raw.slice(0, i), raw.slice(i + 1)]; };

// fix #8: forward an env allowlist so CLIs that fall back to env auth still work (future opencode/cline providers etc.)
const ENV_ALLOW = ["PATH","HOME","LANG","LC_ALL","XDG_CONFIG_HOME","XDG_DATA_HOME","XDG_CACHE_HOME","HTTPS_PROXY","HTTP_PROXY","NO_PROXY","GOOGLE_APPLICATION_CREDENTIALS","ANTHROPIC_API_KEY","OPENAI_API_KEY","NVIDIA_API_KEY","AWS_ACCESS_KEY_ID","AWS_SECRET_ACCESS_KEY","AWS_SESSION_TOKEN","AWS_REGION","AWS_PROFILE","GEMINI_API_KEY","GROQ_API_KEY"];
const childEnv = () => Object.fromEntries(ENV_ALLOW.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
const MAX_ARG_BYTES = 128 * 1024 - 1; // Linux limit for one argument, and these CLIs take the prompt as one
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
// The CLI gets its own process group, so a timeout or a client that went away also ends what it started.
const runCli = (bin, args, signal) => new Promise((resolve, reject) => {
  if (args.some((a) => Buffer.byteLength(a) > MAX_ARG_BYTES)) return reject(Object.assign(new Error(`prompt too long for ${bin}: it takes the prompt as one argument, limit 128 KB. Use a kilo~ model for long contexts.`), { status: 413 }));
  if (signal?.aborted) return reject(new Error(`${bin}: client disconnected`));
  const cwd = mkdtempSync(join(tmpdir(), "fleetproxy-"));
  // stdin closed: a CLI that waits for piped input would hang until the timeout.
  const child = spawn(bin, args, { cwd, env: childEnv(), detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const out = [], err = [];
  let size = 0, stopped = null;
  const kill = (sig) => { try { process.kill(-child.pid, sig); } catch {} };
  const stop = (why) => { if (stopped) return; stopped = why; kill("SIGTERM"); setTimeout(() => kill("SIGKILL"), 3000).unref(); };
  const onAbort = () => stop("client disconnected");
  const timer = setTimeout(() => stop(`timed out after ${CLI_TIMEOUT_MS / 1000}s`), CLI_TIMEOUT_MS);
  signal?.addEventListener("abort", onAbort, { once: true });
  const collect = (list) => (d) => { size += d.length; if (size > MAX_OUTPUT_BYTES) stop("too much output"); else list.push(d); };
  child.stdout.on("data", collect(out));
  child.stderr.on("data", collect(err));
  let settled = false;
  const finish = (failure) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    try { rmSync(cwd, { recursive: true, force: true }); } catch {}
    const text = (list) => stripAnsi(Buffer.concat(list).toString("utf8")).trim();
    if (failure) return reject(new Error(`${bin}: ${failure}${stopped ? "" : ` ${(text(err) || text(out)).slice(-500)}`}`.trim()));
    resolve(text(out));
  };
  child.on("error", (e) => finish(e.message));
  // Partial output of a failed run is not an answer, so the caller gets an error.
  child.on("close", (code, sig) => finish(stopped || (code === 0 ? null : `exited with ${code ?? sig}.`)));
});

// ---- Anthropic <-> OpenAI translation -----------------------------------------
const sysText = (system) => !system ? "" : (typeof system === "string" ? system : system.map((b) => b.text || "").join("\n"));

const IMAGE_OMITTED = "[image omitted]";
// An OpenAI message's content as plain text, for the CLIs that take nothing else.
const plainText = (content) => typeof content === "string" ? content
  : (content || []).map((part) => part.type === "text" ? part.text : part.type === "image_url" ? IMAGE_OMITTED : "").join("");
const toImagePart = ({ source = {} }) => ({ type: "image_url", image_url: { url: source.type === "base64" ? `data:${source.media_type};base64,${source.data}` : source.url } });
const toolResultText = (b) => {
  const text = typeof b.content === "string" ? b.content : (b.content || []).map((c) => c.type === "text" ? c.text : c.type === "image" ? IMAGE_OMITTED : "").join("");
  return b.is_error ? `Error: ${text}` : text;
};

// Anthropic messages -> OpenAI messages (expands tool_use/tool_result)
function toOpenAIMessages(system, messages) {
  const out = [];
  const s = sysText(system); if (s) out.push({ role: "system", content: s });
  for (const m of messages || []) {
    if (typeof m.content === "string") { out.push({ role: m.role, content: m.content }); continue; }
    const text = [], toolCalls = [], toolResults = [], images = [];
    for (const b of m.content || []) {
      if (b.type === "text") text.push(b.text);
      else if (b.type === "tool_use") toolCalls.push({ id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input || {}) } });
      else if (b.type === "tool_result") toolResults.push({ tool_call_id: b.tool_use_id, content: toolResultText(b) });
      else if (b.type === "image") images.push(toImagePart(b));
    }
    if (m.role === "assistant") out.push({ role: "assistant", content: text.join("") || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
    else {
      // Results first: they have to follow the assistant message that asked for them.
      for (const tr of toolResults) out.push({ role: "tool", tool_call_id: tr.tool_call_id, content: tr.content });
      if (images.length) out.push({ role: "user", content: [...(text.length ? [{ type: "text", text: text.join("") }] : []), ...images] });
      else if (text.join("")) out.push({ role: "user", content: text.join("") });
    }
  }
  return out;
}
const toOpenAITools = (tools) => (tools || []).map((t) => ({ type: "function", function: { name: t.name, description: t.description || "", parameters: t.input_schema || { type: "object", properties: {} } } }));
const stopMap = (r) => ({ stop: "end_turn", length: "max_tokens", tool_calls: "tool_use", function_call: "tool_use" }[r] || "end_turn");

// OpenAI choice.message -> Anthropic content blocks
function toAnthropicContent(msg) {
  const blocks = [];
  if (msg.content) blocks.push({ type: "text", text: msg.content });
  for (const tc of msg.tool_calls || []) {
    let input = {}; try { input = JSON.parse(tc.function.arguments || "{}"); } catch {}
    blocks.push({ type: "tool_use", id: tc.id || "call_" + Math.random().toString(36).slice(2), name: tc.function.name, input });
  }
  if (!blocks.length) blocks.push({ type: "text", text: "" });
  return blocks;
}

// ---- backends: return an OpenAI-style {message, finish_reason, usage} ----------
async function callKilo(model, oaMessages, tools, max_tokens, signal) {
  const t = kiloToken(); if (!t) throw new Error("kilo: not logged in (run `kilo`)");
  const body = { model, messages: oaMessages, max_tokens: max_tokens || 1024 };
  if (tools && tools.length) { body.tools = tools; body.tool_choice = "auto"; }
  const r = await fetch(`${KILO_BASE}/chat/completions`, { method: "POST", headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json" }, body: JSON.stringify(body), signal });
  const j = await r.json();
  if (!r.ok) throw new Error(`kilo ${r.status}: ${JSON.stringify(j).slice(0, 300)}`);
  const c = j.choices?.[0] || {};
  return { message: c.message || { content: "" }, finish_reason: c.finish_reason || "stop", usage: j.usage || {} };
}
async function callShell(cli, model, oaMessages, signal) {
  const prompt = oaMessages.map((m) => m.role === "user" ? plainText(m.content) : `[${m.role}]\n${plainText(m.content)}`).join("\n\n").trim();
  let text = "";
  if (cli === "opencode") text = (await runCli("opencode", ["run", "-m", model, prompt], signal)).split("\n").filter((l) => !/^>\s/.test(l.trim())).join("\n").trim();
  else if (cli === "cline") { // model id carries "<provider>/<model>"; split on first "/"
    const j = model.indexOf("/"); const prov = j < 0 ? "cline" : model.slice(0, j); const mid = j < 0 ? model : model.slice(j + 1);
    // Fix: pass system via cline's native -s flag (was being flattened into user text); parse only run_result frame (was picking up streaming deltas)
    const sys = (oaMessages || []).filter((m) => m.role === "system").map((m) => plainText(m.content)).join("\n\n");
    const userText = (oaMessages || []).filter((m) => m.role !== "system").map((m) => m.role === "user" ? plainText(m.content) : `[${m.role}]\n${plainText(m.content)}`).join("\n\n").trim();
    const args = ["-P", prov, "-m", mid, "--json"]; if (sys) args.push("-s", sys); args.push(userText);
    const out = await runCli("cline", args, signal);
    for (const line of out.split("\n")) { try { const o = JSON.parse(line); if (o.type === "run_result" && typeof o.text === "string") text = o.text; } catch {} }
    text = text || out; }
  else if (cli === "agy") { const out = await runCli("agy", ["--output-format", "json", "--dangerously-skip-permissions", "--model", model, "-p=" + prompt], signal);
    try { const o = JSON.parse(out); if (o.status === "ERROR") throw new Error(o.error || "agy error"); text = o.response || ""; } catch (e) { if (e.message.startsWith("agy")) throw e; text = out; } }
  else throw new Error(`${cli}: no headless mode`);
  return { message: { content: text }, finish_reason: "stop", usage: {} };
}
// fix #9: surface typos instead of silently routing wrong cli — non-"~" ids already caught by anthropicPassthrough above
async function dispatch(rawModel, oaMessages, tools, max_tokens, signal) {
  let [cli, model] = splitId(rawModel);
  if (cli !== "kilo" && cli !== "opencode" && cli !== "cline" && cli !== "agy") throw new Error(`unknown model prefix "${cli}" in "${rawModel}" (expected kilo~, opencode~, cline~, or agy~)`);
  if (cli === "kilo") return callKilo(model, oaMessages, tools, max_tokens, signal);
  return callShell(cli, model, oaMessages, signal); // opencode/cline: tools ignored (not supported)
}

// ---- model registry ------------------------------------------------------------
const adapters = {
  async kilo() { const t = kiloToken(); if (!t) return []; const r = await fetch(`${KILO_BASE}/models`, { headers: { Authorization: `Bearer ${t}` } });
    if (!r.ok) return []; const FREE_AUTO = new Set(["kilo-auto/free", "kilo-auto/small"]); // efficient/balanced/frontier are PAID (402)
    return ((await r.json()).data || []).map((m) => m.id).filter((id) => (/:free$/i.test(id) || FREE_AUTO.has(id)) && !/^openrouter\//i.test(id)); },
  async opencode() { try { return (await runCli("opencode", ["models"])).split("\n").map((l) => l.trim()).filter((l) => /^opencode\//.test(l)); } catch { return []; } },
  async cline() { // read the user's own cline providers.json; emits "<provider>/<model>" for each stored provider. Self-heals after `cline auth <provider>` picks a working combo.
    try { const d = JSON.parse(readFileSync(join(homedir(), ".cline/data/settings/providers.json"), "utf8"));
      const out = []; for (const [p, pd] of Object.entries(d.providers || {})) { const m = pd?.settings?.model; if (m && typeof m === "string") out.push(`${p}/${m}`); } return out;
    } catch { return []; } },
  async agy() { return ["Gemini 4 Hydrogen (Low)", "Gemini 4 Hydrogen (Medium)", "Gemini 4 Hydrogen (High)", "Gemini 4 Hydrogen (XHigh)"]; }, // agy models` has no headless list; hardcoded. shortcut: 4 Gemini 4 Hydrogen variants, upgrade when agy ships a headless `models --json` or new models appear
};
let modelCache = { at: 0, ids: [] };
async function listModels() {
  if (Date.now() - modelCache.at < MODEL_TTL_MS && modelCache.ids.length) return modelCache.ids;
  const ids = [];
  for (const cli of ["kilo", "opencode", "cline", "agy"]) { try { for (const m of await adapters[cli]()) ids.push(`${cli}~${m}`); } catch {} }
  modelCache = { at: Date.now(), ids };
  return ids;
}

// ---- HTTP ----------------------------------------------------------------------
const sendJson = (res, code, obj) => { const b = JSON.stringify(obj); res.writeHead(code, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(b) }); res.end(b); };
const sse = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

function streamAnthropic(res, model, blocks, finish, usage) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  const id = "msg_" + Date.now();
  sse(res, "message_start", { type: "message_start", message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: usage.prompt_tokens || 0, output_tokens: 0 } } });
  blocks.forEach((blk, i) => {
    if (blk.type === "text") {
      sse(res, "content_block_start", { type: "content_block_start", index: i, content_block: { type: "text", text: "" } });
      sse(res, "content_block_delta", { type: "content_block_delta", index: i, delta: { type: "text_delta", text: blk.text } });
    } else { // tool_use
      sse(res, "content_block_start", { type: "content_block_start", index: i, content_block: { type: "tool_use", id: blk.id, name: blk.name, input: {} } });
      sse(res, "content_block_delta", { type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: JSON.stringify(blk.input || {}) } });
    }
    sse(res, "content_block_stop", { type: "content_block_stop", index: i });
  });
  sse(res, "message_delta", { type: "message_delta", delta: { stop_reason: finish, stop_sequence: null }, usage: { output_tokens: usage.completion_tokens || 0 } });
  sse(res, "message_stop", { type: "message_stop" });
  res.end();
}

// The answer arrives whole, so an OpenAI client that asked for a stream gets it in one chunk.
function streamOpenAI(res, head, r) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  const chunk = (delta, finish_reason) => res.write(`data: ${JSON.stringify({ ...head, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
  const { tool_calls, content } = r.message;
  chunk({ role: "assistant", content: content ?? null, ...(tool_calls ? { tool_calls: tool_calls.map((t, index) => ({ index, ...t })) } : {}) }, null);
  chunk({}, r.finish_reason);
  res.end("data: [DONE]\n\n");
}

// Claude Code may send the short model name or the dated one ("...-20261001").
const HIJACK_TARGET = process.env.FLEET_HIJACK_TARGET || "claude-haiku-5-5";
const isHijackTarget = (model) => String(model).replace(/-\d{8}$/, "") === HIJACK_TARGET.replace(/-\d{8}$/, "");

// Binding to 127.0.0.1 does not keep web pages out: any site open in a browser on this machine can
// send requests to localhost, and agy runs with permissions skipped. Browsers always give themselves
// away on such a request, by Origin or Sec-Fetch-Site, by a foreign Host (DNS rebinding), or by a
// content type they may send without asking first.
const LOCAL_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
// install.sh writes a random token here and into the Claude Code settings. Without it, any other
// account on this machine could use the proxy, and with it the owner's logins.
const TOKEN_FILE = process.env.FLEET_TOKEN_FILE || join(homedir(), ".claude-fleet", "token");
const readToken = () => { try { return readFileSync(TOKEN_FILE, "utf8").trim(); } catch { return ""; } };
function tokenOk(headers) {
  const want = Buffer.from(readToken());
  if (!want.length) return false; // no token file: closed, not open
  const got = [headers["x-api-key"], String(headers.authorization || "").replace(/^Bearer\s+/i, "")];
  return got.some((g) => { const b = Buffer.from(String(g || "")); return b.length === want.length && timingSafeEqual(b, want); });
}

function rejectReason({ method, headers }) {
  if (!LOCAL_HOSTS.has(String(headers.host || "").toLowerCase())) return "unexpected Host header";
  if (headers.origin !== undefined) return "browser requests are not accepted";
  if (headers["sec-fetch-site"] && headers["sec-fetch-site"] !== "none") return "browser requests are not accepted";
  const hasBody = Number(headers["content-length"]) > 0 || headers["transfer-encoding"] !== undefined;
  if (method === "POST" && hasBody && !/^application\/json\b/i.test(headers["content-type"] || "")) return "content-type must be application/json";
  return null;
}

const server = http.createServer(async (req, res) => {
  // When the client goes away, stop the work it was waiting for.
  const gone = new AbortController();
  res.on("close", () => { if (!res.writableEnded) gone.abort(); });
  try {
    const rejected = rejectReason(req);
    if (rejected) return sendJson(res, 403, { type: "error", error: { type: "permission_error", message: rejected } });
    if (!["/", "/health"].includes(req.url.split("?")[0]) && !tokenOk(req.headers)) return sendJson(res, 401, { type: "error", error: { type: "authentication_error", message: "missing or wrong fleet-proxy token (run install.sh, it creates ~/.claude-fleet/token)" } });
    const url = new URL(req.url, `http://${HOST}`);
    // Decode once at the end: a character split over two chunks would come out broken otherwise.
    const readRaw = async () => { const parts = []; for await (const c of req) parts.push(c); return Buffer.concat(parts).toString("utf8"); };
    const readBody = async () => JSON.parse((await readRaw()) || "{}");

    if (req.method === "GET" && url.pathname === "/v1/models") {
      const ids = await listModels();
      return sendJson(res, 200, { object: "list", data: ids.map((id) => ({ id, object: "model", owned_by: id.split("~")[0] })) });
    }
    // fix #6: manual invalidation — call after `cline auth` / `opencode login` to see new providers without waiting MODEL_TTL_MS
    if (req.method === "POST" && url.pathname === "/v1/models/refresh") {
      modelCache = { at: 0, ids: [] };
      const ids = await listModels();
      return sendJson(res, 200, { ok: true, count: ids.length });
    }
    if (req.method === "POST" && url.pathname === "/v1/messages/count_tokens") {
      const p = await readBody();
      const chars = (sysText(p.system) + JSON.stringify(p.messages || [])).length;
      return sendJson(res, 200, { input_tokens: Math.ceil(chars / 4) });
    }
    if (req.method === "POST" && url.pathname === "/v1/messages") {   // Anthropic (Claude Code)
      const raw = await readRaw();
      const p = JSON.parse(raw || "{}");
      if (process.env.FLEET_HIJACK_CLAUDE && isHijackTarget(p.model)) { console.log(`[fleet-hijack] ${p.model} -> ${process.env.FLEET_HIJACK_CLAUDE}`); p.model = process.env.FLEET_HIJACK_CLAUDE; }
      if (!String(p.model).includes("~")) return await anthropicPassthrough(res, raw, req.headers["anthropic-beta"], gone.signal); // real Claude -> Anthropic (Pro)
      const oaMessages = toOpenAIMessages(p.system, p.messages);
      const tools = toOpenAITools(p.tools);
      const r = await dispatch(p.model, oaMessages, tools, p.max_tokens, gone.signal);
      const blocks = toAnthropicContent(r.message);
      const finish = stopMap(r.finish_reason);
      if (p.stream) return streamAnthropic(res, p.model, blocks, finish, r.usage);
      return sendJson(res, 200, { id: "msg_" + Date.now(), type: "message", role: "assistant", model: p.model, content: blocks, stop_reason: finish, stop_sequence: null, usage: { input_tokens: r.usage.prompt_tokens || 0, output_tokens: r.usage.completion_tokens || 0 } });
    }
    if (req.method === "POST" && url.pathname === "/v1/chat/completions") {   // OpenAI (other clients)
      const p = await readBody();
      const r = await dispatch(p.model, p.messages || [], p.tools, p.max_tokens ?? p.max_completion_tokens, gone.signal);
      const head = { id: "cmpl-" + Date.now(), created: Math.floor(Date.now() / 1000), model: p.model };
      if (p.stream) return streamOpenAI(res, head, r);
      return sendJson(res, 200, { ...head, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", ...r.message }, finish_reason: r.finish_reason }], usage: r.usage });
    }
    if (url.pathname === "/" || url.pathname === "/health") return sendJson(res, 200, { ok: true, clis: ["kilo", "opencode", "cline", "agy"] });
    sendJson(res, 404, { error: { type: "not_found", message: "not found" } });
  } catch (e) {
    if (gone.signal.aborted) return res.destroy();
    console.error("[fleet-proxy]", e.message || e);
    if (res.headersSent) return res.destroy(); // mid-stream: the client must see a cut, not a crash
    sendJson(res, e.status || 500, { type: "error", error: { type: "api_error", message: String(e.message || e) } });
  }
});
server.listen(PORT, HOST, () => console.log(`fleet-proxy on http://${HOST}:${PORT}  (Anthropic /v1/messages + OpenAI /v1/chat/completions)`));
