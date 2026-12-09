/* Run with: node --test usage-tracker/collector/collector.test.mjs */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { scan, push, loadState, summary, antigravityStores } from "./collector.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
// Never read the real Claude desktop app file on the machine running the tests.
process.env.AIUT_CLAUDE_DESKTOP_USAGE = path.join(os.tmpdir(), "aiut-no-such-file.json");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "aiut-"));
const write = (file, lines) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
};
const now = new Date();
const ts = (minAgo) => new Date(now.getTime() - minAgo * 60000).toISOString();
const totals = (state, provider) => {
  const t = { input: 0, output: 0, cache_read: 0, cache_write: 0, messages: 0 };
  for (const [k, b] of Object.entries(state.buckets)) if (k.startsWith(provider + "|")) for (const f in t) t[f] += b[f];
  return t;
};

const claudeLine = (id, out, minAgo = 5) => ({
  type: "assistant",
  timestamp: ts(minAgo),
  requestId: "req_" + id,
  message: { id, model: "claude-sonnet-5-5", usage: { input_tokens: 100, output_tokens: out, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50 } },
});

test("claude: counts each reply once, keeps the largest output, reads appended lines only", () => {
  const dir = tmp();
  const file = path.join(dir, "projects", "p1", "s1.jsonl");
  write(file, [
    { type: "user", timestamp: ts(6), message: { content: "hi" } },
    claudeLine("msg_1", 2),
    claudeLine("msg_1", 40), // same reply, final token count
    { type: "assistant", timestamp: ts(5), message: { id: "x", model: "<synthetic>", usage: { input_tokens: 9, output_tokens: 9 } } },
  ]);
  // a resumed session copies the earlier reply into a new file
  write(path.join(dir, "projects", "p1", "s2.jsonl"), [claudeLine("msg_1", 40)]);
  const cfg = { accounts: [{ provider: "claude", account: "main", dir }] };
  const state = loadState("/nonexistent");
  scan(state, cfg);
  assert.deepEqual(totals(state, "claude"), { input: 100, output: 40, cache_read: 1000, cache_write: 50, messages: 1 });

  fs.appendFileSync(file, JSON.stringify(claudeLine("msg_2", 7)) + "\n" + '{"type":"assistant","timest'); // partial line
  scan(state, cfg);
  assert.equal(totals(state, "claude").output, 47);
  assert.equal(totals(state, "claude").messages, 2);
  scan(state, cfg);
  assert.equal(totals(state, "claude").messages, 2);
});

test("claude: status line hook saves the limits and the collector reads them", () => {
  const dir = tmp();
  const reset = Math.floor(now.getTime() / 1000) + 3600;
  const out = execFileSync("node", [path.join(here, "statusline.mjs")], {
    env: { ...process.env, CLAUDE_CONFIG_DIR: dir },
    input: JSON.stringify({ model: { display_name: "Sonnet" }, rate_limits: { five_hour: { used_percentage: 23.5, resets_at: reset }, seven_day: { used_percentage: 41.2, resets_at: reset + 86400 } } }),
  }).toString();
  assert.match(out, /Sonnet.*5h 24%.*week 41%/);
  const state = loadState("/nonexistent");
  scan(state, { accounts: [{ provider: "claude", account: "main", dir }] });
  const lim = state.limits["claude|main"];
  assert.equal(lim.source, "reported");
  assert.deepEqual(lim.windows.map((w) => [w.key, w.used_pct]), [["five_hour", 23.5], ["seven_day", 41.2]]);
  assert.equal(lim.windows[0].resets_at, new Date(reset * 1000).toISOString());
});

