#!/usr/bin/env node
/* Where does Antigravity log on this PC, and in what shape? Use it when Antigravity usage stops showing.
   Read-only. It prints no conversation text: only file paths, sizes and times, JSON key names, value
   types, timestamps, model names and short enum-like values (such as source, type and status).

     node probe-antigravity.mjs [--days 7] [--since 2026-11-28T02:12:14Z]

   --days   how far back "recent files" goes (default 7)
   --since  count the transcripts written after this time, e.g. when usage stopped showing (default: start of --days) */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { antigravityStores, isQuotaError } from "./collector.mjs";

const args = process.argv.slice(2);
const opt = (name, def) => (args.includes(name) ? args[args.indexOf(name) + 1] : def);
const home = os.homedir();
const gemini = path.join(home, ".gemini");
const days = +opt("--days", 7);
const recent = Date.now() - days * 86400000;
const since = opt("--since") ? new Date(opt("--since")).getTime() : recent;

const ENUM = /^[A-Za-z0-9_.:-]{1,60}$/; // values shown as they are: enum names, model names, dates
const KEY = /^[A-Za-z_][A-Za-z0-9_]{0,40}$/; // key names shown as they are; any other key is only counted
const iso = (ms) => (Number.isFinite(ms) && Math.abs(ms) !== Infinity ? new Date(ms).toISOString().slice(0, 19) + "Z" : "-");
const when = (c) => (typeof c === "number" ? (c > 1e12 ? c : c * 1000) : c ? new Date(c).getTime() : NaN);
const rel = (p) => (p.startsWith(home) ? "~" + p.slice(home.length) : p);
const size = (n) => (n >= 1 << 20 ? (n / (1 << 20)).toFixed(1) + " MB" : n >= 1024 ? (n / 1024).toFixed(1) + " KB" : n + " B");
const safe = (v) => (v === undefined ? "-" : ENUM.test(String(v)) ? String(v) : `<${typeof v}>`);
const stat = (p) => {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
};
const list = (dir) => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};
const readJson = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
};
function files(dir, out = []) {
  for (const e of list(dir)) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) files(p, out);
    else if (e.isFile()) {
      const s = stat(p);
      if (s) out.push({ p, size: s.size, mtime: s.mtimeMs });
    }
  }
  return out;
}
const isTranscript = (p) => /^transcript.*\.jsonl$/.test(path.basename(p));
const geminiFiles = files(gemini);

console.log(`Antigravity probe (read-only; no conversation text is printed)`);
console.log(`home ${home}   "after" means after ${iso(since)}   recent means the last ${days} days`);

console.log("\n1. Folders in ~/.gemini");
for (const e of list(gemini)) if (e.isDirectory()) console.log(`   ${e.name.padEnd(26)} modified ${iso(stat(path.join(gemini, e.name))?.mtimeMs)}`);

console.log("\n2. Antigravity app");
const local = process.env.LOCALAPPDATA;
const installs = [local && path.join(local, "Programs", "Antigravity"), "/Applications/Antigravity.app/Contents/Resources", "/usr/share/antigravity", "/opt/Antigravity"];
for (const dir of installs.filter(Boolean)) {
  for (const app of [path.join(dir, "resources", "app"), path.join(dir, "app")]) {
    const pkg = readJson(path.join(app, "package.json"));
    const prod = readJson(path.join(app, "product.json"));
    if (pkg || prod)
      console.log(`   installed ${app}: version ${safe(pkg?.version)}, build ${safe(prod?.date)}, files modified ${iso(stat(path.join(app, "package.json"))?.mtimeMs)}`);
  }
}
const appData = process.env.APPDATA || (process.platform === "darwin" ? path.join(home, "Library", "Application Support") : path.join(home, ".config"));
const userData = path.join(appData, "Antigravity");
const sessions = list(path.join(userData, "logs")).filter((e) => e.isDirectory() && ENUM.test(e.name)).map((e) => e.name).sort();
console.log(stat(userData) ? `   user data ${userData}; latest app sessions (log folders): ${sessions.slice(-12).join(", ") || "none"}` : `   no user data folder at ${userData}`);

