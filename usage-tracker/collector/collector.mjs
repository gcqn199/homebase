#!/usr/bin/env node
/* AI usage tracker — collector.
   Reads the local session logs of Claude Code, Codex CLI and Gemini CLI, adds the
   tokens up into hourly buckets and pushes them (plus any rate-limit readings) to
   Supabase, where the dashboard and the daily email read them.

   Zero dependencies: Node 18+ only.

   Usage:
     node collector.mjs setup     guided one-time setup for this PC (config, autostart, Claude status line)
     node collector.mjs init      write a starter config without the guided steps
     node collector.mjs           run forever (scan + push every interval)
     node collector.mjs once      scan + push one time, then exit
     node collector.mjs status    print a summary in the terminal (no push)
*/
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";
import readline from "node:readline";

const RETAIN_DAYS = 40;
const DAY_MS = 86400000;
const HOUR_MS = 3600000;

export const homeDir = () => process.env.AIUT_HOME || path.join(os.homedir(), ".ai-usage-tracker");
const expand = (p) => (p && p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p);

/* ---------- config + state ---------- */

function defaultAccounts() {
  const found = [];
  const add = (provider, dir) => {
    if (fs.existsSync(dir)) found.push({ provider, account: "main", dir });
  };
  add("claude", process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"));
  add("codex", process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
  add("gemini", path.join(os.homedir(), ".gemini"));
  if (antigravityStores(path.join(os.homedir(), ".gemini")).length)
    found.push({ provider: "antigravity", account: "main", dir: path.join(os.homedir(), ".gemini") });
  return found;
}

/* Where the Claude desktop app keeps its plan usage history on each OS. */
export function claudeDesktopUsageFile() {
  if (process.env.AIUT_CLAUDE_DESKTOP_USAGE) return process.env.AIUT_CLAUDE_DESKTOP_USAGE;
  const base =
    process.platform === "win32"
      ? process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming")
      : process.platform === "darwin"
        ? path.join(os.homedir(), "Library", "Application Support")
        : process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "Claude", "plan-usage-history.json");
}

export function loadConfig(file) {
  let cfg = {};
  if (fs.existsSync(file)) cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  cfg.machine ||= os.hostname();
  cfg.interval_seconds ||= 60;
  let accounts = cfg.accounts?.length ? cfg.accounts : defaultAccounts();
  // Pick up tools installed after setup, unless "auto_discover": false.
  if (cfg.accounts?.length && cfg.auto_discover !== false)
    for (const d of defaultAccounts()) if (!accounts.some((a) => a.provider === d.provider)) accounts = [...accounts, d];
  cfg.accounts = accounts.map((a) => ({
    ...a,
    dir: expand(a.dir),
  }));
  return cfg;
}

export function loadState(file) {
  let s = {};
  try {
    s = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {}
  s.files ||= {}; // per log file: read offset and parser carry-over
  s.buckets ||= {}; // "provider|account|model|hourISO" -> counts
  s.dirty ||= []; // bucket keys not yet pushed
  s.seen ||= {}; // Claude message ids already counted: id -> [day, outputTokens]
  s.limits ||= {}; // "provider|account" -> latest rate-limit reading
  s.pushedLimits ||= {};
  s.fired ||= {}; // reset hooks already run: "provider|account|window" -> resets_at
  return s;
}

/* On Windows, antivirus, search indexing and sync tools briefly lock files, so a write or
   rename can fail with EPERM/EBUSY/EACCES. Retry those a few times before giving up. */
export async function retryOnLock(fn, tries = 8, delayMs = 100) {
  for (let i = 0; ; i++) {
    try {
      return fn();
    } catch (e) {
      if (i >= tries - 1 || !["EPERM", "EBUSY", "EACCES"].includes(e?.code)) throw e;
      await new Promise((r) => setTimeout(r, delayMs * (i + 1)));
    }
  }
}

export async function saveState(file, s) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  const data = JSON.stringify(s);
  await retryOnLock(() => {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, file);
  });
}

/* Logs to the console and to collector.log (kept under about 1 MB; the previous file is kept as collector.log.1). */
export function makeLogger(file, maxBytes = 1 << 20) {
  return (m) => {
    const line = `${new Date().toISOString().slice(0, 19)}Z ${m}`;
    console.log(line);
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      try {
        if (fs.statSync(file).size > maxBytes) fs.renameSync(file, file + ".1");
      } catch {}
      fs.appendFileSync(file, line + "\n");
    } catch {} // logging must never stop the collector
  };
}

/* ---------- helpers ---------- */

const hourOf = (ts) => new Date(Math.floor(new Date(ts).getTime() / HOUR_MS) * HOUR_MS).toISOString();
const num = (v) => (Number.isFinite(+v) ? +v : 0);