test("codex: counts the growth of the running total and reads rate limits", () => {
  const dir = tmp();
  const tc = (minAgo, total, extra = {}) => ({
    timestamp: ts(minAgo),
    type: "event_msg",
    payload: { type: "token_count", info: { total_token_usage: total, last_token_usage: total }, ...extra },
  });
  const reset = Math.floor(now.getTime() / 1000) + 7200;
  write(path.join(dir, "sessions", "2026", "11", "13", "rollout-a.jsonl"), [
    { timestamp: ts(9), type: "turn_context", payload: { model: "gpt-5.5-codex" } },
    tc(8, { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50, total_tokens: 1050 }),
    tc(8, { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50, total_tokens: 1050 }), // repeat
    tc(7, { input_tokens: 2500, cached_input_tokens: 1600, output_tokens: 150, total_tokens: 2650 }, {
      rate_limits: { primary: { used_percent: 12, window_minutes: 300, resets_at: reset }, secondary: { used_percent: 30, window_minutes: 10080, resets_at: reset + 99999 } },
    }),
  ]);
  const state = loadState("/nonexistent");
  scan(state, { accounts: [{ provider: "codex", account: "main", dir }] });
  assert.deepEqual(totals(state, "codex"), { input: 900, output: 150, cache_read: 1600, cache_write: 0, messages: 2 });
  assert.ok(Object.keys(state.buckets)[0].includes("|gpt-5.5-codex|"));
  assert.deepEqual(state.limits["codex|main"].windows.map((w) => [w.key, w.used_pct]), [["five_hour", 12], ["seven_day", 30]]);
});

test("gemini: handles rewritten files without double counting, and estimates a daily quota", () => {
  const dir = tmp();
  const file = path.join(dir, "tmp", "hash1", "chats", "session-2026-11-13T10-30-abcd1234.jsonl");
  const msg = (id, out) => ({ id, type: "gemini", timestamp: ts(3), model: "gemini-3-pro", tokens: { input: 500, output: out, cached: 200, thoughts: 10, tool: 0, total: 510 + out } });
  write(file, [{ sessionId: "s", projectHash: "hash1" }, { id: "u1", type: "user", timestamp: ts(4) }, msg("g1", 20)]);
  const cfg = { accounts: [{ provider: "gemini", account: "gmail-1", dir, requests_per_day: 10 }] };
  const state = loadState("/nonexistent");
  scan(state, cfg);
  assert.deepEqual(totals(state, "gemini"), { input: 300, output: 30, cache_read: 200, cache_write: 0, messages: 1 });
  write(file, [{ sessionId: "s", projectHash: "hash1" }, msg("g1", 25), { $set: { messages: [msg("g1", 25), msg("g2", 5)] } }]);
  scan(state, cfg);
  assert.deepEqual(totals(state, "gemini"), { input: 600, output: 50, cache_read: 400, cache_write: 0, messages: 2 });
  const w = state.limits["gemini|gmail-1"].windows[0];
  assert.equal(state.limits["gemini|gmail-1"].source, "estimated");
  assert.ok(w.used_pct === 20 || w.used_pct === 0, "0 only if the test straddles Pacific midnight");
});

test("push: upserts buckets, limits and a heartbeat, and retries what failed", async () => {
  const dir = tmp();
  write(path.join(dir, "projects", "p", "s.jsonl"), [claudeLine("msg_9", 11)]);
  const got = [];
  let fail = true;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (fail) return res.writeHead(500).end("down");
      got.push({ url: req.url, key: req.headers.apikey, prefer: req.headers.prefer, rows: JSON.parse(body) });
      res.writeHead(201).end();
    });
  });
  await new Promise((r) => server.listen(0, r));
  const cfg = { machine: "pc1", supabase_url: `http://127.0.0.1:${server.address().port}/`, supabase_key: "k", accounts: [{ provider: "claude", account: "main", dir }] };
  const state = loadState("/nonexistent");
  scan(state, cfg);
  await assert.rejects(push(state, cfg));
  assert.equal(state.dirty.length, 1);
  fail = false;
  await push(state, cfg);
  server.close();
  assert.equal(state.dirty.length, 0);
  assert.equal(got[0].url, "/rest/v1/usage_buckets?on_conflict=machine,provider,account,model,hour");
  assert.match(got[0].prefer, /merge-duplicates/);
  assert.deepEqual({ ...got[0].rows[0], hour: 0, updated_at: 0 }, { machine: "pc1", provider: "claude", account: "main", model: "claude-sonnet-5-5", hour: 0, input: 100, output: 11, cache_read: 1000, cache_write: 50, messages: 1, updated_at: 0 });
  assert.equal(got[1].rows.at(-1).key, "machine:pc1");
  assert.match(summary(state, cfg), /claude\/main/);
});