console.log("\n3. Transcripts in each Antigravity store (<store>/brain/<id>/.system_generated/logs)");
const readByCollector = new Set(antigravityStores(gemini));
const transcripts = [];
for (const e of list(gemini)) {
  if (!e.isDirectory() || !/^antigravity/i.test(e.name)) continue;
  const brain = path.join(gemini, e.name, "brain");
  const found = geminiFiles.filter((f) => f.p.startsWith(brain + path.sep) && isTranscript(f.p));
  transcripts.push(...found);
  console.log(`   ${e.name}${readByCollector.has(e.name) ? "" : " (not read by the collector)"}: ${list(brain).filter((x) => x.isDirectory()).length} conversations`);
  const kinds = {};
  for (const f of found) {
    const k = (kinds[path.basename(f.p)] ||= { n: 0, after: 0, newest: -Infinity });
    k.n++;
    if (f.mtime > since) k.after++;
    k.newest = Math.max(k.newest, f.mtime);
  }
  for (const [name, k] of Object.entries(kinds)) console.log(`      ${name}: ${k.n} files, ${k.after} written after, newest ${iso(k.newest)}`);
}

console.log(`\n4. Where files under ~/.gemini were written recently`);
const fresh = geminiFiles.filter((f) => f.mtime >= recent).sort((a, b) => b.mtime - a.mtime);
const areas = new Map();
for (const f of fresh) {
  const area = path.relative(gemini, f.p).split(path.sep).slice(0, 2).join("/");
  const a = areas.get(area) || areas.set(area, { n: 0, newest: f.mtime }).get(area);
  a.n++;
}
for (const [area, a] of areas) console.log(`   ${iso(a.newest)}  ${String(a.n).padStart(6)} files  ${area}`);
console.log("   newest files:");
for (const f of fresh.slice(0, 25)) console.log(`   ${iso(f.mtime)}  ${size(f.size).padStart(9)}  ${rel(f.p)}`);

console.log("\n5. Shape of the newest transcripts");
const newest = transcripts.sort((a, b) => b.mtime - a.mtime);
const picked = [];
for (const f of newest) if (picked.length < 3 && !picked.some((p) => path.basename(p.p) === path.basename(f.p) && p.p.split(path.sep).at(-6) === f.p.split(path.sep).at(-6))) picked.push(f);
if (!picked.length) console.log("   no transcript files found");
for (const f of picked) {
  const groups = new Map();
  let lines = 0;
  let unreadable = 0;
  let quota = 0;
  let text = "";
  try {
    text = f.size < 300 << 20 ? fs.readFileSync(f.p, "utf8") : "";
  } catch {}
  const addKeys = (o, prefix, g, depth) => {
    let tokens = false;
    for (const [k, v] of Object.entries(o)) {
      if (!KEY.test(k)) {
        g.otherKeys++;
        continue;
      }
      const type = v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
      const name = prefix + k;
      (g.keys.get(name) || g.keys.set(name, new Set()).get(name)).add(type);
      if (/token/i.test(k) && type === "number") tokens = true;
      if (type === "object" && depth < 1 && addKeys(v, name + ".", g, depth + 1)) tokens = true;
    }
    return tokens;
  };
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    lines++;
    let o;
    try {
      o = JSON.parse(line);
    } catch {}
    if (!o || typeof o !== "object" || Array.isArray(o)) {
      unreadable++;
      continue;
    }
    if (isQuotaError(o)) quota++;
    const label = `${safe(o.source)}/${safe(o.type)}`;
    const g = groups.get(label) || groups.set(label, { n: 0, withTokens: 0, keys: new Map(), otherKeys: 0, first: Infinity, last: -Infinity, timeTypes: new Set(), models: new Set(), status: new Set() }).get(label);
    g.n++;
    if (addKeys(o, "", g, 0)) g.withTokens++;
    const t = when(o.created_at);
    if (Number.isFinite(t)) {
      g.first = Math.min(g.first, t);
      g.last = Math.max(g.last, t);
    }
    g.timeTypes.add(o.created_at === undefined ? "missing" : typeof o.created_at);
    if (o.model !== undefined) g.models.add(safe(o.model));
    if (o.status !== undefined) g.status.add(safe(o.status));
  }
  console.log(`   ${rel(f.p)}\n      ${size(f.size)}, modified ${iso(f.mtime)}, ${lines} lines${unreadable ? `, ${unreadable} not JSON objects` : ""}${text || !f.size ? "" : " (too large to read)"}`);
  for (const [label, g] of groups) {
    console.log(`      ${label}: ${g.n} lines, ${g.withTokens} with token counts, created_at ${[...g.timeTypes].join("/")} ${iso(g.first)} .. ${iso(g.last)}`);
    console.log(`         keys: ${[...g.keys].map(([k, t]) => `${k}:${[...t].join("|")}`).join(" ")}${g.otherKeys ? ` (+${g.otherKeys} other keys)` : ""}`);
    if (g.models.size || g.status.size) console.log(`         model: ${[...g.models].join(", ") || "-"}; status: ${[...g.status].join(", ") || "-"}`);
  }
  console.log(`      quota-error lines (429 / RESOURCE_EXHAUSTED): ${quota}`);
}