function addToBucket(state, provider, account, model, ts, d) {
  const key = [provider, account, model || "unknown", hourOf(ts)].join("|");
  const b = (state.buckets[key] ||= { input: 0, output: 0, cache_read: 0, cache_write: 0, messages: 0 });
  for (const k of Object.keys(b)) b[k] = Math.max(0, b[k] + num(d[k]));
  if (!state.dirty.includes(key)) state.dirty.push(key);
}

function walk(dir, test, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, test, out);
    else if (test(p)) out.push(p);
  }
  return out;
}

/* Feed every complete new line of an append-only log to onLine, remembering how far we got. */
function readNewLines(state, file, cutoff, onLine) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return;
  }
  const f = (state.files[file] ||= { offset: 0 });
  if (f.offset === 0 && st.mtimeMs < cutoff) {
    f.offset = st.size; // too old to matter: skip without reading
    return;
  }
  if (st.size < f.offset) {
    f.offset = 0; // file was replaced
    delete f.lastStep;
  }
  if (st.size === f.offset) return;
  const fd = fs.openSync(file, "r");
  try {
    const chunk = Buffer.alloc(4 << 20);
    let rest = Buffer.alloc(0);
    let pos = f.offset;
    while (pos < st.size) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, pos);
      if (n <= 0) break;
      pos += n;
      let buf = Buffer.concat([rest, chunk.subarray(0, n)]);
      let nl;
      while ((nl = buf.indexOf(10)) !== -1) {
        const line = buf.subarray(0, nl).toString("utf8").trim();
        buf = buf.subarray(nl + 1);
        f.offset += nl + 1;
        if (!line) continue;
        try {
          onLine(JSON.parse(line), f);
        } catch {}
      }
      rest = Buffer.from(buf); // partial last line: picked up on the next scan
    }
  } finally {
    fs.closeSync(fd);
  }
}

/* ---------- Claude Code ---------- */

function scanClaude(state, acct, cutoff) {
  const files = walk(path.join(acct.dir, "projects"), (p) => p.endsWith(".jsonl"));
  for (const file of files) {
    readNewLines(state, file, cutoff, (o) => {
      const m = o.message;
      const u = m?.usage;
      if (o.type !== "assistant" || !u || m.model === "<synthetic>") return;
      const t = new Date(o.timestamp).getTime();
      if (!(t >= cutoff)) return;
      const d = {
        input: num(u.input_tokens),
        output: num(u.output_tokens),
        cache_read: num(u.cache_read_input_tokens),
        cache_write: num(u.cache_creation_input_tokens),
        messages: 1,
      };
      // One reply is written as several lines (and copied again on resume) with the same id.
      // Count it once; if a later line reports more output tokens, add only the difference.
      const id = m.id ? `${acct.account}:${m.id}:${o.requestId || ""}` : null;
      if (id && state.seen[id]) {
        const extra = d.output - state.seen[id][1];
        if (extra > 0) {
          addToBucket(state, "claude", acct.account, m.model, t, { output: extra });
          state.seen[id][1] = d.output;
        }
        return;
      }
      if (id) state.seen[id] = [Math.floor(t / DAY_MS), d.output];
      addToBucket(state, "claude", acct.account, m.model, t, d);
    });
  }
  // Real limit percentages, written by statusline.mjs whenever Claude Code is in use.
  try {
    const r = JSON.parse(fs.readFileSync(path.join(acct.dir, "usage-tracker-limits.json"), "utf8"));
    const windows = [];
    const add = (key, label, minutes, w) => {
      if (w && Number.isFinite(+w.used_percentage) && w.resets_at)
        windows.push({
          key,
          label,
          window_minutes: minutes,
          used_pct: +w.used_percentage,
          resets_at: new Date(w.resets_at * 1000).toISOString(),
        });
    };
    add("five_hour", "5-hour", 300, r.rate_limits?.five_hour);
    add("seven_day", "Weekly", 10080, r.rate_limits?.seven_day);
    if (windows.length) setLimits(state, "claude", acct.account, r.observed_at, windows, "reported");
  } catch {}
}

/* Claude desktop app: plan-usage-history.json has the real 5-hour and weekly percentages
   (no reset times). Reset times from an earlier status-line reading are kept while still ahead. */