test("hooks: on_limit fires once when a window passes the threshold, on_reset once after it resets", async () => {
  const dir = tmp();
  const log = path.join(dir, "hooks.log");
  const hook = (name) => `node -e "require('fs').appendFileSync(process.argv[1], '${name} '+process.env.AIUT_WINDOW+' '+process.env.AIUT_USED+String.fromCharCode(10))" "${log}"`;
  const cfg = { accounts: [], on_limit: hook("limit"), on_reset: hook("reset"), limit_alert_pct: 80 };
  const state = loadState("/nonexistent");
  const soon = new Date(Date.now() + 3600e3).toISOString();
  state.limits["claude|main"] = { provider: "claude", account: "main", observed_at: new Date().toISOString(), source: "reported",
    windows: [{ key: "five_hour", label: "5-hour", window_minutes: 300, used_pct: 85, resets_at: soon }, { key: "seven_day", label: "Weekly", window_minutes: 10080, used_pct: 40, resets_at: soon }] };
  scan(state, cfg);
  scan(state, cfg);
  state.limits["claude|main"].windows[0].resets_at = new Date(Date.now() - 1000).toISOString();
  scan(state, cfg);
  scan(state, cfg);
  await new Promise((r) => setTimeout(r, 1500));
  assert.deepEqual(fs.readFileSync(log, "utf8").trim().split("\n").sort(), ["limit five_hour 85", "reset five_hour 85"]);
});

test("antigravity: counts each model turn once from transcript logs", () => {
  const dir = tmp();
  const file = path.join(dir, "antigravity", "brain", "abc", ".system_generated", "logs", "transcript.jsonl");
  const turn = (step, inp, cache, out, extra = {}) => ({ step_index: step, source: "MODEL", created_at: ts(2), model: "gemini-3-pro", input_tokens: inp, cache_read_tokens: cache, output_tokens: out, ...extra });
  write(file, [{ step_index: 0, source: "USER", created_at: ts(3) }, turn(1, 29664, 0, 500), turn(6, 7270, 29665, 300)]);
  const cfg = { accounts: [{ provider: "antigravity", account: "main", dir }] };
  const state = loadState("/nonexistent");
  scan(state, cfg);
  assert.deepEqual(totals(state, "antigravity"), { input: 36934, output: 800, cache_read: 29665, cache_write: 0, messages: 2 });
  fs.appendFileSync(file, JSON.stringify(turn(6, 7270, 29665, 300)) + "\n" + JSON.stringify(turn(13, 19757, 36936, 100, { created_at: Date.now() - 60000 })) + "\n");
  scan(state, cfg);
  assert.deepEqual(totals(state, "antigravity"), { input: 56691, output: 900, cache_read: 66601, cache_write: 0, messages: 3 });
});

test("claude desktop: reads the newest plan-usage sample and keeps a known reset time", () => {
  const dir = tmp();
  const file = path.join(dir, "plan-usage-history.json");
  const t1 = Date.now() - 120000, t2 = Date.now() - 60000;
  fs.writeFileSync(file, JSON.stringify({ version: 2, samples: [{ t: t2, org: "o", u: { fh: 41, sd: 12 } }, { t: t1, org: "o", u: { fh: 30, sd: 11 } }] }));
  const state = loadState("/nonexistent");
  const reset = new Date(Date.now() + 2 * 3600e3).toISOString();
  state.limits["claude|main"] = { provider: "claude", account: "main", observed_at: new Date(t1 - 60000).toISOString(), source: "reported",
    windows: [{ key: "five_hour", label: "5-hour", window_minutes: 300, used_pct: 20, resets_at: reset }] };
  scan(state, { accounts: [{ provider: "claude", account: "main", dir, desktop_usage_file: file }] });
  const lim = state.limits["claude|main"];
  assert.equal(lim.observed_at, new Date(t2).toISOString());
  assert.deepEqual(lim.windows.map((w) => [w.key, w.used_pct, w.resets_at]), [["five_hour", 41, reset], ["seven_day", 12, null]]);
  assert.match(summary(state, { accounts: [{ provider: "claude", account: "main" }] }), /Weekly: 12% used(?!,)/);
});