console.log("\n6. Other recent files with token counts (key names only), and databases");
let shown = 0;
for (const all of [geminiFiles, files(userData)]) {
  for (const f of all.filter((x) => x.mtime >= recent && !isTranscript(x.p)).sort((a, b) => b.mtime - a.mtime)) {
    if (shown >= 30) break;
    const name = path.basename(f.p);
    if (/\.(db|sqlite3?|vscdb|pb)$/i.test(name)) {
      console.log(`   ${iso(f.mtime)}  ${size(f.size).padStart(9)}  ${rel(f.p)}  (database or protobuf)`);
      shown++;
      continue;
    }
    if (!/\.(json|jsonl|log|txt)$/i.test(name) || f.size > 20 << 20) continue;
    let text = "";
    try {
      text = fs.readFileSync(f.p, "utf8");
    } catch {}
    const keys = new Set([...text.matchAll(/"([A-Za-z_]*[Tt]oken[A-Za-z_]*)"\s*:\s*-?\d/g)].map((m) => m[1]).filter((k) => KEY.test(k)));
    if (!keys.size) continue;
    console.log(`   ${iso(f.mtime)}  ${size(f.size).padStart(9)}  ${rel(f.p)}  keys: ${[...keys].slice(0, 12).join(", ")}`);
    shown++;
  }
}
if (!shown) console.log("   none");

console.log("\n7. Hook settings under ~/.gemini (event names and the script files they run)");
const scripts = /(?:[A-Za-z]:[\\/]|~[\\/]|\/)[^"'\s]+?\.(?:mjs|cjs|js|ts|py|ps1|bat|cmd|vbs|sh)\b/g;
let hooks = 0;
for (const f of geminiFiles.filter((x) => /^(hooks|settings)\.json$/.test(path.basename(x.p)) && x.p.split(path.sep).length - gemini.split(path.sep).length <= 3)) {
  const o = readJson(f.p);
  const h = o?.hooks && typeof o.hooks === "object" ? o.hooks : path.basename(f.p) === "hooks.json" ? o : null;
  if (!h || typeof h !== "object") continue;
  const strings = [];
  (function collect(v) {
    if (typeof v === "string") strings.push(v);
    else if (v && typeof v === "object") Object.values(v).forEach(collect);
  })(h);
  const runs = new Set(strings.flatMap((s) => s.match(scripts) || []));
  console.log(`   ${rel(f.p)}: events ${Object.keys(h).filter((k) => KEY.test(k)).join(", ") || "-"}; runs ${[...runs].join(", ") || "-"}`);
  hooks++;
}
if (!hooks) console.log("   none");