function scanClaudeDesktop(state, acct) {
  let samples;
  try {
    samples = JSON.parse(fs.readFileSync(acct.desktop_usage_file || claudeDesktopUsageFile(), "utf8")).samples;
  } catch {
    return;
  }
  const last = (Array.isArray(samples) ? samples : []).filter((x) => x && Number.isFinite(+x.t) && x.u).sort((a, b) => a.t - b.t).at(-1);
  if (!last) return;
  const prev = state.limits[`claude|${acct.account}`];
  const keep = (key) => {
    const w = prev?.windows?.find((x) => x.key === key);
    return w?.resets_at && new Date(w.resets_at).getTime() > last.t ? w.resets_at : null;
  };
  const windows = [];
  const add = (key, label, minutes, v) => {
    if (Number.isFinite(+v)) windows.push({ key, label, window_minutes: minutes, used_pct: +v, resets_at: keep(key) });
  };
  add("five_hour", "5-hour", 300, last.u.fh);
  add("seven_day", "Weekly", 10080, last.u.sd);
  if (windows.length) setLimits(state, "claude", acct.account, new Date(+last.t).toISOString(), windows, "reported");
}

/* ---------- Antigravity ---------- */

/* Antigravity keeps one store per product under ~/.gemini: antigravity (the original app and IDE),
   antigravity-ide, antigravity-cli (agy) and antigravity-insiders. Each conversation logs its steps in
   <store>/brain/<id>/.system_generated/logs/transcript.jsonl, and newer builds also write
   transcript_full.jsonl (untruncated) next to it with the same steps. Each model turn logs its tokens;
   input_tokens already excludes the cached part. Backup stores hold copies and are not read. */
export function antigravityStores(dir) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {}
  return entries
    .filter((e) => e.isDirectory() && /^antigravity(-|$)/i.test(e.name) && !/backup/i.test(e.name))
    .map((e) => e.name)
    .sort();
}

const AG_TRANSCRIPTS = new Set(["transcript.jsonl", "transcript_full.jsonl"]);
const QUOTA_QUIET_MS = 60 * 60 * 1000; // a quota episode closes after an hour with no new quota error

/* A quota error (HTTP 429 / RESOURCE_EXHAUSTED) anywhere in a transcript line. Other errors don't count. */
export function isQuotaError(o) {
  const text = JSON.stringify(o);
  return /RESOURCE_EXHAUSTED/i.test(text) || /"(code|status|status_code|statusCode|http_status)"\s*:\s*"?429\b/.test(text);
}

const lineTime = (c) => (typeof c === "number" ? (c > 1e12 ? c : c * 1000) : c ? new Date(c).getTime() : NaN);

/* Until it knew the newer layouts, the collector read only antigravity/brain/.../transcript.jsonl.
   Files it reads for the first time (another store, transcript_full.jsonl) can hold conversations it
   already counted, for example after an update moved or copied them, so they only count turns after
   the last hour it had counted. Fixed the first time this runs: 0 on a PC with no earlier Antigravity usage. */
function agCutover(state, account) {
  state.agCutover ||= {};
  if (!Number.isFinite(state.agCutover[account])) {
    let last = 0;
    for (const k of Object.keys(state.buckets)) {
      const [p, a, , hour] = k.split("|");
      if (p === "antigravity" && a === account) last = Math.max(last, new Date(hour).getTime() + HOUR_MS);
    }
    state.agCutover[account] = last;
  }
  return state.agCutover[account];
}