test("antigravity: a turn without a model uses the last model named in that file", () => {
  const dir = tmp();
  const file = path.join(dir, "antigravity", "brain", "x", ".system_generated", "logs", "transcript.jsonl");
  write(file, [
    { step_index: 1, source: "MODEL", created_at: ts(2), model: "gemini-4-neon-high", input_tokens: 10, cache_read_tokens: 0, output_tokens: 1 },
    { step_index: 2, source: "MODEL", created_at: ts(2), input_tokens: 20, cache_read_tokens: 0, output_tokens: 2 },
  ]);
  const state = loadState("/nonexistent");
  scan(state, { accounts: [{ provider: "antigravity", account: "main", dir }] });
  assert.deepEqual(Object.keys(state.buckets).map((k) => k.split("|")[2]), ["gemini-4-neon-high"]);
});

/* ---------- Antigravity quota errors ---------- */

const agFile = (dir) => path.join(dir, "antigravity", "brain", "q", ".system_generated", "logs", "transcript.jsonl");
const agTurn = (step, minAgo) => ({ step_index: step, source: "MODEL", created_at: ts(minAgo), model: "gemini-4-neon-high", input_tokens: 100, cache_read_tokens: 0, output_tokens: 10 });
const agError = (step, minAgo, extra = {}) => ({ step_index: step, source: "SYSTEM", created_at: ts(minAgo), model: "gemini-4-neon-high",
  error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Resource has been exhausted (e.g. check quota)." }, ...extra });
const append = (file, lines) => fs.appendFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
const hookCfg = (dir, log) => ({
  accounts: [{ provider: "antigravity", account: "main", dir }],
  on_limit: `node -e "require('fs').appendFileSync(process.argv[1], process.env.AIUT_REASON+' '+process.env.AIUT_WINDOW+' '+process.env.AIUT_MODEL+String.fromCharCode(10))" "${log}"`,
});
const quota = (state) => state.limits["antigravity|main"]?.windows[0];
const hookLines = async (log) => {
  await new Promise((r) => setTimeout(r, 1500));
  return fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [];
};

test("antigravity quota: an error opens an episode and fires on_limit once; repeats don't refire", async () => {
  const dir = tmp();
  const log = path.join(dir, "hook.log");
  write(agFile(dir), [agTurn(1, 30), agError(2, 20)]);
  const cfg = hookCfg(dir, log);
  const state = loadState("/nonexistent");
  scan(state, cfg);
  assert.equal(quota(state).used_pct, 100);
  assert.equal(state.limits["antigravity|main"].source, "error");
  append(agFile(dir), [agError(3, 15), { ...agError(4, 10), error: undefined, message: "status: RESOURCE_EXHAUSTED" }]);
  scan(state, cfg);
  scan(state, cfg);
  assert.equal(quota(state).used_pct, 100);
  assert.deepEqual(await hookLines(log), ["quota_error quota gemini-4-neon-high"]);
});

test("antigravity quota: a successful turn closes the episode and a new error fires again", async () => {
  const dir = tmp();
  const log = path.join(dir, "hook.log");
  write(agFile(dir), [agError(1, 30)]);
  const cfg = hookCfg(dir, log);
  const state = loadState("/nonexistent");
  scan(state, cfg);
  append(agFile(dir), [agTurn(2, 20)]);
  scan(state, cfg);
  assert.equal(quota(state).used_pct, 0);
  append(agFile(dir), [agError(3, 5)]);
  scan(state, cfg);
  assert.equal(quota(state).used_pct, 100);
  assert.equal((await hookLines(log)).length, 2);
});

test("antigravity quota: the episode closes after an hour with no new quota error", () => {
  const dir = tmp();
  write(agFile(dir), [agError(1, 120)]);
  const state = loadState("/nonexistent");
  scan(state, { accounts: [{ provider: "antigravity", account: "main", dir }] });
  assert.equal(state.quota["antigravity|main"].open, false);
  assert.ok(!quota(state) || quota(state).used_pct === 0, "an episode that already ended reports no open quota window");
});

test("antigravity quota: non-quota errors are ignored and token counting is unchanged", () => {
  const dir = tmp();
  write(agFile(dir), [
    agTurn(1, 30),
    { step_index: 2, source: "SYSTEM", created_at: ts(25), error: { code: 500, status: "INTERNAL", message: "Internal error" } },
    agError(3, 20),
    agTurn(4, 10),
  ]);
  const state = loadState("/nonexistent");
  scan(state, { accounts: [{ provider: "antigravity", account: "main", dir }] });
  assert.deepEqual(totals(state, "antigravity"), { input: 200, output: 20, cache_read: 0, cache_write: 0, messages: 2 });
  const dir2 = tmp();
  write(agFile(dir2), [{ step_index: 1, source: "SYSTEM", created_at: ts(5), error: { code: 500, status: "INTERNAL" } }]);
  const state2 = loadState("/nonexistent");
  scan(state2, { accounts: [{ provider: "antigravity", account: "main", dir: dir2 }] });
  assert.ok(!quota(state2) || quota(state2).used_pct === 0);
});

/* ---------- Antigravity stores and transcript_full.jsonl ---------- */

// Lines follow the transcript format (step_index, source, type, status, created_at, model, token counts);
// the text fields are left out or filled with placeholders.
const agLogs = (dir, store, id) => path.join(dir, store, "brain", id, ".system_generated", "logs");
const agStep = (step, minAgo, inp = 100, out = 10) => ({ step_index: step, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE",
  created_at: ts(minAgo), model: "gemini-4-neon-high", input_tokens: inp, cache_read_tokens: 50, output_tokens: out });
const agUser = (step, minAgo) => ({ step_index: step, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: ts(minAgo) });
const agCfg = (dir) => ({ accounts: [{ provider: "antigravity", account: "main", dir }] });

test("antigravity: reads every store and transcript_full.jsonl, counting each step once", () => {
  const dir = tmp();
  const ide = agLogs(dir, "antigravity-ide", "c1");
  write(path.join(ide, "transcript.jsonl"), [agUser(0, 9), agStep(1, 8), agStep(2, 7)]);
  write(path.join(ide, "transcript_full.jsonl"), [agUser(0, 9), agStep(1, 8), agStep(2, 7), agStep(3, 6)]);
  write(path.join(agLogs(dir, "antigravity-cli", "c2"), "transcript_full.jsonl"), [agUser(0, 5), agStep(1, 4, 200, 20)]);
  write(path.join(agLogs(dir, "antigravity-backup", "c1"), "transcript_full.jsonl"), [agStep(1, 8), agStep(2, 7), agStep(3, 6)]); // a copy: not read
  assert.deepEqual(antigravityStores(dir), ["antigravity-cli", "antigravity-ide"]);
  const state = loadState("/nonexistent");
  scan(state, agCfg(dir));
  assert.deepEqual(totals(state, "antigravity"), { input: 500, output: 50, cache_read: 200, cache_write: 0, messages: 4 });
  // The compact copy catches up and a new step lands in both copies: each counts once.
  append(path.join(ide, "transcript.jsonl"), [agStep(3, 6), agStep(4, 1)]);
  append(path.join(ide, "transcript_full.jsonl"), [agStep(4, 1)]);
  scan(state, agCfg(dir));
  scan(state, agCfg(dir));
  assert.equal(totals(state, "antigravity").messages, 5);
  // "stores" limits an account to some stores, e.g. to track the CLI as its own account.
  const cli = loadState("/nonexistent");
  scan(cli, { accounts: [{ provider: "antigravity", account: "cli", dir, stores: ["antigravity-cli"] }] });
  assert.deepEqual(totals(cli, "antigravity"), { input: 200, output: 20, cache_read: 50, cache_write: 0, messages: 1 });
});

test("antigravity: after an update moves or copies conversations, turns counted before are not counted again", () => {
  const dir = tmp();
  const old = (id) => path.join(agLogs(dir, "antigravity", id), "transcript.jsonl");
  // Counted from the original store, 5 and 4 hours ago, by a collector that knew no other layout.
  write(old("c1"), [agStep(1, 300), agStep(2, 290)]);
  write(old("c2"), [agStep(1, 240)]);
  const state = loadState("/nonexistent");
  scan(state, agCfg(dir));
  assert.equal(totals(state, "antigravity").messages, 3);
  delete state.agCutover; // the state an earlier collector version leaves behind
  delete state.agConv;
  // The update moves c1 to another store, where the conversation goes on...
  fs.rmSync(path.join(dir, "antigravity", "brain", "c1"), { recursive: true });
  write(path.join(agLogs(dir, "antigravity-ide", "c1"), "transcript_full.jsonl"), [agStep(1, 300), agStep(2, 290), agStep(3, 10)]);
  // ...and starts writing a full transcript next to c2's compact one.
  write(path.join(agLogs(dir, "antigravity", "c2"), "transcript_full.jsonl"), [agStep(1, 240), agStep(2, 5)]);
  append(old("c2"), [agStep(2, 5)]);
  scan(state, agCfg(dir));
  scan(state, agCfg(dir));
  assert.equal(totals(state, "antigravity").messages, 5, "only step 3 of c1 and step 2 of c2 are new");
  // Moved again later: the steps counted are remembered by conversation, not by file.
  const from = agLogs(dir, "antigravity-ide", "c1");
  fs.cpSync(from, agLogs(dir, "antigravity-insiders", "c1"), { recursive: true });
  fs.rmSync(from, { recursive: true });
  scan(state, agCfg(dir));
  assert.equal(totals(state, "antigravity").messages, 5);
});

test("antigravity: lines without a time in a newly read file are not counted", () => {
  const dir = tmp();
  const { created_at, ...noTime } = agStep(1, 5);
  write(path.join(agLogs(dir, "antigravity-ide", "c1"), "transcript_full.jsonl"), [noTime, agStep(2, 4)]);
  const state = loadState("/nonexistent");
  scan(state, agCfg(dir));
  assert.equal(totals(state, "antigravity").messages, 1);
});

test("antigravity quota: two copies of a transcript don't reopen an episode a later turn closed", async () => {
  const dir = tmp();
  const log = path.join(dir, "hook.log");
  const logs = agLogs(dir, "antigravity-ide", "q");
  write(path.join(logs, "transcript.jsonl"), [agTurn(1, 30), agError(2, 20), agTurn(3, 10)]);
  write(path.join(logs, "transcript_full.jsonl"), [agTurn(1, 30), agError(2, 20), agTurn(3, 10)]);
  const cfg = hookCfg(dir, log);
  const state = loadState("/nonexistent");
  scan(state, cfg);
  assert.ok(!quota(state) || quota(state).used_pct === 0, "closed by the turn after the error");
  assert.equal(totals(state, "antigravity").messages, 2);
  append(path.join(logs, "transcript_full.jsonl"), [agError(4, 2)]);
  scan(state, cfg);
  append(path.join(logs, "transcript.jsonl"), [agError(4, 2)]);
  scan(state, cfg);
  assert.equal(quota(state).used_pct, 100);
  assert.deepEqual(await hookLines(log), ["quota_error quota gemini-4-neon-high"]);
});

test("antigravity: setup finds Antigravity when only a newer store exists", () => {
  const home = tmp();
  fs.mkdirSync(path.join(home, ".gemini", "antigravity-ide", "brain"), { recursive: true });
  const code = `import { loadConfig } from ${JSON.stringify(pathToFileURL(path.join(here, "collector.mjs")).href)};
    console.log(JSON.stringify(loadConfig(${JSON.stringify(path.join(home, "none.json"))}).accounts));`;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, HOME: home, USERPROFILE: home } }).toString();
  assert.deepEqual(JSON.parse(out).filter((a) => a.provider === "antigravity"), [{ provider: "antigravity", account: "main", dir: path.join(home, ".gemini") }]);
});