function scanAntigravity(state, acct, cutoff) {
  state.quota ||= {};
  const key = `antigravity|${acct.account}`;
  const ep = (state.quota[key] ||= { open: false });
  const wasOpen = ep.open;
  const since = Math.max(cutoff, agCutover(state, acct.account));
  // Group the transcripts by conversation: the compact and the full transcript (and a copy in another
  // store) hold the same steps, and each step counts once.
  const convs = new Map();
  for (const store of acct.stores?.length ? acct.stores : antigravityStores(acct.dir)) {
    const brain = path.join(acct.dir, store, "brain");
    for (const file of walk(brain, (p) => AG_TRANSCRIPTS.has(path.basename(p)))) {
      let mtime;
      try {
        mtime = fs.statSync(file).mtimeMs;
      } catch {
        continue;
      }
      const id = path.relative(brain, file).split(path.sep)[0];
      const legacy = store === "antigravity" && path.basename(file) === "transcript.jsonl";
      (convs.get(id) || convs.set(id, []).get(id)).push({ file, legacy, mtime });
    }
  }
  state.agConv ||= {};
  const today = Math.floor(Date.now() / DAY_MS);
  for (const [id, files] of convs) {
    files.sort((a, b) => b.mtime - a.mtime); // the copy written last goes first
    // Highest step counted from any copy of this conversation. Kept by conversation, so it survives the
    // files moving; it starts from the highest step any of its files has passed.
    const counted = () => {
      const seed = Math.max(...files.map(({ file }) => state.files[file]?.lastStep ?? -Infinity));
      return (state.agConv[`${acct.account}|${id}`] ||= { step: Number.isFinite(seed) ? seed : null, day: today });
    };
    files.forEach(({ file, legacy }, i) => {
      const from = legacy ? cutoff : since;
      readNewLines(state, file, from, (o, f) => {
        if (o.model) f.model = o.model; // some turns omit the model; reuse the last one named in this file
        const created = lineTime(o.created_at);
        if (!legacy && !Number.isFinite(created)) return; // without a time it can't be placed after the cutover
        const t = Number.isFinite(created) ? created : Date.now();
        if (isQuotaError(o)) {
          // An error older than a turn that worked is over (or is a copy of one already handled).
          if (!(t >= from) || ep.last_ok_at >= t) return;
          if (!ep.open) Object.assign(ep, { open: true, opened_at: t });
          if (!(ep.last_error_at >= t)) ep.last_error_at = t;
          ep.model = o.model || f.model || ep.model;
          return;
        }
        if (o.source !== "MODEL" || o.input_tokens == null) return;
        const step = Number.isFinite(+o.step_index) ? +o.step_index : null;
        if (step != null) {
          const c = counted();
          if (!(f.lastStep >= step)) f.lastStep = step;
          if (c.step != null && step <= c.step) return; // already counted, from this file or another copy
          c.step = step;
          c.day = Math.max(c.day, Math.floor(t / DAY_MS));
        } else if (i > 0) return; // a turn without a step number counts from the newest copy only
        if (!(t >= from)) return;
        const d = { input: num(o.input_tokens), cache_read: num(o.cache_read_tokens), output: num(o.output_tokens), messages: 1 };
        if (d.input + d.output > 0) {
          // A successful turn after the last quota error ends the episode.
          if (ep.open && t > ep.last_error_at) ep.open = false;
          if (!(ep.last_ok_at >= t)) ep.last_ok_at = t;
        }
        addToBucket(state, "antigravity", acct.account, o.model || f.model, t, d);
      });
    });
  }
  if (ep.open && Date.now() - ep.last_error_at > QUOTA_QUIET_MS) ep.open = false;
  // Report the episode as a "Quota" window: 100% while open, 0% once closed, so on_limit fires once per episode.
  if (ep.open !== wasOpen || (ep.open && !state.limits[key]))
    setLimits(state, "antigravity", acct.account, new Date().toISOString(),
      [{ key: "quota", label: "Quota", window_minutes: null, used_pct: ep.open ? 100 : 0, resets_at: null, model: ep.model || null,
         since: ep.opened_at ? new Date(ep.opened_at).toISOString() : null }], "error");
}

/* ---------- Codex CLI ---------- */

const CODEX_FIELDS = ["input_tokens", "cached_input_tokens", "output_tokens", "total_tokens"];

function scanCodex(state, acct, cutoff) {
  const files = walk(path.join(acct.dir, "sessions"), (p) => p.endsWith(".jsonl"));
  for (const file of files) {
    readNewLines(state, file, cutoff, (o, f) => {
      const p = o.payload || o.msg || {};
      if (p.model) f.model = p.model; // turn_context / session_meta lines name the model
      if (p.type !== "token_count") return;
      const t = new Date(o.timestamp || Date.now()).getTime();
      const total = p.info?.total_token_usage;
      if (total) {
        // Events repeat the running session total; count only what was added since the last one.
        const prev = f.total || {};
        let d = Object.fromEntries(CODEX_FIELDS.map((k) => [k, num(total[k]) - num(prev[k])]));
        if (CODEX_FIELDS.some((k) => d[k] < 0)) d = p.info.last_token_usage || {};
        f.total = Object.fromEntries(CODEX_FIELDS.map((k) => [k, num(total[k])]));
        if (num(d.total_tokens) > 0 && t >= cutoff) {
          const cached = num(d.cached_input_tokens);
          addToBucket(state, "codex", acct.account, f.model, t, {
            input: Math.max(0, num(d.input_tokens) - cached), // input_tokens includes the cached part
            cache_read: cached,
            output: num(d.output_tokens),
            messages: 1,
          });
        }
      }
      const rl = p.rate_limits;
      if (rl) {
        const windows = [];
        for (const w of [rl.primary, rl.secondary]) {
          if (!w || !Number.isFinite(+w.used_percent)) continue;
          const minutes = num(w.window_minutes);
          const resets = w.resets_at
            ? w.resets_at * 1000
            : w.resets_in_seconds != null
              ? t + w.resets_in_seconds * 1000
              : null;
          if (!resets) continue;
          const weekly = minutes >= 9000 && minutes <= 11000;
          const short = minutes > 0 && minutes <= 360;
          windows.push({
            key: weekly ? "seven_day" : short ? "five_hour" : `${minutes}m`,
            label: weekly ? "Weekly" : short ? "5-hour" : minutes ? `${Math.round(minutes / 60)}-hour` : "Limit",
            window_minutes: minutes,
            used_pct: +w.used_percent,
            resets_at: new Date(resets).toISOString(),
          });
        }
        if (windows.length) setLimits(state, "codex", acct.account, new Date(t).toISOString(), windows, "reported");
      }
    });
  }
}

/* ---------- Gemini CLI ---------- */

function geminiRecords(v, out) {
  if (Array.isArray(v)) v.forEach((x) => geminiRecords(x, out));
  else if (v && typeof v === "object") {
    if (v.type === "gemini" && v.tokens && typeof v.tokens === "object" && v.timestamp)
      out.set(v.id || `${v.timestamp}:${out.size}`, v); // a later copy of a message replaces the earlier one
    for (const k of Object.keys(v)) if (typeof v[k] === "object") geminiRecords(v[k], out);
  }
}

function scanGemini(state, acct, cutoff) {
  const files = walk(
    path.join(acct.dir, "tmp"),
    (p) => /[\\/]chats[\\/]/.test(p) && /\.jsonl?$/.test(p),
  );
  for (const file of files) {
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      continue;
    }
    if (st.mtimeMs < cutoff) continue;
    const f = (state.files[file] ||= {});
    if (f.mtime === st.mtimeMs && f.size === st.size) continue;
    // These files get rewritten and patched, so re-read the whole file and replace what it contributed before.
    const recs = new Map();
    const text = fs.readFileSync(file, "utf8");
    try {
      geminiRecords(JSON.parse(text), recs);
    } catch {
      for (const line of text.split("\n")) {
        try {
          geminiRecords(JSON.parse(line), recs);
        } catch {}
      }
    }
    const now = {};
    for (const r of recs.values()) {
      const t = new Date(r.timestamp).getTime();
      if (!(t >= cutoff)) continue;
      const k = `${r.model || "unknown"}|${hourOf(t)}`;
      const b = (now[k] ||= { input: 0, output: 0, cache_read: 0, cache_write: 0, messages: 0 });
      const cached = num(r.tokens.cached);
      b.input += Math.max(0, num(r.tokens.input) - cached); // the prompt count includes the cached part
      b.cache_read += cached;
      b.output += num(r.tokens.output) + num(r.tokens.thoughts);
      b.messages += 1;
    }
    const before = f.contrib || {};
    for (const k of new Set([...Object.keys(now), ...Object.keys(before)])) {
      const [model, hour] = k.split("|");
      const a = now[k] || {};
      const z = before[k] || {};
      const d = {};
      for (const fld of ["input", "output", "cache_read", "cache_write", "messages"]) d[fld] = num(a[fld]) - num(z[fld]);
      if (Object.values(d).some((x) => x !== 0)) addToBucket(state, "gemini", acct.account, model, hour, d);
    }
    Object.assign(f, { mtime: st.mtimeMs, size: st.size, contrib: now });
  }
  // Gemini reports no limit percentage. If a daily request quota is configured, estimate one.
  if (acct.requests_per_day > 0) {
    const pt = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Los_Angeles",
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).format(new Date());
    const [h, m, s] = pt.split(":").map(Number);
    const sinceMidnight = (((h % 24) * 60 + m) * 60 + s) * 1000;
    const start = Date.now() - sinceMidnight;
    let used = 0;
    for (const [k, b] of Object.entries(state.buckets)) {
      const [prov, account, , hour] = k.split("|");
      if (prov === "gemini" && account === acct.account && new Date(hour).getTime() >= start - 60000) used += b.messages;
    }
    setLimits(
      state,
      "gemini",
      acct.account,
      new Date().toISOString(),
      [
        {
          key: "daily",
          label: "Daily requests",
          window_minutes: 1440,
          used_pct: Math.min(100, (used / acct.requests_per_day) * 100),
          resets_at: new Date(start + DAY_MS).toISOString(),
        },
      ],
      "estimated",
    );
  }
}

/* ---------- limits + reset hook ---------- */

function setLimits(state, provider, account, observedAt, windows, source) {
  const key = `${provider}|${account}`;
  const cur = state.limits[key];
  const at = new Date(observedAt || Date.now()).toISOString();
  if (cur && cur.observed_at > at) return;
  state.limits[key] = { provider, account, observed_at: at, source, windows };
}

function runHook(command, env, log, name) {
  const child = spawn(command, { shell: true, detached: true, stdio: "ignore", env: { ...process.env, ...env } });
  child.on("error", (e) => log(`${name} failed: ${e.message}`));
  child.unref();
}

/* on_reset: a window has reset. on_limit: a window has passed limit_alert_pct (default 90);
   it fires again only after usage drops below the threshold or the window resets. */