test("probe-antigravity: shows stores, files and key names, never the text", () => {
  const home = tmp();
  const logs = agLogs(path.join(home, ".gemini"), "antigravity-ide", "c1");
  write(path.join(logs, "transcript_full.jsonl"), [
    { ...agUser(0, 9), content: "SECRET prompt" },
    { ...agStep(1, 8), content: "SECRET reply", tool_calls: [{ args: { path: "C:\\SECRET\\file.txt" } }], "C:\\SECRET": 1 },
    { ...agError(2, 7), message: "SECRET quota text" },
  ]);
  const out = execFileSync(process.execPath, [path.join(here, "probe-antigravity.mjs")], {
    env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, "AppData"), LOCALAPPDATA: path.join(home, "Local") },
  }).toString();
  assert.match(out, /antigravity-ide: 1 conversations/);
  assert.match(out, /transcript_full\.jsonl: 1 files, 1 written after/);
  assert.match(out, /MODEL\/PLANNER_RESPONSE: 1 lines, 1 with token counts/);
  assert.match(out, /input_tokens:number cache_read_tokens:number output_tokens:number/);
  assert.match(out, /quota-error lines \(429 \/ RESOURCE_EXHAUSTED\): 1/);
  assert.doesNotMatch(out, /SECRET/);
});