function fireResetHooks(state, cfg, log) {
  const now = Date.now();
  const threshold = Number.isFinite(+cfg.limit_alert_pct) && +cfg.limit_alert_pct > 0 ? +cfg.limit_alert_pct : 90;
  state.alerted ||= {};
  for (const lim of Object.values(state.limits)) {
    for (const w of lim.windows) {
      const k = `${lim.provider}|${lim.account}|${w.key}`;
      const env = {
        AIUT_PROVIDER: lim.provider,
        AIUT_ACCOUNT: lim.account,
        AIUT_WINDOW: w.key,
        AIUT_USED: String(Math.round(w.used_pct)),
        AIUT_RESETS_AT: w.resets_at || "",
        AIUT_REASON: lim.source === "error" ? "quota_error" : "usage",
        AIUT_MODEL: w.model || "",
      };
      if (w.resets_at && new Date(w.resets_at).getTime() <= now) {
        delete state.alerted[k];
        if (state.fired[k] === w.resets_at) continue;
        state.fired[k] = w.resets_at;
        log(`reset: ${lim.provider}/${lim.account} ${w.label} window`);
        if (cfg.on_reset) runHook(cfg.on_reset, env, log, "on_reset");
        continue;
      }
      if (w.used_pct < threshold) {
        delete state.alerted[k];
        continue;
      }
      if (state.alerted[k]) continue;
      state.alerted[k] = true;
      log(`limit: ${lim.provider}/${lim.account} ${w.label} at ${Math.round(w.used_pct)}%`);
      if (cfg.on_limit) runHook(cfg.on_limit, env, log, "on_limit");
    }
  }
}

/* ---------- scan + push ---------- */

export function scan(state, cfg, log = () => {}) {
  const cutoff = Date.now() - RETAIN_DAYS * DAY_MS;
  for (const acct of cfg.accounts) {
    try {
      if (acct.provider === "claude") scanClaude(state, acct, cutoff);
      else if (acct.provider === "codex") scanCodex(state, acct, cutoff);
      else if (acct.provider === "gemini") scanGemini(state, acct, cutoff);
      else if (acct.provider === "antigravity") scanAntigravity(state, acct, cutoff);
      else log(`unknown provider "${acct.provider}" in config`);
    } catch (e) {
      log(`${acct.provider}/${acct.account}: ${e.message}`);
    }
  }
  const desktop = cfg.accounts.find((a) => a.provider === "claude" && a.desktop_usage !== false);
  if (desktop) scanClaudeDesktop(state, desktop);
  // Forget what is older than the retention window.
  const cutIso = new Date(cutoff).toISOString();
  for (const k of Object.keys(state.buckets)) if (k.split("|")[3] < cutIso) delete state.buckets[k];
  const cutDay = Math.floor(cutoff / DAY_MS);
  for (const id of Object.keys(state.seen)) if (state.seen[id][0] < cutDay) delete state.seen[id];
  for (const id of Object.keys(state.agConv || {})) if (state.agConv[id].day < cutDay) delete state.agConv[id];
  for (const f of Object.keys(state.files)) if (!fs.existsSync(f)) delete state.files[f];
  state.dirty = state.dirty.filter((k) => state.buckets[k]);
  fireResetHooks(state, cfg, log);
}

async function sbUpsert(cfg, table, conflict, rows) {
  const res = await fetch(`${cfg.supabase_url.replace(/\/+$/, "")}/rest/v1/${table}?on_conflict=${conflict}`, {
    method: "POST",
    headers: {
      apikey: cfg.supabase_key,
      Authorization: `Bearer ${cfg.supabase_key}`,
      "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates,return=minimal",
    },
    body: JSON.stringify(rows),
  });
  if (!res.ok) throw new Error(`Supabase ${table}: ${res.status} ${(await res.text()).slice(0, 200)}`);
}

export async function push(state, cfg) {
  if (!cfg.supabase_url || !cfg.supabase_key) throw new Error("supabase_url / supabase_key missing in config");
  const now = new Date().toISOString();
  while (state.dirty.length) {
    const keys = state.dirty.slice(0, 500);
    const rows = keys.map((k) => {
      const [provider, account, model, hour] = k.split("|");
      return { machine: cfg.machine, provider, account, model, hour, ...state.buckets[k], updated_at: now };
    });
    await sbUpsert(cfg, "usage_buckets", "machine,provider,account,model,hour", rows);
    state.dirty = state.dirty.slice(keys.length);
  }
  const rows = [];
  for (const [k, lim] of Object.entries(state.limits)) {
    const json = JSON.stringify(lim);
    if (state.pushedLimits[k] === json) continue;
    rows.push({ key: `limits:${lim.provider}:${lim.account}`, data: { ...lim, machine: cfg.machine }, updated_at: now });
    state.pushedLimits[k] = json;
  }
  rows.push({
    key: `machine:${cfg.machine}`,
    data: { machine: cfg.machine, at: now, platform: process.platform, accounts: cfg.accounts.map((a) => `${a.provider}/${a.account}`) },
    updated_at: now,
  });
  await sbUpsert(cfg, "usage_state", "key", rows);
}

/* ---------- terminal summary ---------- */

const fmt = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? (n / 1e3).toFixed(1) + "k" : String(n));

function until(iso) {
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return "reset";
  const m = Math.round(ms / 60000);
  return m >= 1440 ? `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h` : m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
}

export function summary(state, cfg) {
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  const lines = [];
  for (const a of cfg.accounts) {
    let tokens = 0;
    let msgs = 0;
    for (const [k, b] of Object.entries(state.buckets)) {
      const [p, acc, , hour] = k.split("|");
      if (p !== a.provider || acc !== a.account || new Date(hour) < midnight) continue;
      tokens += b.input + b.output + b.cache_write;
      msgs += b.messages;
    }
    const lim = state.limits[`${a.provider}|${a.account}`];
    const wins = (lim?.windows || [])
      .map((w) =>
        !w.resets_at
          ? `${w.label}: ${Math.round(w.used_pct)}% used`
          : new Date(w.resets_at) <= new Date()
            ? `${w.label}: reset`
            : `${w.label}: ${Math.round(w.used_pct)}% used, resets in ${until(w.resets_at)}`,
      )
      .join("  |  ");
    lines.push(`${(a.provider + "/" + a.account).padEnd(22)} today ${fmt(tokens).padStart(7)} tokens, ${String(msgs).padStart(4)} replies   ${wins || "no limit reading yet"}`);
  }
  return lines.join("\n") || "No accounts found. Run `node collector.mjs init` and edit the config.";
}

/* ---------- guided setup ---------- */

async function setup(cfgFile, stateFile, log) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const fwd = (p) => p.replace(/\\/g, "/");
  const rl = readline.createInterface({ input: process.stdin });
  const lines = rl[Symbol.asyncIterator]();
  const ask = async (q, def) => {
    process.stdout.write(def ? `${q} [${def}]: ` : `${q}: `);
    const { value } = await lines.next();
    return (value || "").trim() || def || "";
  };
  let old = {};
  try {
    old = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  } catch {}
  const keep = (v) => (v && !v.includes("YOUR-") ? v : "");
  console.log("AI usage tracker setup. Press Enter to keep the value in [brackets].\n");
  const cfg = {
    machine: await ask("Name for this PC", old.machine || os.hostname()),
    supabase_url: await ask("Supabase project URL", keep(old.supabase_url)),
    supabase_key: await ask("Supabase anon public key", keep(old.supabase_key)),
    interval_seconds: old.interval_seconds || 60,
    accounts: old.accounts?.length ? old.accounts : defaultAccounts(),
    on_reset: old.on_reset || "",
    on_limit: old.on_limit || "",
  };
  rl.close();
  if (!/^https?:\/\//.test(cfg.supabase_url) || !cfg.supabase_key) throw new Error("A Supabase URL and key are required. Nothing was changed.");
  fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
  fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2) + "\n");
  console.log(`\n[1/4] Saved ${cfgFile}`);
  console.log(`      Tracking: ${cfg.accounts.map((a) => `${a.provider}/${a.account}`).join(", ") || "no CLI tools found on this PC yet"}`);

  // Claude Code status line -> exact limit percentages
  const command = `node "${fwd(path.join(here, "statusline.mjs"))}"`;
  for (const a of cfg.accounts.filter((x) => x.provider === "claude")) {
    const file = path.join(expand(a.dir), "settings.json");
    let settings = {};
    try {
      settings = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
      if (fs.existsSync(file)) {
        console.log(`[2/4] Could not read ${file}; left it alone. Add the status line by hand (README step 4).`);
        continue;
      }
    }
    const cur = settings.statusLine?.command;
    if (cur && !cur.includes("statusline.mjs")) {
      console.log(`[2/4] ${file} already has a status line; left it alone. Exact Claude limits need ours instead (README step 4).`);
      continue;
    }
    settings.statusLine = { type: "command", command };
    fs.writeFileSync(file, JSON.stringify(settings, null, 2) + "\n");
    console.log(`[2/4] Claude status line set in ${file}`);
  }

  // Start now and at every login
  const collector = path.join(here, "collector.mjs");
  const run = (cmd, args) => spawnSync(cmd, args, { stdio: "pipe", encoding: "utf8" });
  let started = false;
  if (process.platform === "linux") {
    const dir = path.join(os.homedir(), ".config", "systemd", "user");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "ai-usage-collector.service"),
      `[Unit]\nDescription=AI usage tracker collector\n\n[Service]\nExecStart="${process.execPath}" "${collector}"\nRestart=always\nRestartSec=30\n\n[Install]\nWantedBy=default.target\n`,
    );
    run("systemctl", ["--user", "daemon-reload"]);
    const r = run("systemctl", ["--user", "enable", "--now", "ai-usage-collector"]);
    run("systemctl", ["--user", "restart", "ai-usage-collector"]);
    started = r.status === 0;
    console.log(started ? "[3/4] Background service installed and started (systemd user service: ai-usage-collector)" : `[3/4] Could not start the background service (${(r.stderr || r.error?.message || "").trim().split("\n")[0]}).`);
  } else if (process.platform === "win32") {
    const r = run("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(here, "..", "install", "install-windows.ps1")]);
    started = r.status === 0;
    console.log(started ? "[3/4] Scheduled task installed and started (AI Usage Collector)" : `[3/4] Could not install the scheduled task (${(r.stderr || r.error?.message || "").trim().split("\n")[0]}).`);
  }
  if (!started) console.log(`      To run it by hand, leave this running in a terminal:  node "${collector}"`);

  // First upload, which also proves the URL, key and tables are right
  const state = loadState(stateFile);
  const full = loadConfig(cfgFile);
  scan(state, full, log);
  try {
    await push(state, full);
    console.log("[4/4] First upload worked. Open the dashboard to see this PC.\n");
  } catch (e) {
    console.log(`[4/4] Upload failed: ${e.message}\n      Check the URL and key, and that supabase.sql has been run in that project. Then run setup again.\n`);
  }
  await saveState(stateFile, state);
  console.log(summary(state, full));
}