/* ---------- staying up ---------- */

test("retryOnLock: retries locked-file errors, gives up on others", async () => {
  const { retryOnLock } = await import("./collector.mjs");
  let n = 0;
  const locked = () => {
    if (++n < 3) throw Object.assign(new Error("locked"), { code: "EPERM" });
    return "ok";
  };
  assert.equal(await retryOnLock(locked, 8, 1), "ok");
  assert.equal(n, 3);
  let m = 0;
  await assert.rejects(retryOnLock(() => { m++; throw Object.assign(new Error("missing"), { code: "ENOENT" }); }, 8, 1), /missing/);
  assert.equal(m, 1);
  let k = 0;
  await assert.rejects(retryOnLock(() => { k++; throw Object.assign(new Error("busy"), { code: "EBUSY" }); }, 4, 1), /busy/);
  assert.equal(k, 4);
});

test("makeLogger: appends to the log file and rolls it over when large", async () => {
  const { makeLogger } = await import("./collector.mjs");
  const dir = tmp();
  const file = path.join(dir, "collector.log");
  const log = makeLogger(file, 200);
  const orig = console.log;
  console.log = () => {};
  try {
    for (let i = 0; i < 10; i++) log(`line ${i} ${"x".repeat(30)}`);
  } finally {
    console.log = orig;
  }
  assert.ok(fs.existsSync(file + ".1"), "old log kept as collector.log.1");
  assert.ok(fs.statSync(file).size <= 260);
  assert.match(fs.readFileSync(file, "utf8"), /line 9/);
});

test("watch: a failing cycle is logged and the collector keeps running", async () => {
  const home = tmp();
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
    machine: "t", supabase_url: "http://127.0.0.1:9", supabase_key: "k", interval_seconds: 1, accounts: [{ provider: "claude", account: "main", dir: tmp() }],
  }));
  fs.mkdirSync(path.join(home, "state.json")); // a directory where the state file should be: every save fails
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, [path.join(here, "collector.mjs")], { env: { ...process.env, AIUT_HOME: home }, stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 3500));
  const alive = child.exitCode === null;
  child.kill();
  const logText = fs.readFileSync(path.join(home, "collector.log"), "utf8");
  assert.ok(alive, "collector still running");
  assert.match(logText, /watching claude\/main/);
  assert.ok((logText.match(/cycle failed, will retry/g) || []).length >= 2, logText);
});