/* ---------- main ---------- */

async function main() {
  const args = process.argv.slice(2);
  const cmd = args.find((a) => !a.startsWith("-")) || "watch";
  const cfgFlag = args.indexOf("--config");
  const cfgFile = cfgFlag >= 0 ? args[cfgFlag + 1] : path.join(homeDir(), "config.json");
  const stateFile = path.join(homeDir(), "state.json");
  const log = makeLogger(path.join(homeDir(), "collector.log"));

  if (cmd === "setup") return setup(cfgFile, stateFile, log);
  if (cmd === "init") {
    if (fs.existsSync(cfgFile)) return console.log(`Config already exists: ${cfgFile}`);
    fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
    const starter = {
      machine: os.hostname(),
      supabase_url: "https://YOUR-PROJECT.supabase.co",
      supabase_key: "YOUR-ANON-PUBLIC-KEY",
      interval_seconds: 60,
      accounts: defaultAccounts(),
      on_reset: "",
    };
    fs.writeFileSync(cfgFile, JSON.stringify(starter, null, 2) + "\n");
    return console.log(`Wrote ${cfgFile}\nFound: ${starter.accounts.map((a) => a.provider).join(", ") || "no CLI tools yet"}\nNow paste your Supabase URL and key into it.`);
  }

  const cfg = loadConfig(cfgFile);
  const state = loadState(stateFile);

  if (cmd === "status") {
    scan(state, cfg, log);
    await saveState(stateFile, state);
    return console.log(summary(state, cfg));
  }

  const cycle = async () => {
    scan(state, cfg, log);
    try {
      await push(state, cfg);
    } catch (e) {
      log(`push failed (will retry): ${e.message}`);
    }
    await saveState(stateFile, state);
  };

  if (cmd === "once") {
    await cycle();
    return console.log(summary(state, cfg));
  }
  if (cmd !== "watch") return console.log("Commands: setup | init | watch (default) | once | status");
  // Record anything that would stop the process, so the cause can be found in collector.log.
  process.on("uncaughtException", (e) => {
    log(`stopped by an error: ${e?.stack || e}`);
    process.exit(1);
  });
  process.on("unhandledRejection", (e) => {
    log(`stopped by an error: ${e?.stack || e}`);
    process.exit(1);
  });
  log(`watching ${cfg.accounts.map((a) => `${a.provider}/${a.account}`).join(", ") || "nothing (no accounts found)"} as "${cfg.machine}" (pid ${process.pid}, node ${process.version})`);
  for (;;) {
    // One failed cycle (a locked file, a network hiccup, a bad log line) must not stop the collector.
    try {
      await cycle();
    } catch (e) {
      log(`cycle failed, will retry: ${e?.stack || e}`);
    }
    await new Promise((r) => setTimeout(r, cfg.interval_seconds * 1000));
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  main().catch((e) => {
    console.error(e?.message || e);
    try {
      fs.appendFileSync(path.join(homeDir(), "collector.log"), `${new Date().toISOString().slice(0, 19)}Z stopped by an error: ${e?.stack || e}\n`);
    } catch {}
    process.exit(1);
  });
}
