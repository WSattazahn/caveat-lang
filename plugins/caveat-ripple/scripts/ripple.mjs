#!/usr/bin/env node
// ripple.mjs: where every change an agent makes came from, kept as a Caveat record. When one
// source turns out wrong, one command lists everything built on it: lines in any file, changes
// made in later sessions, helper agents' reports, and what already went out (commits, pushes,
// comments), with the chain that links each one back to the source.
//
// A Claude Code hook records, as it happens:
//   - what each tool brings into the session (a file read, a command's output, a web page, a
//     helper agent's report, the user's prompt, the files loaded at session start), as marks: the
//     distinctive pieces of its text (numbers of three or more digits, code names, URLs, quoted
//     strings, flags, header names, runs of eight or more words of prose, and durations, times of
//     day and estimates, which are weak);
//   - each file change, resting on the earlier outputs its new marks came from, and on its own
//     content (what the agent added itself);
//   - each thing that goes out (a commit, a push, a comment or request sent), resting on what it
//     carries.
// A file read in a later session brings back the changes that wrote its lines, so chains run
// across sessions. The record is one-line notes that notes-core.mjs compiles to a Caveat program,
// replayed on the caveat-lang runtime: the runtime carries the caveat "outside" from web pages,
// network commands and tool servers to everything resting on them, and marking a source wrong
// reopens all of it. This script records, and reads the runtime's answers.
//
//   node ripple.mjs hook --record DIR [--load FILE]...   Claude Code hook; event JSON on stdin
//   node ripple.mjs whatif DIR MATCH                     what would reopen if MATCH were wrong (marks nothing)
//   node ripple.mjs withdraw DIR MATCH because WHY       mark it wrong; list what rests on it
//   node ripple.mjs reinstate DIR MATCH because WHY      take that back after a false alarm
//   node ripple.mjs handled DIR MATCH because WHY        a message already sent needs no (more) correction
//   node ripple.mjs keep DIR PATH:LINE because WHY       a line held up as carrying it is right as it is
//   node ripple.mjs why DIR PATH[:LINE]                  where a file's lines came from
//   node ripple.mjs sources DIR [WORDS]                  the recorded sources, to find a MATCH
//   node ripple.mjs brief DIR                            what the session-start hook tells the agent
// MATCH is a recorded name (s_3, o_5, d_7) or words in a source's description: a URL, a path, a
// command, a session id. The agent's own change to a file matches by the file's path too.
import { readFileSync, readdirSync, appendFileSync, existsSync, mkdirSync, rmdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path, { resolve, relative, isAbsolute, basename, dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseNotes, parseLine, compile, NoteError } from './notes-core.mjs';
import { findRepository } from './repository.mjs';
import { loadRuntimeFromDirectory } from 'caveat-lang/node';
import { explain } from 'caveat-lang/explain';

const SCRIPT = fileURLToPath(import.meta.url);
const now = () => process.env.RIPPLE_NOW ?? new Date().toISOString().replace(/\.\d+Z$/, 'Z');
const safe = text => String(text).replace(/\(/g, '[').replace(/\)/g, ']').replace(/\s+/g, ' ').trim().slice(0, 200);
const short = sid => String(sid).slice(0, 8);
const clip = (text, n = 100) => { const t = String(text).replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const base = evidence => evidence.replace(/@\d+$/, '');
const push = (map, key, value) => { if (!map.has(key)) map.set(key, []); map.get(key).push(value); };

// A path as one word that bash, Git Bash and PowerShell take as written: forward slashes on Windows, quoted when needed.
export const shellPath = (path, platform = process.platform) => {
  const p = platform === 'win32' ? String(path).replace(/\\/g, '/') : String(path);
  return /^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`;
};
// One spelling for one file, however a program named it: links resolved, letter case as on disk.
export function canon(path) {
  const full = resolve(path);
  try { return realpathSync.native(full); } catch {
    const parent = dirname(full);
    return parent === full ? full : join(canon(parent), basename(full));
  }
}

const OUTSIDE = 'came from outside this project: a web page, a network command or a tool server';
const NAME = /^[a-z](?:[a-z0-9]|_(?!_))*$/;
const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
// Claude Code's shells: Bash (Git Bash on Windows) and PowerShell, which takes the same input and is on
// by default on Windows for claude.ai accounts.
const SHELLS = new Set(['Bash', 'PowerShell']);
const dialectOf = tool => (tool === 'PowerShell' ? 'powershell' : 'bash');
const HELPERS = new Set(['Agent', 'Task']);
// Commands whose output comes from outside the project.
const NETWORK = /\b(curl|wget|npx|pnpm|yarn|bunx?|pip3?|pipx|uv|poetry|cargo|gh)\b|\bnpm\s+(i|install|ci|add|exec|update|x|view|info|show)\b|\bgit\s+(clone|pull|fetch|submodule|ls-remote)\b|\bgo\s+(get|install)\b|\b(Invoke-RestMethod|Invoke-WebRequest|irm|iwr|Start-BitsTransfer|Install-Module|Install-Package)\b/i;
const COMMIT = /\bgit\s+commit\b/;
const PUSH = /\bgit\s+push\b/;
// Commands that send something to other people or services.
const SEND = /\bgh\s+(pr\s+(create|comment|edit|review|merge)|issue\s+(create|comment|edit|close)|release\s+(create|edit))\b|\bgh\s+api\b[^|;&]*(\s-X\s*(POST|PUT|PATCH|DELETE)|\s--method\s+(POST|PUT|PATCH|DELETE)|\s-[fF]\s|\s--(raw-)?field\s|\s--input\s)|\bcurl\b[^|;&]*\s(-X\s*(POST|PUT|PATCH|DELETE)|-d\b|--data\S*|-F\b|--form\b|-T\b|--upload-file\b)|\b(npm|pnpm|yarn)\s+publish\b|\btwine\s+upload\b/;
// PowerShell's own way to post: Invoke-RestMethod or Invoke-WebRequest with a method that writes, or a body.
const PS_SEND = /\b(Invoke-RestMethod|Invoke-WebRequest|irm|iwr)\b[^|;]*\s-(Method\s+['"]?(Post|Put|Patch|Delete)\b|Body\b|InFile\b)/i;
const sends = (tool, command) => SHELLS.has(tool) && (SEND.test(command) || (tool === 'PowerShell' && PS_SEND.test(command)));
// A tool server's tool whose name says it writes somewhere.
// A tool server's tool sends (or changes what others see) when the first verb in its name, split at
// underscores, dashes and capitals (slack_post_message, notion-create-pages, sendEmail), is one that
// writes; get_comment and list_messages read. A draft goes nowhere until a tool sends it (send_draft).
const MCP_WRITES = /^(create|post|send|update|add|reply|comment|publish|upload|write|delete|merge|edit|share|invite|submit|push)$/;
const MCP_READS = /^(get|list|search|read|fetch|find|query|view|show|describe|retrieve|lookup|count|download|preview)$/;
export function mcpSends(tool) {
  if (!String(tool).startsWith('mcp__')) return false;
  const words = String(tool).split('__').pop().replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (words.some(w => w === 'draft' || w === 'drafts')) return words.includes('send');
  const verb = words.find(w => MCP_WRITES.test(w) || MCP_READS.test(w));
  return Boolean(verb && MCP_WRITES.test(verb));
}
const SELF = /ripple\.mjs['"]?\s+reinstate\b/;
// Fields of a tool server's input that say where a message goes (not what it says).
const PLACE_FIELD = /^(?:channel|chat|to|recipients?|page|document|doc|file|post|database|spreadsheet|sheet|conversation|room|space|issue|pull|ticket|card|list|board|project|number)(?:_?(?:id|key|number|name))?$/i;
// Origins: a world source (#i: not yet a fact), a helper's brief or report (~i: not yet a decision), or a recorded name.
const K_WORLD = 3;
const MAX_GROUNDS = 24;
const MAX_MARKS = 6000;

// ---------- marks: the distinctive pieces of a text ----------

const fnv = text => {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
};
const key36 = text => fnv(text).toString(36);

// Names so common in code that two texts sharing one says nothing about where either came from.
const COMMON = new Set(`console.log console.error console.warn console.info json.stringify json.parse process.env process.exit
process.argv process.cwd module.exports object.keys object.values object.entries object.assign object.freeze array.isarray
array.from promise.all promise.resolve promise.reject math.max math.min math.floor math.ceil math.round math.abs math.random
date.now number.isfinite number.isinteger os.path os.environ sys.argv sys.exit path.join path.resolve path.dirname
path.basename res.json res.status req.body req.params req.query this.state window.location document.queryselector
document.getelementbyid jest.fn vi.fn expect.any assert.equal assert.ok assert.deepequal assert.strictequal
toString forEach readFileSync writeFileSync existsSync mkdirSync useState useEffect useRef useMemo useCallback
addEventListener removeEventListener querySelector querySelectorAll getElementById setTimeout clearTimeout setInterval
clearInterval toLowerCase toUpperCase startsWith endsWith hasOwnProperty isArray parseInt parseFloat toFixed innerHTML
textContent className onClick onChange preventDefault stopPropagation getItem setItem findIndex flatMap fromEntries
padStart padEnd replaceAll toISOString getTime toJSON __dirname __filename __init__ __name__ __main__ beforeEach
afterEach beforeAll afterAll toBe toEqual toStrictEqual toHaveBeenCalled toHaveBeenCalledWith toThrow toMatchObject
toContain toHaveLength mockResolvedValue mockReturnValue assertEqual assertTrue isinstance
TODO FIXME NOTE README JSON HTTP HTTPS HTML UTF8 Content-Type Content-Length User-Agent Accept-Encoding Cache-Control
GitHub GitLab JavaScript TypeScript PostgreSQL MongoDB MySQL GraphQL YouTube LinkedIn PayPal WordPress OpenAI ChatGPT
iPhone iPad macOS NodeJS DevOps DynamoDB BigQuery OAuth PowerShell VSCode DeepMind HuggingFace FastAPI NextJS PyPI
BitBucket HubSpot SendGrid MailChimp DocuSign QuickBooks SalesForce WebSocket WebAssembly IntelliJ CloudWatch`
  .split(/\s+/).filter(Boolean));
const STOPWORDS = new Set(`the a an and or but if then of to in on at by for with from as is are was were be been being
this that these those it its into over under about than so such not no yes can could will would should may might must do
does did done has have had our your their his her them they we you me my us all any each every some more most other also
only just very per via when what which who how why where there here out up down`.split(/\s+/));

// A code name: snake_case, camelCase, ALL_CAPS, or letters with digits. A capitalised word with one
// capital letter at its end (a product name like "VendorX") is a word, not a code name.
const codeLike = t => t.length >= 4 && !/^[A-Z][a-z]+[A-Z]$/.test(t) && (/_/.test(t.slice(1, -1)) || /[a-z][A-Z]/.test(t) || /^[A-Z][A-Z0-9_]{3,}$/.test(t)
  || (/\d/.test(t) && /[A-Za-z]{2}/.test(t) && !/^\d/.test(t)));
const UNIT = Object.fromEntries([['ms', 'milliseconds millisecond ms'], ['s', 'seconds second secs sec s'], ['min', 'minutes minute mins min'],
  ['h', 'hours hour hrs hr h'], ['d', 'days day'], ['w', 'weeks week']].flatMap(([u, words]) => words.split(' ').map(w => [w, u])));
const MARKER = /^\s*(?:\/\/+|#+|\*+|-|>|\d+[.)]|--|;+|%)?\s*/;
const CODE = /[=;{}<>]|^\s*(import|export|const|let|var|function|class|def|return|if|for|while|from)\b/;
const isProse = line => {
  if (CODE.test(line)) return false;
  const words = line.match(/[A-Za-z][A-Za-z'-]*/g) ?? [];
  if (words.length < 6) return false;
  return words.join('').length / Math.max(1, line.replace(/\s+/g, '').length) >= 0.7;
};
// The prose in a line: the line itself, or a comment at its end.
const proseOf = line => {
  const whole = line.replace(MARKER, '');
  if (isProse(whole)) return whole;
  const tail = /\s(?:\/\/|#)\s+(.*)$/.exec(line)?.[1];
  return tail && isProse(tail) ? tail : null;
};

// The marks of each line of a text: what a change that copied from it would share with it.
export function marksByLine(text) {
  const lines = String(text).split(/\r?\n/);
  const out = lines.map(() => new Set());
  const words = [];
  lines.forEach((raw, n) => {
    const line = raw.length > 2000 ? raw.slice(0, 2000) : raw;
    const add = m => out[n].add(m);
    for (const [u] of line.matchAll(/\bhttps?:\/\/[^\s"'`<>()[\]{}]+/g)) {
      add(`u:${u.replace(/[.,;:!?]+$/, '').replace(/^https?:\/\//, '').replace(/\/$/, '').toLowerCase()}`);
    }
    for (const [num] of line.matchAll(/(?<![\w.#])\d{1,3}(?:[,_]\d{3})+(?![\w])|(?<![\w.#])\d{3,}(?![\w])/g)) add(`n:${num.replace(/[,_]/g, '')}`);
    for (const [ver] of line.matchAll(/(?<![\w.])v?\d+\.\d+\.\d+(?:-[\w.]+)?(?![\w.])/g)) add(`v:${ver.replace(/^v/, '')}`);
    for (const [dot] of line.matchAll(/(?<![\w$.-])[A-Za-z_$][\w$-]*(?:\.[A-Za-z_$][\w$-]*)+/g)) {
      const d = dot.toLowerCase();
      if (d.length >= 6 && !COMMON.has(d) && !/^(e\.g|i\.e|etc)\b/.test(d)) add(`d:${d}`);
    }
    for (const [id] of line.matchAll(/[A-Za-z_$][\w$]*/g)) if (codeLike(id) && !COMMON.has(id)) add(`i:${id}`);
    for (const m of line.matchAll(/(?<![\w])(["'`])((?:(?!\1)[^\n\\]|\\.){5,100})\1(?![\w])/g)) {
      const q = m[2].trim().replace(/\s+/g, ' ');
      if (q.length >= 5 && /[^a-z0-9]/.test(q) && !COMMON.has(q)) add(`q:${q}`);
    }
    for (const [flag] of line.matchAll(/(?<![\w-])--[a-z][a-z0-9-]{2,}/g)) add(`f:${flag}`);
    for (const [h] of line.matchAll(/\b[A-Z][A-Za-z0-9]*(?:-[A-Z][A-Za-z0-9]*)+\b/g)) if (!COMMON.has(h)) add(`h:${h}`);
    // Amounts worked out from a value: a duration, a time of day, an estimate. A number of one or two
    // digits says nothing alone, but with a unit it is often the sum done on another value ("600 a
    // minute" -> "about 50 minutes" -> "in by 03:00 UTC"). These link like any mark; a line that shares
    // nothing else with what it came from is a weak match (listed, never a reason to stop a commit).
    for (const m of line.matchAll(/(?<![\w.:])(\d{1,2}(?:\.\d+)?)\s?(milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|hours?|hrs?|h|days?|weeks?)(?![\w])/gi)) add(`a:${Number(m[1])} ${UNIT[m[2].toLowerCase()]}`);
    for (const m of line.matchAll(/(?:\b(?:about|around|roughly|approximately|nearly|almost)\s+|~\s?)(\d{1,2}(?:\.\d+)?)(?![\w.:])/gi)) add(`a:~${Number(m[1])}`);
    for (const m of line.matchAll(/(?<![\w:.])([01]?\d|2[0-3]):([0-5]\d)(?![\w:])/g)) add(`t:${m[1].padStart(2, '0')}:${m[2]}`);
    const prose = proseOf(line);
    const tail = prose !== null && prose !== line.replace(MARKER, '');
    if (tail) words.push(null);
    if (prose) for (const w of prose.toLowerCase().match(/[a-z0-9]+/g) ?? []) words.push([w, n]);
    if (!prose || tail) words.push(null);
  });
  // Runs of prose: winnowed 5-word shingles (Schleimer, Wilkerson and Aiken, SIGMOD 2003). Two texts
  // that share a run of 8 or more words share at least one of these marks.
  const K = 5;
  const W = 4;
  let run = [];
  const flush = () => {
    if (run.length >= K) {
      const hashes = [];
      for (let i = 0; i + K <= run.length; i += 1) {
        const gram = run.slice(i, i + K).map(([w]) => w);
        const content = gram.filter(w => w.length >= 4 && !STOPWORDS.has(w)).length;
        const joined = gram.join(' ');
        hashes.push(content >= 2 ? { h: fnv(joined), n: run[i][1], key: key36(`w ${joined}`) } : null);
      }
      const windows = Math.max(1, hashes.length - W + 1);
      for (let i = 0; i < windows; i += 1) {
        let best = null;
        for (let j = i; j < Math.min(i + W, hashes.length); j += 1) if (hashes[j] && (!best || hashes[j].h <= best.h)) best = hashes[j];
        if (best) out[best.n].add(`w:${best.key}`);
      }
    }
    run = [];
  };
  for (const item of words) { if (item) run.push(item); else flush(); }
  flush();
  return out;
}
const union = sets => { const all = new Set(); for (const s of sets) for (const m of s) all.add(m); return all; };
const PREFIX = /^(?:(?:[A-Za-z]:)?[^\s:]+:\d+[:-]|\s*\d+(?:\t|→|:\s|\s\|\s?))/;
const lineText = raw => String(raw).replace(PREFIX, '').trim().replace(/\s+/g, ' ');
// The key under which a written line is found again in a later read; short or empty lines have none.
export const lineKey = raw => {
  const text = lineText(raw);
  return text.length >= 8 && /[A-Za-z0-9]{3}/.test(text) ? key36(text) : null;
};

// The text a tool brought back, whatever shape its response has.
const SKIP = new Set(['originalFile', 'structuredPatch', 'usage', 'filePath', 'type', 'prompt']);
export function textOf(value, budget = 300_000) {
  const parts = [];
  let left = budget;
  const walk = v => {
    if (left <= 0 || v == null) return;
    if (typeof v === 'string') { const s = v.slice(0, left); parts.push(s); left -= s.length; return; }
    if (Array.isArray(v)) { for (const x of v) walk(x); return; }
    if (typeof v === 'object') for (const [k, x] of Object.entries(v)) if (!SKIP.has(k)) walk(x);
  };
  walk(value);
  return parts.join('\n');
}

// ---------- the record ----------

const recordFile = dir => join(dir, 'record.notes');
const linesFile = dir => join(dir, 'lines.jsonl');
const outsideFile = dir => join(dir, 'outside.txt');   // files outside the repository the agent changed
const idPart = text => String(text).replace(/[^\w-]/g, '_').slice(0, 80);
const sessionFile = (dir, sid) => join(dir, 'sessions', `${idPart(sid)}.jsonl`);
const pendingFile = (dir, sid, id, slot = 'pending') => join(dir, 'sessions', `${idPart(sid)}.${idPart(id)}.${slot}.json`);

function readRecord(dir) {
  const path = recordFile(dir);
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const meta = [];
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.startsWith('#= ')) continue;
    try { meta.push(JSON.parse(raw.slice(3))); } catch { /* a damaged line counts as missing */ }
  }
  return { dir, path, text: text === '' || text.endsWith('\n') ? text : `${text}\n`, notes: parseNotes(text), meta };
}

// A line held up as still carrying what was marked wrong that is right as it is: the same number meaning
// something else, or a value that is right for its own reason. Kept, it no longer counts and holds up no
// commit or push, whoever can or cannot approve one; the reason is kept and shown by whatif. A later
// change to the line is checked again.
async function keepLine(dir, spec, reason) {
  return withLock(recordFile(dir), async () => {
    const m = /^(.+):(\d+)$/.exec(spec);
    if (!m) throw new NoteError(`Give the line as PATH:LINE, the way the check lists it (not "${spec}").`);
    const { items } = await openWork({ dir });
    const rows = items.flatMap(item => [...item.hot, ...item.stale].map(h => ({ item, h })));
    const path = m[1].split('\\').join('/');
    const full = canon(resolve(m[1]));
    const hits = rows.filter(({ item, h }) => h.n === Number(m[2]) && (item.meta.show === path || canon(item.meta.path) === full));
    const list = rows.map(({ item, h }) => `  ${item.meta.show}:${h.n}  ${clip(h.text.trim(), 80)}`);
    if (!hits.length) throw new NoteError(`No line at ${spec} is held as carrying what was marked wrong. ${list.length ? `These are:\n${[...new Set(list)].join('\n')}` : 'None is.'}`);
    const record = readRecord(dir);
    const batch = new Batch(stateOf(record));
    batch.meta({ kept: [...new Set(hits.map(({ item, h }) => keepKey(item.node, h.text)))], why: clip(reason, 200), facts: [...new Set(hits.flatMap(({ item }) => item.bad))] });
    save(record, batch);
    const { item, h } = hits[0];
    return `Kept as it is: ${item.meta.show}:${h.n}  ${clip(h.text.trim(), 80)}\nbecause ${clip(reason, 200)}. It no longer holds up a commit or push; a later change to it is checked again.`;
  });
}

function stateOf(record) {
  const facts = new Map();
  const decides = new Map();
  for (const note of record.notes) {
    if (note.kind === 'fact') facts.set(note.name, { text: note.text, caveats: note.caveats.map(c => c.name), wrong: false, why: null, at: null });
    else if (note.kind === 'wrong') Object.assign(facts.get(note.name), { wrong: true, why: note.text });
    else if (note.kind === 'back') Object.assign(facts.get(note.name), { wrong: false, why: null });
    else if (note.kind === 'decide' && !decides.has(note.name)) decides.set(note.name, note);
  }
  const nodes = new Map();      // decision -> what it is (kind, path, lines, links, ...)
  const factMeta = new Map();   // source fact -> its kind and identity
  const ownOf = new Map();      // own-content fact -> its decision
  const commitOf = new Map();   // commit sha -> its decision
  const marked = new Map();     // fact -> when it was marked wrong
  const valuesOf = new Map();   // fact -> the values of it that were marked wrong (null: all of it)
  const handled = new Map();    // message sent -> marked handled: why, when, and for which facts marked wrong
  const kept = new Map();       // line held up as carrying it -> kept as it is: why, when, and for which facts
  const folded = new Map();     // decision whose decide lines were folded -> what it rested on then
  const nodeAt = new Map();     // decision -> where its notes sit in the record (the order things happened)
  const markAt = new Map();     // fact -> where it was last marked wrong
  record.meta.forEach((m, i) => {
    if (m.node) { nodes.set(m.node, m); nodeAt.set(m.node, i); if (m.own) ownOf.set(m.own, m.node); if (m.sha) commitOf.set(m.sha, m.node); }
    if (m.fact) factMeta.set(m.fact, m);
    if (m.marked) for (const f of m.marked) { marked.set(f, m.at); markAt.set(f, i); valuesOf.set(f, m.values ?? null); }
    if (m.handled) for (const n of m.handled) handled.set(n, { why: m.why ?? '', at: m.at, facts: m.facts ?? [] });
    if (m.kept) for (const k of m.kept) kept.set(k, { why: m.why ?? '', at: m.at, facts: m.facts ?? [] });
    if (m.folded) for (const [n, g] of Object.entries(m.folded)) folded.set(n, g);
  });
  const used = [...facts.keys(), ...decides.keys(), ...folded.keys(), ...nodes.keys()];
  const next = prefix => 1 + Math.max(0, ...used.filter(n => n.startsWith(`${prefix}_`)).map(n => Number(n.slice(prefix.length + 1))));
  return { facts, decides, nodes, factMeta, ownOf, commitOf, marked, valuesOf, handled, kept, folded, nodeAt, markAt, next };
}

class Batch {
  constructor(state) { this.state = state; this.lines = []; this.counters = {}; this.made = new Set(); }
  name(prefix) {
    this.counters[prefix] ??= this.state.next(prefix);
    const name = `${prefix}_${this.counters[prefix]++}`;
    this.made.add(name);
    return name;
  }
  fact(prefix, text, outside = false) {
    const name = this.name(prefix);
    this.lines.push(`fact ${name}: ${safe(text)}${outside ? ` (caveat outside: ${OUTSIDE})` : ''}`);
    return name;
  }
  // A decision cannot rest on a fact marked wrong (the runtime refuses it). What a later change took from
  // one stays in its links, where the trace follows it; its decision rests on the rest. A folded decision
  // stands for what it rested on, and a name the record does not hold is left out.
  decide(prefix, grounds, text) {
    const name = this.name(prefix);
    const known = g => this.made.has(g) || this.state.facts.has(g) || this.state.decides.has(g);
    const kept = [...new Set(grounds.flatMap(g => resolveGround(this.state, g)))].filter(g => known(g) && !this.state.facts.get(g)?.wrong);
    this.lines.push(`decide ${name} because ${kept.join(', ')}: ${safe(text)}`);
    return name;
  }
  meta(entry) { this.lines.push(`#= ${JSON.stringify({ ...entry, at: now() })}`); }
}

// Appends a batch only if the whole record still compiles with it. A record about to hold more decide
// lines than foldAt() is folded first.
function save(record, batch) {
  if (!batch.lines.length) return;
  let notes = parseNotes(`${record.text}${batch.lines.join('\n')}\n`);
  if (notes.filter(n => n.kind === 'decide').length > foldAt()) {
    try {
      batch.lines = fold(record, Math.floor(foldAt() / 2), batch.lines);
      notes = null;
    } catch (error) {
      // Not folded: the record takes new decisions as before, up to the runtime's limit.
      try { appendFileSync(join(record.dir, 'errors.log'), `${now()} fold: ${String(error.stack ?? error).slice(0, 600)}\n`); } catch { /* nowhere to note it */ }
    }
  }
  const text = `${batch.lines.join('\n')}\n`;
  compile(notes ?? parseNotes(record.text + text));
  appendFileSync(record.path, text);
  record.text += text;
}

// ---------- folding old decisions ----------

// One record holds at most 1024 decide lines: the runtime's limit on declared history. Before a save
// would pass foldAt() of them, the oldest decisions are folded until half remain. A folded decision's
// decide lines leave the record and a meta line keeps what it rested on; the record as it was is kept
// beside it (record-1.notes, record-2.notes, ...). A decision that rested on a folded one rests on what
// that one rested on instead. Every fact, mark, message, link and change's meta stays, in its order, so
// ripple's own reading of a folded decision (what a mark reopens, what came after it, what a change
// rests on) gives what the replay gave. RIPPLE_FOLD_AT sets the threshold (tests use a small one).
const foldAt = () => Math.max(4, Math.floor(Number(process.env.RIPPLE_FOLD_AT)) || 900);
const decideLine = (note, grounds) => `decide ${note.name}${note.instead ? ' instead' : ''} because ${grounds.join(', ')}${note.keeping.length ? ` keeping ${note.keeping.join(', ')}` : ''}: ${note.text}`;

// Folds the record on disk and in `record`, and returns `extra` (lines about to be saved) rewritten to match.
function fold(record, keep, extra) {
  const own = record.text === '' ? [] : record.text.replace(/\n$/, '').split('\n');
  const lines = [...own, ...extra];
  const notes = lines.map(raw => parseLine(raw));
  // The oldest decisions of the record itself, by their first decide line, until `keep` lines remain.
  const count = new Map();
  notes.slice(0, own.length).forEach(n => { if (n?.kind === 'decide') count.set(n.name, (count.get(n.name) ?? 0) + 1); });
  let left = notes.filter(n => n?.kind === 'decide').length;
  const folding = new Map();
  for (const [name, k] of count) {
    if (left <= keep) break;
    folding.set(name, new Set());
    left -= k;
  }
  if (!folding.size) return extra;
  for (const n of notes) if (n?.kind === 'decide' && folding.has(n.name)) for (const g of n.grounds) folding.get(n.name).add(g);
  const memo = new Map();
  const resolve = g => {
    if (!folding.has(g)) return [g];
    if (!memo.has(g)) { memo.set(g, []); memo.set(g, [...new Set([...folding.get(g)].flatMap(resolve))]); }
    return memo.get(g);
  };
  const n = 1 + Math.max(0, ...readdirSync(record.dir).map(f => /^record-(\d+)\.notes$/.exec(f)?.[1]).filter(Boolean).map(Number));
  const anchor = `fold_${n}`;
  let anchored = false;
  const facts = new Set();
  const wrong = new Set();
  const out = [];
  lines.forEach((raw, i) => {
    const note = notes[i];
    if (note?.kind === 'fact') facts.add(note.name);
    else if (note?.kind === 'wrong') wrong.add(note.name);
    else if (note?.kind === 'back') wrong.delete(note.name);
    if (note?.kind !== 'decide') return out.push(raw);
    if (folding.has(note.name)) return out.push(null);
    if (!note.grounds.some(g => folding.has(g))) return out.push(raw);
    // A fact marked wrong by now cannot be a ground (the runtime refuses it); the links still name it.
    let grounds = [...new Set(note.grounds.flatMap(resolve))].filter(g => !(facts.has(g) && wrong.has(g)));
    if (!grounds.length) { grounds = [anchor]; anchored = true; }
    return out.push(decideLine(note, grounds));
  });
  const head = [
    ...(anchored ? [`fact ${anchor}: older decisions ripple folded on ${now().slice(0, 10)}, kept in record-${n}.notes`] : []),
    `#= ${JSON.stringify({ folded: Object.fromEntries([...folding].map(([k, v]) => [k, [...v]])), archive: `record-${n}.notes`, at: now() })}`,
  ];
  const body = out.slice(0, own.length).filter(x => x !== null);
  const rest = out.slice(own.length).filter(x => x !== null);
  const text = `${[...head, ...body].join('\n')}\n`;
  compile(parseNotes(`${text}${rest.join('\n')}\n`));
  writeFileSync(join(record.dir, `record-${n}.notes`), record.text, { flag: 'wx' });
  writeFileSync(`${record.path}.tmp`, text);
  renameSync(`${record.path}.tmp`, record.path);
  Object.assign(record, readRecord(record.dir));
  return rest;
}

function withLock(path, fn) {
  const lock = `${path}.lock`;
  const until = Date.now() + 5000;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try { mkdirSync(lock); break; } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (Date.now() > until) { try { rmdirSync(lock); } catch { /* taken over */ } continue; }
      Atomics.wait(pause, 0, 0, 20);
    }
  }
  const done = () => { try { rmdirSync(lock); } catch { /* already gone */ } };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') return out.finally(done);
    done();
    return out;
  } catch (error) { done(); throw error; }
}

// Written lines, by key: [decision, file] in the order they were written.
function loadLines(dir, wanted) {
  const map = new Map();
  if (wanted?.size === 0) return map;
  const path = linesFile(dir);
  if (!existsSync(path)) return map;
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    if (!raw) continue;
    // For a read, skip unrelated keys in the format appendLines writes. Fall back to JSON
    // parsing for other spellings (whitespace, escaped keys, etc.).
    if (wanted) {
      const key = /^\["([a-z0-9]+)"/.exec(raw)?.[1];
      if (key && !wanted.has(key)) continue;
    }
    try {
      const [k, node, file] = JSON.parse(raw);
      if (!wanted || wanted.has(k)) push(map, k, [node, file]);
    } catch { /* skip */ }
  }
  return map;
}
const appendLines = (dir, entries) => { if (entries.length) appendFileSync(linesFile(dir), entries.map(e => `${JSON.stringify(e)}\n`).join('')); };

// Called under the record lock. A node's index is its position among non-update rows. Older
// rows include a redundant "i" field. Replay has always used position, so appending a source
// or helper message needs no read of the session, even when old and new rows are mixed.
function appendNode(dir, sid, node) {
  appendFileSync(sessionFile(dir, sid), `${JSON.stringify(node)}\n`);
}

function loadSession(dir, sid) {
  const file = sessionFile(dir, sid);
  const nodes = [];
  if (existsSync(file)) {
    for (const raw of readFileSync(file, 'utf8').split('\n')) {
      if (!raw) continue;
      let e;
      try { e = JSON.parse(raw); } catch { continue; }
      if ('u' in e) { if (nodes[e.u]) Object.assign(nodes[e.u], e.set); continue; }
      nodes.push(e);
    }
  }
  for (const n of nodes) n.has = Array.isArray(n.marks) ? new Set(n.marks) : new Map(Object.entries(n.marks ?? {}));
  return {
    sid,
    nodes,
    update(i, set) { Object.assign(nodes[i], set); appendFileSync(file, `${JSON.stringify({ u: i, set })}\n`); },
  };
}

const writePending = (dir, sid, id, value, slot = 'pending') => { if (id) writeFileSync(pendingFile(dir, sid, id, slot), JSON.stringify(value)); };
function takePending(dir, sid, id, slot = 'pending') {
  if (!id) return null;
  const path = pendingFile(dir, sid, id, slot);
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } finally { try { unlinkSync(path); } catch { /* gone */ } }
}

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const git = (args, cwd) => { try { return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 << 20 }); } catch { return ''; } };
// The top folder of the repository holding cwd (or cwd itself), read from the repository's files when
// they are ordinary: a hook needs it on every event, and each git process is slow on Windows.
const rootOf = cwd => {
  const found = findRepository(cwd || process.cwd());
  return canon(found ? found.top : (found === undefined && git(['rev-parse', '--show-toplevel'], cwd).trim()) || cwd || process.cwd());
};
// Path rules for a path as written: Windows rules for C:\ or \\server paths, wherever this runs.
const rulesOf = p => (/^([A-Za-z]:[\\/]|\\\\)/.test(String(p)) ? path.win32 : path);
// The path from dir to p when p is in dir, else null. Windows paths compare without regard to case.
export function inside(p, dir, rules = rulesOf(p)) {
  const rel = rules.relative(dir, p);
  return !rel.startsWith('..') && !rules.isAbsolute(rel) ? rel : null;
}
// A path as the agent is shown it: from the repository top, or from ~, with forward slashes.
export function display(p, root, home = homedir(), rules = rulesOf(p)) {
  const slash = x => x.split(rules.sep).join('/');
  const rel = inside(p, root, rules);
  if (rel !== null) return rel === '' ? '.' : slash(rel);
  const h = inside(p, home, rules);
  return h ? `~/${slash(h)}` : slash(p);
}
const targetOf = input => {
  const ti = input.tool_input ?? {};
  const p = ti.file_path ?? ti.notebook_path ?? ti.path;
  return p ? canon(resolve(input.cwd ?? process.cwd(), String(p))) : null;
};

// ---------- linking: which earlier outputs a new text took its marks from ----------

// The nodes a text made at position i by an agent could have seen.
function scopeOf(session, agent, i, node = null) {
  const nodes = session.nodes;
  const out = [];
  if (node?.kind === 'report') {
    const brief = nodes.findLastIndex((n, j) => j < i && n.kind === 'brief' && n.tu === node.tu);
    for (let j = Math.max(0, brief); j < i; j += 1) if ((nodes[j].agent ?? '') !== (node.agent ?? '') || j === brief) out.push(j);
    return out;
  }
  const reported = new Set(nodes.slice(0, i).filter(n => n.kind === 'report').map(n => n.tu));
  for (let j = 0; j < i; j += 1) {
    const n = nodes[j];
    if ((n.agent ?? '') === agent) out.push(j);
    else if (agent && n.kind === 'brief' && !reported.has(n.tu)) out.push(j);
  }
  return out;
}

const originsAt = (session, j, mark) => {
  const n = session.nodes[j];
  if (n.has instanceof Set) return n.has.has(mark) ? [n.derived ?? `~${j}`] : null;
  const o = n.has.get(mark);
  return o ? o.map(x => (x === '#' ? `#${j}` : x)) : null;
};

// For each new mark: every world source in scope holding it (unless more than K_WORLD do, when it
// says nothing), and the latest thing an agent made that holds it.
export function link(session, marks, scope) {
  const grounds = new Map();
  const unsourced = [];
  const common = [];
  for (const mark of marks) {
    const world = new Set();
    let made = null;
    for (const j of scope) {
      const origins = originsAt(session, j, mark);
      if (!origins) continue;
      const w = origins.filter(o => o.startsWith('#'));
      for (const o of w) world.add(o);
      const m = origins.filter(o => !o.startsWith('#'));
      if (m.length) made = m;
    }
    if (!world.size && !made) { unsourced.push(mark); continue; }
    if (world.size > K_WORLD) { common.push(mark); continue; }
    for (const o of [...world, ...(made ?? [])]) push(grounds, o, mark);
  }
  return { grounds, unsourced, common };
}

// A world source becomes a fact, and a helper's brief or report a decision, the first time something rests on it.
function materialize(origin, c) {
  if (!origin.startsWith('#') && !origin.startsWith('~')) return origin;
  const i = Number(origin.slice(1));
  const node = c.session.nodes[i];
  if (origin.startsWith('#')) {
    if (node.fact) return node.fact;
    const name = c.batch.fact('s', node.desc, node.outside);
    c.batch.meta({ fact: name, kind: node.kind, id: node.id, session: c.session.sid, agent: node.agent ?? '' });
    node.fact = name;
    c.updates.push([i, { fact: name }]);
    return name;
  }
  if (node.derived) return node.derived;
  const lk = link(c.session, node.has, scopeOf(c.session, node.agent ?? '', i, node));
  const grounds = groundsOf(lk, c);
  const own = c.batch.fact('o', `what ${node.kind === 'brief' ? 'the agent itself wrote in its' : 'the helper agent itself wrote in its'} ${node.desc}`);
  const name = c.batch.decide('d', [own, ...grounds.keys()], node.desc);
  c.batch.meta({ node: name, own, kind: node.kind, show: node.desc, session: c.session.sid, agent: node.agent ?? '', links: linksOf(grounds), unsourced: lk.unsourced.length, text: String(node.text ?? '').slice(0, 8000) });
  node.derived = name;
  c.updates.push([i, { derived: name }]);
  return name;
}
function groundsOf(lk, c) {
  const grounds = new Map();
  const ranked = [...lk.grounds].sort((a, b) => b[1].length - a[1].length).slice(0, MAX_GROUNDS);
  for (const [origin, marks] of ranked) {
    const name = materialize(origin, c);
    if (!grounds.has(name)) grounds.set(name, []);
    grounds.get(name).push(...marks);
  }
  return grounds;
}
// What each ground gave, marks of words last: kept whole, so a later question about one value can follow it.
const linksOf = grounds => Object.fromEntries([...grounds].map(([g, ms]) => [g, [...new Set(ms)].sort((x, y) => x.startsWith('w:') - y.startsWith('w:')).slice(0, 64)]));
const commit = (c, record) => {
  save(record, c.batch);
  for (const [i, set] of c.updates) c.session.update(i, set);
};

// ---------- recording ----------

// What a tool brought in: per mark, the recorded changes whose lines it showed, or the source itself.
function addSource(ctx, sid, src) {
  const byLine = marksByLine(src.text);
  const lines = String(src.text).split(/\r?\n/);
  const keyed = [];
  const wanted = new Set();
  let count = 0;
  byLine.forEach((set, n) => {
    if (!set.size || count > MAX_MARKS) return;
    count += set.size;
    const k = lineKey(lines[n]);
    keyed.push([n, k]);
    if (k) wanted.add(k);
  });
  const lm = loadLines(ctx.dir, wanted);
  const marks = {};
  for (const [n, k] of keyed) {
    let entries = k ? lm.get(k) ?? [] : [];
    const at = /^((?:[A-Za-z]:)?[^\s:]+):\d+[:-]/.exec(lines[n])?.[1];
    const file = src.path ?? (at ? canon(resolve(src.cwd ?? process.cwd(), at)) : null);
    if (file) entries = entries.filter(([, p]) => p === file);
    const origins = entries.length ? [entries[entries.length - 1][0]] : ['#'];
    for (const m of byLine[n]) {
      const was = marks[m] ?? [];
      for (const o of origins) if (!was.includes(o)) was.push(o);
      marks[m] = was;
    }
  }
  appendNode(ctx.dir, sid, { kind: src.kind, desc: src.desc, id: src.id, outside: Boolean(src.outside), agent: src.agent ?? '', marks, at: now() });
  return null;
}

// A source marked wrong before, met again.
async function lesson(ctx, src) {
  const path = recordFile(ctx.dir);
  if (!src.id || !existsSync(path) || !readFileSync(path, 'utf8').includes('\nwrong ')) return null;
  const state = stateOf(readRecord(ctx.dir));
  const hit = [...state.factMeta].find(([name, m]) => m.id === src.id && state.facts.get(name)?.wrong);
  if (!hit) return null;
  const [name] = hit;
  const open = (await openItems(ctx)).filter(item => item.bad.includes(name));
  const lines = open.reduce((n, item) => n + item.hot.length + item.stale.length, 0);
  const v = state.valuesOf.get(name);
  return `Ripple: you marked this source wrong (${name}, ${state.marked.get(name)?.slice(0, 10) ?? 'earlier'}): "${state.facts.get(name).why}". Do not rely on it without checking it again.${lines ? ` ${plural(lines, 'line')} in your files still ${lines === 1 ? 'carries' : 'carry'} what was marked wrong: node ${shellPath(SCRIPT)} whatif ${shellPath(ctx.dir)} ${name}${v ? ` ${v.map(x => x.slice(2)).join(' ')}` : ''}` : ''}`;
}

// When the user's message names a number (or an address) that a recorded outside source holds, and lines
// in the files carry it, the agent is told so: a user correcting a value is when the record matters most.
async function promptHint(ctx, prompt) {
  const wanted = [...union(marksByLine(prompt))].filter(m => m.startsWith('n:') || m.startsWith('u:')).slice(0, 12);
  const dir = join(ctx.dir, 'sessions');
  if (!wanted.length || !existsSync(recordFile(ctx.dir)) || !existsSync(dir)) return null;
  const state = stateOf(readRecord(ctx.dir));
  const byId = new Map();
  for (const [name, m] of state.factMeta) {
    const f = state.facts.get(name);
    if (f && !f.wrong && f.caveats.includes('outside') && m.id) byId.set(m.id, name);
  }
  if (!byId.size) return null;
  // Which of those sources hold each number or address in the message.
  const holders = new Map();
  for (const file of readdirSync(dir).filter(f => f.endsWith('.jsonl'))) {
    for (const raw of readFileSync(join(dir, file), 'utf8').split('\n')) {
      let e;
      try { e = JSON.parse(raw); } catch { continue; }
      const name = e && byId.get(e.id);
      if (!name || !e.marks || Array.isArray(e.marks)) continue;
      for (const m of wanted) if (m in e.marks && !(holders.get(m) ?? []).includes(name)) push(holders, m, name);
    }
  }
  const rows = [];
  for (const [m, names] of [...holders].slice(0, 4)) {
    const targets = names.slice(0, 3);
    const a = await analyse(ctx.dir, targets.map(x => `wrong ${x}: what if\n`).join(''));
    const { carry } = carriers(a, targets, m.startsWith('n:') ? [m] : null, reader());
    const lines = [...carry.values()].reduce((n, c) => n + c.live.filter(l => !l.import).length, 0);
    if (lines) rows.push({ m, targets, lines });
  }
  if (!rows.length) return null;
  const arg = r => `${r.targets.join(',')}${r.m.startsWith('n:') ? ` ${r.m.slice(2)}` : ''}`;
  const from = r => r.targets.map(x => `${x} (${clip(state.facts.get(x).text, 110)})`).join(' and ');
  return [`Ripple: ${rows.length === 1 ? 'this message names something' : 'this message names things'} your files took from what an outside source said:`,
    ...rows.map(r => `  ${r.m.startsWith('n:') ? r.m.slice(2) : 'the address'} from ${from(r)}: ${plural(r.lines, 'line')} in your files ${r.lines === 1 ? 'carries' : 'carry'} it`),
    `If the user is saying it is wrong: node ${shellPath(SCRIPT)} whatif ${shellPath(ctx.dir)} ${arg(rows[0])} lists every line, commit and message that carries it, and node ${shellPath(SCRIPT)} withdraw ${shellPath(ctx.dir)} ${arg(rows[0])} because "<why>" marks it, so that a commit or push still carrying it is checked.`].join('\n');
}

function describeSource(input, root) {
  const tool = input.tool_name ?? '';
  const ti = input.tool_input ?? {};
  const sid = short(input.session_id ?? '?');
  const by = input.agent_id ? ` by helper agent ${short(input.agent_id)}` : '';
  if (tool === 'WebFetch') return { kind: 'page', desc: `page ${ti.url ?? '?'} fetched in session ${sid}${by}`, id: `url:${ti.url}`, outside: true };
  if (tool === 'WebSearch') return { kind: 'search', desc: `web search "${clip(ti.query ?? '?', 80)}" in session ${sid}${by}`, id: `search:${ti.query}`, outside: true };
  if (tool.startsWith('mcp__')) return { kind: 'tool', desc: `${tool} result in session ${sid}${by}`, id: `mcp:${tool}:${clip(JSON.stringify(ti), 160)}`, outside: true };
  const path = targetOf(input);
  if (path) {
    const rel = relative(root, path);
    const outside = rel.startsWith('..') || isAbsolute(rel) || /[\\/](node_modules|site-packages|vendor|\.cargo[\\/]registry)[\\/]/.test(path);
    return { kind: 'read', desc: `${display(path, root)} as read in session ${sid}${by}`, id: `file:${path}`, outside, path: tool === 'Read' || tool === 'NotebookRead' ? path : null };
  }
  if (tool === 'Grep' || tool === 'Glob') return { kind: 'read', desc: `${tool} "${clip(ti.pattern ?? '?', 60)}" in session ${sid}${by}`, id: `${tool}:${ti.pattern}`, outside: false };
  return { kind: 'tool', desc: `${tool} result in session ${sid}${by}`, id: `tool:${tool}`, outside: false };
}

// A passing receipt covers one program. Keep the initial content hashes of
// other edited programs per session and worktree, including deletion-only
// edits that produce no new marks in the source record. Null means absent.
const caveatFile = path => process.env.CAVEAT_RIPPLE_RECEIPT && /\.(cav|scenarios\.json)$/.test(path);
const digest = text => text === null ? null : createHash('sha256').update(text).digest('hex');
const changesFile = (ctx, sid, root) => join(ctx.dir, 'sessions', digest(JSON.stringify([sid, root])) + '.coverage.json');
function rememberEdit(ctx, sid, root, path, before, after) {
  if (!sid || sid === 'unknown' || before === after || !within(path, root)) return;
  const file = changesFile(ctx, sid, root);
  const data = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { edits: {} };
  const sibling = path.replace(/\.scenarios\.json$/, '.cav');
  if (sibling !== path && !existsSync(sibling) && !Object.hasOwn(data.edits, sibling)) return;
  if (Object.hasOwn(data.edits, path)) {
    if (data.edits[path] !== digest(after)) return;
    delete data.edits[path];
  } else if (Object.keys(data.edits).length < 96) data.edits[path] = digest(before);
  else data.overflow = true;
  writeFileSync(file, JSON.stringify(data));
}

export function uncoveredEdits(ctx, sid, start, program) {
  const root = rootOf(start);
  const file = changesFile(ctx, sid, root);
  if (!existsSync(file)) return null;
  return withLock(recordFile(ctx.dir), () => {
    const { edits, overflow } = JSON.parse(readFileSync(file, 'utf8'));
    if (overflow) return 'More than 96 Caveat inputs changed. Review files outside this single-program receipt separately.';
    const covered = [canon(program), canon(program.slice(0, -4) + '.scenarios.json')];
    const other = [];
    let remaining = 4 << 20;
    for (const [file, before] of Object.entries(edits)) {
      if (covered.includes(file) || !within(file, root)) continue;
      const sibling = file.replace(/\.scenarios\.json$/, '.cav');
      if (sibling !== file && !existsSync(sibling) && !Object.hasOwn(edits, sibling)) continue;
      if (!existsSync(file) && before === null) continue;
      const st = statOf(file);
      if (st && st.size <= BIG && st.size <= remaining && within(canon(file), root)) {
        remaining -= st.size;
        if (digest(readFileSync(file)) === before) continue;
      }
      other.push(clip(display(file, root), 128));
    }
    if (!other.length) return null;
    return `This receipt covers only ${JSON.stringify(clip(display(program, root), 128))} and its suite. Check edited inputs separately: ${JSON.stringify(other.slice(0, 5))}${other.length > 5 ? ' and others' : ''}.`;
  });
}

// A file change made with a file tool.
function recordWrite(ctx, sid, agent, input) {
  const path = targetOf(input);
  if (!path || within(path, ctx.dir)) return null;
  const pending = takePending(ctx.dir, sid, input.tool_use_id);
  const after = existsSync(path) ? readFileSync(path, 'utf8') : '';
  let before = pending && pending.path === path ? pending.before : null;
  if (before === null) {
    const ti = input.tool_input ?? {};
    const original = input.tool_response?.originalFile;
    if (typeof original === 'string') before = original;
    else if (typeof ti.new_string === 'string' && typeof ti.old_string === 'string' && after.includes(ti.new_string)) before = after.replace(ti.new_string, ti.old_string);
    else before = '';
  }
  const root = rootOf(input.cwd);
  if (caveatFile(path)) rememberEdit(ctx, sid, root, path, pending?.present === false ? null : before, existsSync(path) ? after : null);
  return recordChange(ctx, sid, agent, { path, before, after, root, tool: input.tool_name, how: input.tool_name });
}

// A file change: its new marks, linked to what they came from. It also rests on the recorded changes
// whose lines it rewrote in the same file, and on those whose lines it copied whole from another file,
// so a value is followed through a reformat, an edit to part of a line, or a file copied by a command.
// A rewrite of lines resting on something marked wrong is most likely the fix, and does not rest on
// them (if it keeps the value, the checks still find it: it was made after the mark).
function recordChange(ctx, sid, agent, { path, before, after, root, tool, how, outside = false }) {
  const added = addedLines(before, after);
  if (!added.length) return null;
  const afterMarks = marksByLine(after);
  const beforeMarks = union(marksByLine(before));
  const fresh = new Set();
  for (const l of added) for (const m of afterMarks[l.n - 1] ?? []) if (!beforeMarks.has(m)) fresh.add(m);
  const show = display(path, root);
  const session = loadSession(ctx.dir, sid);
  const record = readRecord(ctx.dir);
  const c = { session, batch: new Batch(stateOf(record)), updates: [] };
  const lk = link(session, fresh, scopeOf(session, agent, session.nodes.length));
  const grounds = groundsOf(lk, c);
  const lm = loadLines(ctx.dir);
  const earlier = (text, same) => {
    const k = lineKey(text);
    const e = k ? (lm.get(k) ?? []).filter(([, p]) => (p === path) === same) : [];
    const d = e.length ? e[e.length - 1][0] : null;
    return d && (c.batch.state.decides.has(d) || c.batch.state.folded.has(d)) ? d : null;
  };
  for (const l of addedLines(after, before)) {
    const d = earlier(l.text, true);
    if (d && !grounds.has(d) && grounds.size < MAX_GROUNDS * 2 && !badUnder(c.batch.state, d).length) grounds.set(d, []);
  }
  for (const l of added) {
    const marks = [...(afterMarks[l.n - 1] ?? [])];
    const d = marks.length ? earlier(l.text, false) : null;
    if (!d || (!grounds.has(d) && grounds.size >= MAX_GROUNDS * 2)) continue;
    if (!grounds.has(d)) grounds.set(d, []);
    grounds.get(d).push(...marks);
  }
  const by = agent ? ` by helper agent ${short(agent)}` : '';
  const own = c.batch.fact('o', `${outside ? `what ${how} brought into ${show}` : `what the agent itself wrote in ${show} with ${how}`} in session ${short(sid)}${by}`, outside);
  const name = c.batch.decide('d', [own, ...grounds.keys()], `changed ${show} +${added.length} lines in session ${short(sid)}${by}`);
  c.batch.meta({ node: name, own, kind: 'write', path, show, session: sid, agent, tool, added: added.slice(0, 400).map(l => [l.n, l.text.slice(0, 300)]), links: linksOf(grounds), unsourced: lk.unsourced.slice(0, 20) });
  commit(c, record);
  appendNode(ctx.dir, sid, { kind: 'write', desc: `your change to ${show}`, agent, derived: name, marks: [...fresh], at: now() });
  appendLines(ctx.dir, added.map(l => [lineKey(l.text), name, path]).filter(e => e[0]));
  if (!within(path, root)) appendFileSync(outsideFile(ctx.dir), `${path}\n`);
  return name;
}

// ---------- changes made by shell commands ----------

// Commands whose file changes come from elsewhere (another branch, a stash, the remote), not from what
// the agent wrote: their changes are not recorded as the agent's.
const HISTORY = /\bgit\s+(checkout|switch|restore|reset|stash|pull|merge|rebase|cherry-pick|revert|am|apply|clone|fetch|worktree|submodule|bisect)\b/;
const GENERATED = /(^|[\\/])(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock|go\.sum)$|[\\/](node_modules|\.git)[\\/]/;
// A command made only of cd, git's own commands (git mv/rm aside) and programs that only read changes no
// file's content: no snapshot is taken, which saves two git calls (about 35 ms) per such command. A
// redirect or a command substitution anywhere in it means it may write, and so does any other program.
const CD = /^(cd|pushd|popd|Set-Location|sl|Push-Location|Pop-Location)$/i;
const READS = /^(ls|dir|cat|head|tail|grep|egrep|fgrep|rg|wc|pwd|echo|printf|which|where|type|file|stat|du|df|tree|date|whoami|hostname|uname|true|false|jq|diff|cmp|realpath|basename|dirname|nl|Get-ChildItem|gci|Get-Content|gc|Select-String|sls|Get-Location|gl|Get-Item|gi|Test-Path|Resolve-Path|Write-Output|Write-Host|Measure-Object|measure)$/i;
export const noEdits = (command, dialect = 'bash') => !/[>`]|\$\(|<\(/.test(command) && shellParts(command, dialect).every(w => {
  const program = basename(w[0].replace(/\\/g, '/')).replace(/\.exe$/i, '');
  return CD.test(program) || (program === 'git' && !['mv', 'rm'].includes(w[1])) || READS.test(program);
});
const KEEP = 256 << 10;
const BIG = 1 << 20;
const within = (p, dir) => inside(p, canon(dir)) !== null;
const statOf = path => { try { const st = statSync(path); return st.isFile() ? { size: st.size, mtime: st.mtimeMs } : null; } catch { return null; } };
const readText = path => { try { const b = readFileSync(path); return b.subarray(0, 8000).includes(0) ? null : b.toString('utf8'); } catch { return null; } };
// HEAD, and the files in the repository that differ from it or are new (not ignored), in one git call.
function dirtyIn(ctx, root) {
  let out;
  try { out = execFileSync('git', ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, maxBuffer: 16 << 20 }); } catch { return { head: '', paths: [] }; }
  const parts = out.split('\0');
  let head = '';
  const paths = [];
  const after = (e, n) => { let at = 0; for (let k = 0; k < n; k += 1) { const j = e.indexOf(' ', at); if (j < 0) return ''; at = j + 1; } return e.slice(at); };
  for (let i = 0; i < parts.length && paths.length < 500; i += 1) {
    const e = parts[i];
    if (e.startsWith('# branch.oid ')) { head = /^[0-9a-f]{40,64}$/.test(e.slice(13)) ? e.slice(13) : ''; continue; }
    const path = e[0] === '1' ? after(e, 8) : e[0] === '2' ? after(e, 9) : e[0] === 'u' ? after(e, 10) : e[0] === '?' ? e.slice(2) : '';
    if (e[0] === '2') i += 1;
    if (path) paths.push(canon(join(root, path)));
  }
  return { head, paths: paths.filter(p => !GENERATED.test(p) && !within(p, ctx.dir)) };
}
// Files outside the repository the agent wrote before (its memory notes, say), and those loaded at start.
function watchedFiles(ctx, root) {
  const out = new Set((ctx.load ?? []).map(f => canon(resolve(root, f))));
  const seen = existsSync(outsideFile(ctx.dir)) ? readFileSync(outsideFile(ctx.dir), 'utf8').split('\n').filter(Boolean) : [];
  for (const p of [...new Set(seen.reverse())].slice(0, 50)) out.add(p);
  return [...out].filter(p => !within(p, root) && !within(p, ctx.dir));
}
// Before a command runs: HEAD, and the files it could change whose content is not in HEAD.
function snapshot(ctx, root) {
  const { head, paths } = dirtyIn(ctx, root);
  const files = {};
  let budget = 4 << 20;
  for (const path of new Set([...paths, ...watchedFiles(ctx, root)])) {
    const st = statOf(path);
    if (!st) { files[path] = null; continue; }
    const text = st.size <= KEEP && st.size <= budget ? readText(path) : null;
    if (text !== null) budget -= st.size;
    files[path] = { ...st, text };
  }
  return { head, root, files };
}
// After it ran: each file it changed, recorded like a change made with a file tool.
function recordShell(ctx, sid, agent, input, snap) {
  const { root } = snap;
  const command = String(input.tool_input?.command ?? '');
  const now = dirtyIn(ctx, root);
  const { head } = now;
  const paths = new Set([...Object.keys(snap.files), ...now.paths]);
  if (snap.head && head && head !== snap.head) {
    for (const p of git(['diff', '--name-only', '-z', snap.head, head], root).split('\0').filter(Boolean)) paths.add(canon(join(root, p)));
  }
  const atHead = path => (snap.head && within(path, root) ? git(['show', `${snap.head}:${relative(root, path).split(/[\\/]/).join('/')}`], root) : '');
  const how = `a shell command \`${clip(command, 100)}\``;
  let n = 0;
  for (const path of paths) {
    if (n >= 50 || GENERATED.test(path) || within(path, ctx.dir)) continue;
    const was = snap.files[path];
    const st = statOf(path);
    if (!st && was !== null && caveatFile(path)) {
      rememberEdit(ctx, sid, root, path, was?.text ?? atHead(path), null);
    }
    if (!st || st.size > BIG) continue;
    if (was && was.text === null && was.size === st.size && was.mtime === st.mtime) continue;
    const after = readText(path);
    if (after === null) continue;
    const before = was === undefined ? atHead(path) : was === null ? '' : was.text ?? atHead(path);
    if (caveatFile(path)) {
      const created = was === null || (was === undefined && !before &&
        !(snap.head && git(['ls-tree', '-z', snap.head, '--', relative(root, path)], root)));
      rememberEdit(ctx, sid, root, path, created ? null : before, after);
    }
    if (before === after) continue;
    if (recordChange(ctx, sid, agent, { path, before, after, root, tool: how, how, outside: NETWORK.test(command) })) n += 1;
  }
  return n;
}

export function addedLines(before, after) {
  const count = new Map();
  for (const l of String(before).split(/\r?\n/)) { const t = l.trim(); if (t) count.set(t, (count.get(t) ?? 0) + 1); }
  const out = [];
  String(after).split(/\r?\n/).forEach((l, i) => {
    const t = l.trim();
    if (!t) return;
    const c = count.get(t) ?? 0;
    if (c > 0) count.set(t, c - 1); else out.push({ n: i + 1, text: l });
  });
  return out;
}

function parseDiff(text) {
  const out = [];
  let path = null;
  for (const line of String(text).split('\n')) {
    if (line.startsWith('+++ ')) { path = line.slice(4).replace(/^b\//, '').trim(); if (path === '/dev/null') path = null; continue; }
    if (line.startsWith('+') && path) out.push({ path, text: line.slice(1) });
  }
  return out;
}

// The recorded changes whose lines a diff adds; lines no recorded change wrote are counted.
function changesIn(dir, diffText, root) {
  const lm = loadLines(dir);
  const nodes = new Set();
  let unrecorded = 0;
  for (const l of parseDiff(diffText)) {
    const k = lineKey(l.text);
    if (!k) continue;
    const file = canon(resolve(root, l.path));
    const e = (lm.get(k) ?? []).filter(([, p]) => p === file);
    if (e.length) nodes.add(e[e.length - 1][0]); else unrecorded += 1;
  }
  return { nodes: [...nodes], unrecorded };
}

// ---------- where a message went ----------

// The words of a shell command with its quotes taken off, in parts: `&&`, `||`, `;`, `|`, `&` and new
// lines end a part, and a `#` starting a word starts a comment. Bash rules, or PowerShell's: there a
// backtick escapes, a quote is doubled inside quotes, `\` is a plain character, `& cmd` calls cmd, and
// @'...'@ or @"..."@ holds lines. Enough to read a command's arguments, not a shell.
export function shellParts(command, dialect = 'bash') {
  const s = String(command);
  const ps = dialect === 'powershell';
  const esc = ps ? '`' : '\\';
  const parts = [[]];
  let word = null;
  const add = x => { word = (word ?? '') + x; };
  const end = () => { if (word !== null) parts[parts.length - 1].push(word); word = null; };
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ps && ch === '@' && (s[i + 1] === "'" || s[i + 1] === '"') && /^\r?\n/.test(s.slice(i + 2, i + 4))) {
      const close = s.indexOf(`\n${s[i + 1]}@`, i + 2);
      add(s.slice(s.indexOf('\n', i) + 1, close < 0 ? s.length : close).replace(/\r$/, ''));
      i = close < 0 ? s.length : close + 2;
    } else if (ch === "'") {
      let j = i + 1;
      let w = '';
      for (; j < s.length; j += 1) {
        if (s[j] === "'") { if (ps && s[j + 1] === "'") { w += "'"; j += 1; continue; } break; }
        w += s[j];
      }
      add(w);
      i = j;
    } else if (ch === '"') {
      let j = i + 1;
      let w = '';
      for (; j < s.length; j += 1) {
        const c = s[j];
        if (c === '"') { if (ps && s[j + 1] === '"') { w += '"'; j += 1; continue; } break; }
        if (c === esc && j + 1 < s.length && (ps || '"\\$`'.includes(s[j + 1]))) { j += 1; w += s[j]; continue; }
        w += c;
      }
      add(w);
      i = j;
    } else if (ch === esc && i + 1 < s.length) {
      if (s[i + 1] !== '\n' && s[i + 1] !== '\r') add(s[i + 1]);
      else if (s[i + 1] === '\r' && s[i + 2] === '\n') i += 1;
      i += 1;
    } else if (ch === '#' && word === null) {
      const nl = s.indexOf('\n', i);
      i = nl < 0 ? s.length : nl - 1;
    } else if (/\s/.test(ch)) {
      end();
      if (ch === '\n') parts.push([]);
    } else if (ch === ';' || ch === '|' || (ch === '&' && s[i - 1] !== '>' && s[i + 1] !== '>')) {
      end();
      // PowerShell's `& cmd` calls cmd: the same part goes on.
      if (!(ps && ch === '&' && s[i + 1] !== '&')) parts.push([]);
      if (s[i + 1] === ch) i += 1;
    } else add(ch);
  }
  end();
  return parts.filter(p => p.length);
}

const repoOf = text => /([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(String(text))?.[1] ?? '';
// An issue, pull request or comment a GitHub address names.
function githubPlaces(url) {
  const u = String(url).trim();
  const web = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)(?:[/?][^#\s]*)?(?:#issuecomment-(\d+))?/i.exec(u);
  if (web) return [`github:${web[1]}|#${web[2]}`, ...(web[3] ? [`github:${web[1]}|comment:${web[3]}`] : [])];
  const api = /^(?:https?:\/\/api\.github\.com\/)?\/?repos\/([^/\s]+)\/([^/\s]+)\/(?:issues|pulls)\/(comments\/)?(\d+)/i.exec(u);
  if (!api) return [];
  const repo = /^[{:]/.test(api[1]) || /^[{:]/.test(api[2]) ? '' : `${api[1]}/${api[2]}`;
  return [`github:${repo}|${api[3] ? 'comment:' : '#'}${api[4]}`];
}

// Where a command or a tool server's tool sends something, as keys a later message to the same place
// shares: an issue or pull request (github:OWNER/REPO|#N, the repository left empty when the command
// does not name it), a comment (github:OWNER/REPO|comment:ID), a release, an address a command posts to
// (url:HOST/PATH), or a tool server's channel, chat, recipients or page (mcp:SERVER FIELD=VALUE ...).
export function placesIn(tool, input) {
  const out = new Set();
  if (SHELLS.has(tool)) {
    for (const part of shellParts(input?.command ?? '', dialectOf(tool))) {
      let w = part;
      while (w.length && /^\w+=/.test(w[0])) w = w.slice(1);
      const cmd = basename(String(w[0] ?? '').replace(/\\/g, '/')).replace(/\.exe$/i, '').toLowerCase();
      if (cmd === 'gh') {
        let repo = '';
        w.forEach((x, i) => {
          if (x === '-R' || x === '--repo') repo = repoOf(w[i + 1] ?? '');
          else if (x.startsWith('--repo=')) repo = repoOf(x.slice(7));
          else if (/^-R\S/.test(x)) repo = repoOf(x.slice(2));
        });
        const [group, verb] = [w[1], w[2]];
        if ((group === 'issue' || group === 'pr') && verb) {
          for (const x of w.slice(3)) {
            if (/^#?\d+$/.test(x)) { out.add(`github:${repo}|#${x.replace('#', '')}`); break; }
            const g = githubPlaces(x);
            if (g.length) { for (const k of g) out.add(k); break; }
          }
        } else if (group === 'release' && /^(create|edit|upload)$/.test(verb ?? '')) {
          const tag = w.slice(3).find(x => !x.startsWith('-'));
          if (tag) out.add(`github:${repo}|release:${tag}`);
        } else if (group === 'api') {
          for (const x of w.slice(2)) for (const k of githubPlaces(x)) out.add(k);
        }
      } else if (/^(invoke-restmethod|invoke-webrequest|irm|iwr)$/.test(cmd)) {
        const at = w.findIndex(x => /^-uri$/i.test(x));
        const url = at > 0 ? w[at + 1] : w.slice(1).find(x => /^https?:\/\//i.test(x));
        if (url) out.add(urlPlace(url));
      } else if (cmd === 'curl') {
        const VALUE = /^(-[dFHuoTXAebcw]|--(data|data-raw|data-binary|data-urlencode|json|form|form-string|header|user|output|upload-file|request|user-agent|referer|cookie|cookie-jar|write-out|max-time|connect-timeout|retry))$/;
        for (let i = 1; i < w.length; i += 1) {
          const x = w[i];
          if (x === '--url') { if (w[i + 1]) out.add(urlPlace(w[i + 1])); break; }
          if (VALUE.test(x)) { i += 1; continue; }
          if (/^https?:\/\//i.test(x)) { out.add(urlPlace(x)); break; }
        }
      }
    }
    return [...out];
  }
  if (!String(tool).startsWith('mcp__')) return [];
  const server = String(tool).split('__')[1] ?? '';
  const ti = input && typeof input === 'object' ? input : {};
  const number = ti.issue_number ?? ti.issueNumber ?? ti.pull_number ?? ti.pullNumber ?? ti.number;
  if (typeof ti.owner === 'string' && typeof ti.repo === 'string' && /^\d+$/.test(String(number ?? ''))) out.add(`github:${ti.owner}/${ti.repo}|#${number}`);
  else {
    const fields = Object.entries(ti).filter(([k, v]) => PLACE_FIELD.test(k) && v != null && v !== '' && (typeof v !== 'object' || Array.isArray(v)))
      .map(([k, v]) => `${k.toLowerCase().replace(/_?(id|key|number|name)$/, '').replace(/_/g, '').replace(/s$/, '').replace(/^recipient$/, 'to')}=${(Array.isArray(v) ? v : String(v).split(/[,;\s]+/)).map(x => String(x).trim().toLowerCase()).filter(Boolean).sort().join(',').slice(0, 160)}`)
      .sort();
    if (fields.length) out.add(`mcp:${server} ${fields.join(' ')}`);
  }
  return [...out];
}
const urlPlace = url => `url:${String(url).replace(/^https?:\/\//i, '').replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase()}`;

// Where a message landed, from what the tool answered: the address of the new comment, issue or pull
// request (gh prints it on a line of its own; the GitHub API and tool servers answer with its html_url).
export function placesOut(text) {
  const out = new Set();
  const s = String(text ?? '').trim();
  let json = null;
  if (/^[[{]/.test(s)) { try { json = JSON.parse(s); } catch { /* not JSON */ } }
  if (json && typeof json === 'object') {
    for (const item of (Array.isArray(json) ? json : [json]).slice(0, 4)) {
      if (!item || typeof item !== 'object') continue;
      for (const k of ['html_url', 'issue_url', 'pull_request_url', 'url']) if (typeof item[k] === 'string') for (const p of githubPlaces(item[k])) out.add(p);
    }
  } else {
    for (const line of s.split(/\r?\n/).slice(0, 40)) if (/^\s*https?:\/\/\S+\s*$/.test(line)) for (const p of githubPlaces(line)) out.add(p);
  }
  return [...out];
}

// Two places are one when their keys are equal, or name the same issue, comment or release where one of
// them leaves the repository unsaid.
export function samePlace(a, b) {
  if (a === b) return true;
  const x = /^github:([^|]*)\|(.+)$/.exec(a);
  const y = /^github:([^|]*)\|(.+)$/.exec(b);
  return Boolean(x && y && x[2] === y[2] && (!x[1] || !y[1] || x[1].toLowerCase() === y[1].toLowerCase()));
}
const sharesPlace = (xs, ys) => (xs ?? []).some(x => (ys ?? []).some(y => samePlace(x, y)));

// What a message says, without where it goes. Two messages to the same channel, issue or address share
// that, which says nothing about where their words came from: a command's flags and the address it
// posts to are left out, and so are a tool server's channel, recipients, ids and repository.
const ROUTING = k => PLACE_FIELD.test(k) || /^(owner|repo|repository|ts|thread_ts|cc|bcc|from|sender)$/i.test(k) || /(^|_)ids?$|[a-z]Ids?$/.test(k);
export function messageText(input) {
  const words = [];
  const walk = (v, k = '') => {
    if (v == null || ROUTING(k)) return;
    if (typeof v === 'string' || typeof v === 'number') words.push(String(v));
    else if (Array.isArray(v)) for (const x of v) walk(x, k);
    else if (typeof v === 'object') for (const [kk, x] of Object.entries(v)) walk(x, kk);
  };
  walk(input);
  return words.join('\n');
}
function messageMarks(tool, input, text) {
  const marks = union(marksByLine(text));
  if (!SHELLS.has(tool)) return [...marks];
  const urls = new Set(placesIn(tool, input).filter(p => p.startsWith('url:')).map(p => p.slice(4)));
  return [...marks].filter(m => !m.startsWith('f:') && !(m.startsWith('u:') && urls.has(m.slice(2).replace(/[?#].*$/, '').replace(/\/+$/, ''))));
}

// What a commit, push or send would carry, worked out before it runs.
// The paths the command's `git add` stages, relative to the repository top, or null when it stages
// everything (-A, --all, -u, ., :/) or names nothing.
function addPaths(command, cwd, root) {
  const paths = [];
  for (const m of command.matchAll(/\bgit\s+add\s+([^|;&]*)/g)) {
    const words = m[1].trim().split(/\s+/).filter(Boolean).map(w => w.replace(/^['"]|['"]$/g, ''));
    if (words.some(w => /^(-A|--all|-u|--update|\.|\.\/|:\/|\*)$/.test(w))) return null;
    for (const w of words) if (!w.startsWith('-')) paths.push(relative(root, resolve(cwd, w)).split(path.sep).join('/'));
  }
  const inside = paths.filter(p => p && !p.startsWith('..') && !isAbsolute(p));
  return inside.length ? inside : null;
}

// What a push will send that the remote does not hold now: the commits going out, and the lines they
// leave at the tip (a line one commit added and a later one fixed does not count). The tip is HEAD, or
// the work tree or index that a commit in the same command is about to record.
function pushOut(ctx, root, tip = 'HEAD', untracked = false) {
  const upstream = git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], root).trim();
  const range = upstream ? [`${upstream}..HEAD`] : ['HEAD', '--not', '--remotes'];
  const shas = git(['rev-list', ...range], root).split('\n').filter(Boolean);
  let from = upstream;
  if (!from && shas.length) from = git(['rev-parse', '--verify', '-q', `${shas[shas.length - 1]}^`], root).trim() || EMPTY_TREE;
  if (!from && tip !== 'HEAD') from = 'HEAD';
  let diff = !from ? '' : tip === 'HEAD' ? git(['diff', '-U0', '--no-color', from, 'HEAD'], root)
    : git(['diff', ...(tip === 'index' ? ['--cached'] : []), '-U0', '--no-color', from], root);
  if (from && untracked) {
    for (const p of git(['ls-files', '--others', '--exclude-standard', '-z'], root).split('\0').filter(Boolean)) {
      try { diff += `\n+++ b/${p}\n${readFileSync(join(root, p), 'utf8').split('\n').map(l => `+${l}`).join('\n')}\n`; } catch { /* unreadable */ }
    }
  }
  const net = from ? changesIn(ctx.dir, diff, root) : { nodes: [], unrecorded: 0 };
  const state = stateOf(readRecord(ctx.dir));
  const commits = shas.filter(s => state.commitOf.has(s)).map(s => state.commitOf.get(s));
  return { shas, nodes: net.nodes, commits, unrecorded: net.unrecorded };
}

function outgoing(ctx, sid, agent, input) {
  const tool = input.tool_name ?? '';
  const command = SHELLS.has(tool) ? String(input.tool_input?.command ?? '') : '';
  const cwd = input.cwd ?? process.cwd();
  const root = rootOf(cwd);
  if (COMMIT.test(command)) {
    const adds = /\bgit\s+add\b/.test(command);
    const staging = adds || /\bcommit\b[^|;&]*\s-(a|-all|[a-zA-Z]*a[a-zA-Z]*)\b/.test(command);
    // `git add PATH...` stages those paths on top of what is staged already; anything else, everything.
    const named = adds && !/\bcommit\b[^|;&]*\s-(a|-all|[a-zA-Z]*a[a-zA-Z]*)\b/.test(command) ? addPaths(command, cwd, root) : null;
    const only = named ? ['--', ...new Set([...git(['diff', '--cached', '--name-only', '-z'], root).split('\0').filter(Boolean), ...named])] : [];
    let diff = git(staging ? ['diff', 'HEAD', '-U0', '--no-color', ...only] : ['diff', '--cached', '-U0', '--no-color'], root);
    if (staging && adds) {
      for (const p of git(['ls-files', '--others', '--exclude-standard', '-z', ...only], root).split('\0').filter(Boolean)) {
        try { diff += `\n+++ b/${p}\n${readFileSync(join(root, p), 'utf8').split('\n').map(l => `+${l}`).join('\n')}\n`; } catch { /* unreadable */ }
      }
    }
    const view = staging ? 'work' : 'index';
    const made = { kind: 'commit', view, root, ...changesIn(ctx.dir, diff, root) };
    if (!PUSH.test(command)) return made;
    // A commit and a push in one command: the push sends the new commit and any earlier ones not pushed
    // yet, so the check covers what the remote will hold once both have run.
    const push = pushOut(ctx, root, view, staging && adds);
    return { ...made, nodes: [...new Set([...made.nodes, ...push.nodes])], push };
  }
  if (PUSH.test(command)) return { kind: 'push', view: 'HEAD', root, ...pushOut(ctx, root) };
  const payload = SHELLS.has(tool) ? command : messageText(input.tool_input);
  const session = loadSession(ctx.dir, sid);
  const marks = new Set(messageMarks(tool, input.tool_input, payload));
  const lk = link(session, marks, scopeOf(session, agent, session.nodes.length));
  return { kind: 'send', desc: SHELLS.has(tool) ? `\`${clip(command, 140)}\`` : `${tool} ${clip(JSON.stringify(input.tool_input ?? {}), 120)}`, origins: Object.fromEntries(lk.grounds), marks: [...marks], text: payload.slice(0, 8000), unsourced: lk.unsourced.length, places: placesIn(tool, input.tool_input) };
}

function recordEffect(ctx, sid, agent, input, pending) {
  const root = rootOf(input.cwd ?? process.cwd());
  const session = loadSession(ctx.dir, sid);
  const record = readRecord(ctx.dir);
  const c = { session, batch: new Batch(stateOf(record)), updates: [] };
  const by = agent ? ` by helper agent ${short(agent)}` : '';
  let kind = pending?.kind;
  const command = String(input.tool_input?.command ?? '');
  if (!kind) kind = COMMIT.test(command) ? 'commit' : PUSH.test(command) ? 'push' : 'send';
  let own;
  let grounds = new Map();
  let text;
  let extra = {};
  let marks = [];
  if (kind === 'commit') {
    const sha = git(['rev-parse', 'HEAD'], root).trim();
    const subject = git(['log', '-1', '--format=%s'], root).trim();
    const body = git(['log', '-1', '--format=%B'], root);
    const lines = changesIn(ctx.dir, git(['show', '--format=', '-U0', '--no-color', 'HEAD'], root), root);
    marks = [...union(marksByLine(body))];
    const lk = link(session, new Set(marks), scopeOf(session, agent, session.nodes.length));
    grounds = groundsOf(lk, c);
    for (const n of lines.nodes) if (!grounds.has(n)) grounds.set(n, []);
    own = c.batch.fact('o', `the commit message the agent wrote, "${clip(subject, 80)}", in session ${short(sid)}${by}`);
    text = `commit ${sha.slice(0, 7)} "${clip(subject, 80)}" in session ${short(sid)}`;
    extra = { sha, subject, unrecorded: lines.unrecorded };
  } else if (kind === 'push') {
    const state = c.batch.state;
    for (const n of [...(pending?.commits ?? []), ...(pending?.nodes ?? [])]) if (state.decides.has(n) || state.folded.has(n)) grounds.set(n, []);
    const where = git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], root).trim() || 'a remote';
    own = c.batch.fact('o', `the push the agent ran in session ${short(sid)}${by}`);
    text = `pushed ${plural(pending?.shas?.length ?? 0, 'commit')} to ${where} in session ${short(sid)}`;
    extra = { shas: pending?.shas ?? [], target: where, unrecorded: pending?.unrecorded ?? 0 };
  } else {
    const origins = new Map(Object.entries(pending?.origins ?? {}));
    grounds = groundsOf({ grounds: origins }, c);
    marks = pending?.marks ?? [];
    own = c.batch.fact('o', `what the agent itself wrote in ${pending?.desc ?? 'a message'} in session ${short(sid)}${by}`);
    text = `sent ${pending?.desc ?? 'a message'} in session ${short(sid)}`;
    extra = { desc: pending?.desc, text: pending?.text ?? '', places: pending?.places ?? [] };
  }
  const name = c.batch.decide('d', [own, ...[...grounds.keys()].slice(0, MAX_GROUNDS * 2)], text);
  c.batch.meta({ node: name, own, kind, show: text, session: sid, agent, links: linksOf(grounds), ...extra });
  commit(c, record);
  appendNode(ctx.dir, sid, { kind, desc: text, agent, derived: name, marks, at: now() });
  // The push of a commit-and-push command, once the new commit is on a remote.
  if (kind === 'commit' && pending?.push && extra.sha && git(['branch', '-r', '--contains', extra.sha], root).trim()) {
    recordEffect(ctx, sid, agent, input, { kind: 'push', shas: [extra.sha, ...pending.push.shas], commits: [name, ...pending.push.commits], nodes: pending.push.nodes, unrecorded: pending.push.unrecorded });
  }
  return name;
}

// What a ground stands for now: itself, or for a folded decision what that rested on.
function resolveGround(state, g, seen = new Set()) {
  if (!state.folded.has(g)) return [g];
  if (seen.has(g)) return [];
  seen.add(g);
  return state.folded.get(g).flatMap(x => resolveGround(state, x, seen));
}
// Every fact a decision rests on, through any chain, folded decisions included.
function factsOf(state, name, memo = new Map()) {
  if (memo.has(name)) return memo.get(name);
  const out = new Set();
  memo.set(name, out);
  if (state.facts.has(name)) out.add(name);
  else for (const g of state.folded.get(name) ?? state.decides.get(name)?.grounds ?? []) for (const f of factsOf(state, g, memo)) out.add(f);
  return out;
}
// Wrong sources anything here rests on, through its grounds.
const badUnder = (state, name) => [...factsOf(state, name)].filter(f => state.facts.get(f)?.wrong);
// The same for an origin that is not recorded yet: a source met again after it was marked wrong counts.
function badOrigin(origin, session, state, seen = new Set()) {
  if (!origin.startsWith('#') && !origin.startsWith('~')) return badUnder(state, origin);
  if (seen.has(origin)) return [];
  seen.add(origin);
  const i = Number(origin.slice(1));
  const node = session.nodes[i];
  if (origin.startsWith('#')) {
    if (node.fact) return badUnder(state, node.fact);
    return [...state.factMeta].filter(([name, m]) => m.id === node.id && state.facts.get(name)?.wrong).map(([name]) => name);
  }
  if (node.derived) return badUnder(state, node.derived);
  const lk = link(session, node.has, scopeOf(session, node.agent ?? '', i, node));
  return [...new Set([...lk.grounds.keys()].flatMap(o => badOrigin(o, session, state, seen)))];
}

// ---------- following one value ----------

const IMPORT = /^\s*(import\b|export\s+(\*|\{[^}]*\})\s+from\b|from\s+\S+\s+import\b|(const|let|var)\s+\{[^}]*\}\s*=\s*require\(|#include\b|use\s+[\w:]+;)/;
const AMOUNT = m => /^[at]:/.test(m);
const WEAK = m => /^n:\d{3,4}$/.test(m) || AMOUNT(m);
const sentences = text => String(text).split(/(?<=[.!?])\s+(?=[A-Z0-9"'(`])|\n+/).filter(x => x.trim());
// Words that, next to a number, say it is the old or the wrong one. A line written after the mark that
// names the value only this way ("not 600", "an earlier 600 ... was wrong") is the correction, not a copy.
const WRONG_WORDS = new Set('not no wrong incorrect mistaken mistake instead earlier previous previously old outdated retired formerly superseded replaced rather obsolete misread typo'.split(' '));
// A link or a file path (docs.vendorx.io/v1/limits, src/limits.ts) counts as one word, so that it does not
// push the words saying the number was wrong ("the 600 from docs.vendorx.io/v1/limits does not apply") out
// of reach.
const oneWordLinks = text => String(text).split(/(\s+)/).map(t => (/:\/\//.test(t) || /[a-z][\w-]*\.[a-z]{2,}/i.test(t) ? 'link' : t)).join('');
export function namesAsWrong(text, marks) {
  const nums = marks.filter(m => m.startsWith('n:')).map(m => m.slice(2));
  if (!nums.length || marks.some(m => !m.startsWith('n:'))) return false;
  const words = oneWordLinks(text).toLowerCase().match(/[a-z']+|\d[\d,_]*/g) ?? [];
  const at = words.flatMap((w, i) => (nums.includes(w.replace(/[,_]/g, '')) ? [i] : []));
  return at.length > 0 && at.every(i => words.slice(Math.max(0, i - 4), i + 7).some(w => WRONG_WORDS.has(w)));
}

// The words next to a number in a line (three each side), leaving out other numbers and the smallest words.
const NEAR_SKIP = new Set('a an the of to at in on and or is are was be by for from with that this it as so than'.split(' '));
export function wordsNear(text, num) {
  const words = String(text).toLowerCase().match(/[a-z']+|\d[\d,_]*/g) ?? [];
  const out = new Set();
  words.forEach((w, i) => {
    if (w.replace(/[,_]/g, '') !== num) return;
    for (const v of words.slice(Math.max(0, i - 3), i + 4)) if (!/^\d/.test(v) && !NEAR_SKIP.has(v)) out.add(v);
  });
  return out;
}

// The marks a question names: "600", "RATE_LIMIT", "a quoted phrase".
export function valueMarks(values) {
  const marks = union(values.map(v => union(marksByLine(v))));
  for (const v of values) if (/^[A-Za-z_$][\w$]*$/.test(v)) marks.add(`i:${v}`);
  return [...marks].filter(m => !m.startsWith('w:') || values.some(v => v.split(/\s+/).length >= 5));
}

// What carries a questioned value forward. The runtime's reopen list is everything resting on the
// source, through any chain; this follows only what took the value: from the source into each change
// that copied it, to the lines in that change that state it or use a name defined on such a line, and
// on through later changes that took those names. Without values, it follows everything taken from it.
export function trace(state, targets, values = null) {
  const T = new Map();
  for (const t of targets) {
    const taken = new Set(values ?? []);
    if (!values) for (const m of state.nodes.values()) for (const x of m.links?.[t] ?? []) taken.add(x);
    T.set(t, taken);
  }
  // A change's own content (what the agent wrote itself, or what a command brought in) as the target:
  // that change took all of it.
  const ownMarks = m => union(m.kind === 'write' ? marksByLine((m.added ?? []).map(([, x]) => x).join('\n')) : marksByLine(m.text ?? ''));
  const owned = new Map();
  for (const t of targets) {
    const n = state.ownOf.get(t);
    const m = n && state.nodes.get(n);
    if (!m) continue;
    const marks = [...ownMarks(m)].filter(x => !values || values.includes(x));
    owned.set(n, [t, marks]);
    for (const x of marks) T.get(t).add(x);
  }
  const origin = new Set(targets.flatMap(t => [...T.get(t)]));
  // A mark that a quarter or more of all changes took from somewhere says nothing about this value.
  const seenIn = new Map();
  for (const m of state.nodes.values()) for (const x of new Set(Object.values(m.links ?? {}).flat())) seenIn.set(x, (seenIn.get(x) ?? 0) + 1);
  const busy = x => !origin.has(x) && (seenIn.get(x) ?? 0) >= Math.max(5, state.nodes.size / 4);
  const inFile = new Map();
  const fileNodes = new Map();
  const out = new Map();
  for (const [name, m] of state.nodes) {
    const links = owned.has(name) ? { ...m.links, [owned.get(name)[0]]: owned.get(name)[1] } : m.links ?? {};
    const pulled = new Set();
    const via = [];
    const tookFrom = {};
    for (const [g, ms] of Object.entries(links)) {
      const tg = T.get(g);
      if (!tg?.size) continue;
      const took = ms.filter(x => tg.has(x));
      for (const x of took) pulled.add(x);
      if (took.length) tookFrom[g] = took;
      if (took.length || !ms.length) via.push(g);
    }
    if (m.kind === 'write') {
      const pool = new Set([...pulled, ...(inFile.get(m.path) ?? [])]);
      if (!pool.size) continue;
      const texts = (m.added ?? []).map(([, t]) => t);
      const marks = marksByLine(texts.join('\n'));
      // A line that shares only a bare number with what reached it is a weak match. When another line of
      // the change copies that same number with more in common, that line is the copy and the weak one may
      // be a coincidence (a lock timeout that happens to be 600): it is listed, but does not pass its names
      // on. Otherwise the bare number is the copy, and it passes them on like any other line.
      const run = allowed => {
        const S = new Set(pool);
        const hit = new Map();
        for (let changed = true; changed;) {
          changed = false;
          texts.forEach((t, i) => {
            if (hit.get(i) === false) return;
            const match = [...marks[i]].filter(x => S.has(x));
            if (!match.length) return;
            const weak = match.every(WEAK);
            if (hit.get(i) === weak) return;
            hit.set(i, weak);
            changed = true;
            if ((!weak || allowed.has(i)) && !IMPORT.test(t)) for (const x of marks[i]) if (!busy(x)) S.add(x);
          });
        }
        return { S, hit };
      };
      const allowed = new Set();
      let S, hit;
      for (;;) {
        ({ S, hit } = run(allowed));
        const copied = new Set([...hit].filter(([, weak]) => !weak).flatMap(([i]) => [...marks[i]]));
        // An amount (a duration, a time, an estimate) is never taken for the copy: it stays a weak match.
        const more = [...hit].filter(([i, weak]) => weak && !allowed.has(i) && [...marks[i]].some(x => S.has(x) && !copied.has(x) && !AMOUNT(x))).map(([i]) => i);
        if (!more.length) break;
        for (const i of more) allowed.add(i);
      }
      if (!hit.size) continue;
      const lines = [...hit.keys()].sort((x, y) => x - y).map(i => {
        const imp = IMPORT.test(texts[i]);
        const weak = hit.get(i) && !allowed.has(i);
        return {
          n: m.added[i][0], text: texts[i], import: imp, states: [...marks[i]].some(x => origin.has(x)), weak,
          stated: [...marks[i]].filter(x => origin.has(x)),
          amount: weak && [...marks[i]].filter(x => S.has(x)).every(AMOUNT),
          named: [...marks[i]].some(x => origin.has(x)) && namesAsWrong(texts[i], [...origin]),
          marks: [...marks[i]], passes: weak || imp ? [] : [...marks[i]].filter(x => !busy(x)),
        };
      });
      T.set(name, S);
      inFile.set(m.path, new Set([...(inFile.get(m.path) ?? []), ...S]));
      const fileFrom = [...(fileNodes.get(m.path) ?? [])];
      push(fileNodes, m.path, name);
      out.set(name, { kind: 'write', path: m.path, lines, took: tookFrom, fileFrom, via: via.length ? via : [...pool].length ? [`file:${m.path}`] : [] });
    } else if (['report', 'brief', 'send'].includes(m.kind)) {
      if (!pulled.size) continue;
      const parts = sentences(m.text ?? '');
      const marks = parts.map(x => union(marksByLine(x)));
      const S = new Set(pulled);
      const hit = new Set();
      for (let changed = true; changed;) {
        changed = false;
        parts.forEach((x, i) => { if (hit.has(i) || ![...marks[i]].some(y => S.has(y))) return; hit.add(i); changed = true; for (const y of marks[i]) if (!busy(y)) S.add(y); });
      }
      T.set(name, S);
      out.set(name, { kind: m.kind, via, parts: [...hit].map(i => parts[i]), carries: [...S] });
    } else if (m.kind === 'commit' || m.kind === 'push') {
      if (!via.length) continue;
      T.set(name, new Set(['*']));
      out.set(name, { kind: m.kind, via });
    }
  }
  return out;
}

// Where each traced line is in its file now (its line number), or null where it is no longer there.
function placeLines(lines, text) {
  if (text === null) return lines.map(() => null);
  const where = new Map();
  text.split(/\r?\n/).forEach((l, i) => { const t = lineText(l); if (t) push(where, t, i + 1); });
  return lines.map(line => where.get(lineText(line.text))?.shift() ?? null);
}

// Which traced lines still carry the value, in the files as they are now. A line still there carries it
// if it states it, or if it uses a name or number that a line still carrying it holds (in its own change,
// in an earlier change to the same file, or in the change it took it from). Shared words alone keep no
// line in. Reports, briefs and messages already went out: what they carried stays carried.
// Fixing a definition settles the lines that only use its name, with two exceptions for numbers. A
// line holding a number it took from a line that was since changed, where the number is now gone from
// that file, still carries (the fix changed the number it copied). Any other line whose support was
// fixed but that holds a number of its own, like a test expecting 100 (worked out from 600), is listed
// as possibly stale until it changes or a fix keeps that number (60_000 rewritten in the fixed
// definition is a constant, not a value): such lines are marked `stale`, pass nothing on, and stop no
// commit.
const keepKey = (node, text) => `${node}\n${lineText(text)}`;
export function carrying(t, targets, read, later = new Set(), keptLines = new Set()) {
  const nums = l => l.marks.filter(x => x.startsWith('n:') || AMOUNT(x));
  const placed = new Map();
  const goneIn = new Map();
  for (const [name, e] of t) {
    if (e.kind !== 'write') continue;
    const text = read(e.path);
    const at = placeLines(e.lines, text);
    placed.set(name, at);
    const now = new Set(text === null ? [] : marksByLine(text).flatMap(x => [...x]).filter(x => x.startsWith('n:') || AMOUNT(x)));
    goneIn.set(name, new Set(e.lines.flatMap((l, k) => (at[k] === null ? nums(l).filter(x => !now.has(x)) : []))));
  }
  // Numbers a fix kept: held by a traced line that was rewritten, and by a line written after the mark.
  const gone = new Map();
  const kept = new Map();
  for (const [name, e] of t) {
    if (e.kind !== 'write') continue;
    e.lines.forEach((l, k) => {
      const into = placed.get(name)[k] === null ? gone : later.has(name) && !l.named ? kept : null;
      if (into) for (const x of nums(l)) push(into, e.path, x);
    });
  }
  const settledNums = new Set([...kept].flatMap(([path, xs]) => xs.filter(x => gone.get(path)?.includes(x))));
  // A line written after the mark that holds the value as a bare number, takes it from nothing that carries
  // it, and has none of the words that stood next to that number where it was stated before the mark,
  // uses the number in another sense ("stop a run that hangs after 600", minutes, where 600 was requests a
  // minute): it is listed as maybe unrelated, holds up no commit and passes nothing on.
  const senses = new Map();
  for (const [name, e] of t) {
    if (e.kind !== 'write' || later.has(name)) continue;
    for (const l of e.lines) if (!l.weak) for (const x of l.stated ?? []) if (WEAK(x) && x.startsWith('n:')) for (const w of wordsNear(l.text, x.slice(2))) push(senses, x, w);
  }
  const otherSense = l => {
    const stated = l.stated ?? [];
    return stated.length > 0 && stated.every(x => WEAK(x) && x.startsWith('n:') && senses.has(x)
      && ![...wordsNear(l.text, x.slice(2))].some(w => senses.get(x).includes(w)));
  };
  const carried = new Map();
  for (const [name, e] of t) if (e.carries) carried.set(name, new Set(e.carries));
  const alive = new Map([...placed.keys()].map(n => [n, new Map()]));
  for (let changed = true; changed;) {
    changed = false;
    for (const [name, e] of t) {
      if (e.kind !== 'write') continue;
      const al = alive.get(name);
      const avail = new Set();
      for (const [g, ms] of Object.entries(e.took)) for (const x of ms) if (targets.includes(g) || carried.get(g)?.has(x)) avail.add(x);
      for (const prev of e.fileFrom) for (const x of carried.get(prev) ?? []) avail.add(x);
      for (const [k, how] of al) if (how === 'carries') for (const x of e.lines[k].passes) avail.add(x);
      const gone = new Set([name, ...e.fileFrom].flatMap(g => [...(goneIn.get(g) ?? [])]));
      for (const [g, ms] of Object.entries(e.took)) for (const x of ms) if (goneIn.get(g)?.has(x)) gone.add(x);
      for (let again = true; again;) {
        again = false;
        e.lines.forEach((l, k) => {
          if (al.get(k) === 'carries' || l.import || placed.get(name)[k] === null || (later.has(name) && l.named) || keptLines.has(keepKey(name, l.text))) return;
          const tied = l.marks.some(x => (avail.has(x) && !x.startsWith('w:')) || gone.has(x));
          if (tied || (l.states && !(later.has(name) && otherSense(l)))) {
            al.set(k, 'carries');
            again = changed = true;
            for (const x of l.passes) avail.add(x);
          } else if (l.states) {
            if (!al.has(k)) { al.set(k, 'other'); changed = true; }
          } else if (!al.has(k) && !later.has(name) && nums(l).some(x => !settledNums.has(x))) {
            al.set(k, 'stale');
            changed = true;
          }
        });
      }
      carried.set(name, new Set([...al].flatMap(([k, how]) => (how === 'carries' ? e.lines[k].passes : []))));
    }
  }
  const out = new Map();
  for (const [name, e] of t) {
    if (e.kind !== 'write') continue;
    const at = placed.get(name);
    const al = alive.get(name);
    out.set(name, {
      live: e.lines.map((l, k) => ({ ...l, n: at[k], stale: al.get(k) === 'stale', weak: l.weak || al.get(k) === 'other' })).filter((l, k) => al.has(k)),
      settled: e.lines.filter((l, k) => !l.import && !al.has(k) && !keptLines.has(keepKey(name, l.text))).length,
      kept: e.lines.flatMap((l, k) => (at[k] !== null && keptLines.has(keepKey(name, l.text)) ? [{ ...l, n: at[k], key: keepKey(name, l.text) }] : [])),
    });
  }
  return out;
}

// Reads a file as a commit or push would send it: the working tree, the index, or HEAD.
function reader(view = 'work', root = null) {
  const disk = path => (existsSync(path) ? readFileSync(path, 'utf8') : null);
  const cache = new Map();
  return path => {
    if (cache.has(path)) return cache.get(path);
    let text = disk(path);
    const rel = root ? relative(root, path) : '..';
    if (view !== 'work' && !rel.startsWith('..') && !isAbsolute(rel)) {
      try {
        text = execFileSync('git', ['show', `${view === 'index' ? '' : 'HEAD'}:${rel.split(/[\\/]/).join('/')}`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 << 20 });
      } catch { text = null; }
    }
    cache.set(path, text);
    return text;
  };
}

// Lines with a number of three or more digits in the same paragraph as a traced line: values worked
// out from it often sit next to it.
function nearby(text, rows) {
  const lines = text.split(/\r?\n/);
  const taken = new Set(rows.map(r => r.n));
  const out = [];
  for (const r of rows) {
    if (r.import) continue;
    for (const step of [-1, 1]) {
      for (let i = r.n - 1 + step; i >= 0 && i < lines.length && lines[i].trim(); i += step) {
        if (taken.has(i + 1)) continue;
        if ([...marksByLine(lines[i])[0]].some(x => x.startsWith('n:'))) { taken.add(i + 1); out.push({ n: i + 1, text: lines[i] }); }
      }
    }
  }
  return out.sort((x, y) => x.n - y.n);
}

// The withdrawals in force: which facts, and which values of them.
function marksInForce(state) {
  const groups = new Map();
  for (const [f, fact] of state.facts) {
    if (!fact.wrong) continue;
    const values = state.valuesOf.get(f) ?? null;
    const k = JSON.stringify(values);
    if (!groups.has(k)) groups.set(k, { targets: [], values });
    groups.get(k).targets.push(f);
  }
  return [...groups.values()];
}

// What carries a value marked wrong, in the files as `read` shows them. The Caveat record answers which
// changes rested on the source when it was marked wrong, through any chain: it reopened them. A change
// made later on top of a reopened one is recorded in force (its basis still names the source, but nothing
// reopens it after the fact), so for those the tracker's own trace decides. The trace then narrows all of
// them to the lines that took the value, and `carrying` to the lines that still carry it.
function carriers(a, targets, values, read) {
  const at = new Map();
  a.compiled.events.forEach(({ note }, i) => { if (note?.kind === 'wrong' && targets.includes(note.name)) at.set(note.name, i + 1); });
  const marks = new Set(at.values());
  const since = Math.min(...marks);
  const reopened = new Set();
  const later = new Set();
  const firstAt = new Map();
  for (const series of a.result.report.decisions) {
    if (series.revisions.some(r => r.history.some(h => h.change === 'reopened' && marks.has(h.sequence)))) reopened.add(series.name);
    const first = series.revisions[0]?.history.find(h => h.change === 'committed')?.sequence ?? 0;
    firstAt.set(series.name, first);
    if (first > since) later.add(series.name);
  }
  // Where the mark sits among the notes: a what-if mark comes after all of them.
  const markAt = Math.min(...targets.map(f => {
    const last = a.record.notes.findLast(n => n.kind === 'wrong' && n.name === f);
    return !last || last.line > a.ownLines ? Infinity : a.state.markAt.get(f) ?? Infinity;
  }));
  // Folded decisions are not in the replay. What they rest on, and where their notes sit against the
  // mark, give the same answer: reopened if they rest on it and came before, made later if after.
  for (const name of a.state.folded.keys()) {
    if (!a.state.nodes.has(name) || firstAt.has(name)) continue;
    if ((a.state.nodeAt.get(name) ?? -1) > markAt) later.add(name);
    else if ([...factsOf(a.state, name)].some(f => targets.includes(f))) reopened.add(name);
  }
  const t = new Map([...trace(a.state, targets, values)].filter(([n]) => reopened.has(n) || later.has(n)));
  const kept = new Set([...a.state.kept].filter(([, k]) => k.facts.some(f => targets.includes(f))).map(([key]) => key));
  return { t, reopened, later, carry: carrying(t, targets, read, later, kept), sent: sendsOf(a.state, t, targets, markAt) };
}

// The messages that carried it, and whether each was settled once it was marked wrong: corrected by a
// later message to the same place (an issue, a channel, an address), or marked handled. A later message
// to the same place is taken as the correction even when it names the old value, to say it was wrong;
// it is not open itself.
function sendsOf(state, t, targets, since) {
  const all = [...state.nodes].filter(([, m]) => m.kind === 'send').map(([node, m]) => ({ node, m, seq: state.nodeAt.get(node) ?? 0 }));
  const traced = all.filter(x => t.has(x.node));
  return traced.map(x => {
    const h = state.handled.get(x.node);
    if (h && h.facts.some(f => targets.includes(f))) return { ...x, status: 'handled', why: h.why };
    const of = traced.find(o => o.seq < x.seq && x.seq > since && sharesPlace(o.m.places, x.m.places));
    if (of) return { ...x, status: 'correction', of };
    const by = all.find(c => c.node !== x.node && c.seq > since && c.seq > x.seq && sharesPlace(c.m.places, x.m.places));
    return by ? { ...x, status: 'corrected', by } : { ...x, status: 'open' };
  });
}
const sendRow = x => `${clip(x.m.desc ?? x.m.show, 110)} [${dayOf(x.m.at)}] (${x.node})`;

// What still carries what was marked wrong: lines in the files, and messages already sent with no
// correction recorded. The gate and the reminders leave out lines that share only a bare number with it
// (they may be unrelated); whatif lists those, marked.
async function openWork(ctx, only = null, read = reader()) {
  const path = recordFile(ctx.dir);
  if (!existsSync(path) || !readFileSync(path, 'utf8').includes('\nwrong ')) return { a: null, items: [], sends: [] };
  const a = await analyse(ctx.dir);
  const items = [];
  const sends = new Map();
  for (const { targets, values } of marksInForce(a.state)) {
    const { carry, sent } = carriers(a, targets, values, read);
    for (const [name, c] of carry) {
      if (only && !only.has(name)) continue;
      const hot = c.live.filter(l => !l.weak && !l.stale && !l.import);
      const stale = c.live.filter(l => l.stale && !l.weak && !l.import);
      if (hot.length || stale.length) items.push({ node: name, meta: a.state.nodes.get(name), bad: targets, values, hot, stale });
    }
    for (const x of sent) {
      if (x.status !== 'open') continue;
      if (!sends.has(x.node)) sends.set(x.node, { ...x, bad: [] });
      sends.get(x.node).bad.push(...targets);
    }
  }
  return { a, items, sends: [...sends.values()] };
}
const openItems = async (ctx, only, read) => (await openWork(ctx, only, read)).items;

// Stop feedback deliberately omits file contents and the text of past messages.
// The agent can inspect the matching sources with the session's whatif command.
export async function pendingReview(ctx) {
  const file = recordFile(ctx.dir);
  if (!existsSync(file)) return null;
  return withLock(file, async () => {
    const { items, sends } = await openWork(ctx);
    if (!items.length && !sends.length) return null;
    const ids = [...new Set([...items, ...sends].flatMap(row => row.bad))];
    const lines = new Set(items.flatMap(item => [...item.hot, ...item.stale].map(h => JSON.stringify([item.meta.path, h.n]))));
    const count = [lines.size && plural(lines.size, 'line'), sends.length && plural(sends.length, 'message')].filter(Boolean).join(' and ');
    return `Review ${count} linked to withdrawn evidence. Use whatif on ${ids.slice(0, 5).join(', ')} before claiming a correction. Do not send anything without permission.`;
  });
}

// ---------- the hook ----------

// Claude Code shows an ask's reason to the user only, so what the agent should know goes with it as
// additionalContext, which reaches the agent next to the tool's result (run or declined).
const ask = (reason, context) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: reason, additionalContext: context } });
const tell = (event, text) => (text ? { hookSpecificOutput: { hookEventName: event, additionalContext: text } } : null);

export async function hook(ctx, input) {
  const event = input.hook_event_name;
  const sid = String(input.session_id ?? 'unknown');
  const agent = String(input.agent_id ?? '');
  mkdirSync(join(ctx.dir, 'sessions'), { recursive: true });
  return withLock(recordFile(ctx.dir), async () => {
    const root = rootOf(input.cwd ?? process.cwd());
    if (event === 'SessionStart') {
      // What a declined or interrupted tool call left behind.
      for (const f of readdirSync(join(ctx.dir, 'sessions')).filter(x => /\.(pending|snap)\.json$/.test(x))) {
        const p = join(ctx.dir, 'sessions', f);
        if (Date.now() - (statOf(p)?.mtime ?? Date.now()) > 864e5) { try { unlinkSync(p); } catch { /* gone */ } }
      }
      const seen = new Set();
      for (const file of [...(ctx.load ?? []), join(root, 'CLAUDE.md'), join(root, 'AGENTS.md')]) {
        const path = canon(resolve(root, file));
        if (seen.has(path) || !existsSync(path)) continue;
        seen.add(path);
        addSource(ctx, sid, { kind: 'load', desc: `${display(path, root)} as loaded at the start of session ${short(sid)}`, id: `file:${path}`, text: readFileSync(path, 'utf8'), path, outside: false });
      }
      return tell('SessionStart', await briefText(ctx));
    }
    if (event === 'UserPromptSubmit') {
      addSource(ctx, sid, { kind: 'prompt', desc: `the user's prompt "${clip(input.prompt ?? '', 70)}" in session ${short(sid)}`, id: `prompt:${sid}:${key36(String(input.prompt ?? ''))}`, text: String(input.prompt ?? ''), outside: false });
      return tell('UserPromptSubmit', await promptHint(ctx, String(input.prompt ?? '')));
    }
    const tool = input.tool_name ?? '';
    const ti = input.tool_input ?? {};
    const command = SHELLS.has(tool) ? String(ti.command ?? '') : '';
    const sending = sends(tool, command) || mcpSends(tool);
    if (event === 'PreToolUse') {
      if (SHELLS.has(tool) && !HISTORY.test(command) && !noEdits(command, dialectOf(tool))) writePending(ctx.dir, sid, input.tool_use_id, snapshot(ctx, root), 'snap');
      if (SELF.test(command)) return ask('Ripple: the agent is about to record, in your name, that a source marked wrong is good after all. Approve only if you said so.', 'Ripple: reinstating a source marked wrong is the user\'s call, so Claude Code asked them before this command.');
      if (FILE_TOOLS.has(tool)) {
        const path = targetOf(input);
        if (path && within(path, ctx.dir)) return ask('Ripple: the agent is about to edit the ripple record by hand. Only ripple.mjs writes it; approve only if you asked for this.', 'Ripple: only ripple.mjs writes the record, so Claude Code asked the user before this edit.');
        if (path) {
          const present = existsSync(path);
          writePending(ctx.dir, sid, input.tool_use_id, { path, present, before: present ? readFileSync(path, 'utf8') : '' });
        }
        return null;
      }
      if (HELPERS.has(tool)) {
        const words = String(ti.prompt ?? '');
        appendNode(ctx.dir, sid, { kind: 'brief', desc: `brief to a helper agent [${ti.subagent_type ?? 'agent'}] "${clip(ti.description ?? words, 70)}" in session ${short(sid)}`, agent, tu: input.tool_use_id, lazy: true, marks: [...union(marksByLine(words))], text: words.slice(0, 8000), at: now() });
        return null;
      }
      if (COMMIT.test(command) || PUSH.test(command) || sending) {
        const out = outgoing(ctx, sid, agent, input);
        writePending(ctx.dir, sid, input.tool_use_id, out);
        const state = stateOf(readRecord(ctx.dir));
        if (![...state.facts.values()].some(f => f.wrong)) return null;
        if (out.kind === 'send') {
          const session = loadSession(ctx.dir, sid);
          const bad = [...new Set(Object.keys(out.origins).flatMap(o => badOrigin(o, session, state)))]
            .filter(f => { const v = state.valuesOf.get(f); return !v || v.some(x => out.marks.includes(x)); });
          if (!bad.length) return null;
          // A message to where an earlier one carried it is most likely the correction, naming the old value to say so.
          const earlier = (await openWork(ctx)).sends.filter(x => sharesPlace(x.m.places, out.places));
          // When it names each value only to say it was wrong, it is the correction: it goes without a
          // question (and is recorded as the correction), so it is not refused where nobody can answer.
          if (earlier.length && bad.every(f => { const v = state.valuesOf.get(f); return v && namesAsWrong(out.text, v); })) return null;
          return ask(gateText(ctx, state, out, bad, [], 'user', earlier), gateText(ctx, state, out, bad, [], 'agent', earlier));
        }
        const items = await openItems(ctx, new Set(out.nodes), reader(out.view, out.root));
        if (items.some(i => i.hot.length)) {
          const bad = [...new Set(items.filter(i => i.hot.length).flatMap(i => i.bad))];
          return ask(gateText(ctx, state, out, bad, items, 'user'), gateText(ctx, state, out, bad, items, 'agent'));
        }
      }
      return null;
    }
    if (event !== 'PostToolUse' && event !== 'PostToolUseFailure') return null;
    const failed = event === 'PostToolUseFailure';
    const told = [];
    if (FILE_TOOLS.has(tool)) { if (!failed) recordWrite(ctx, sid, agent, input); return null; }
    if (HELPERS.has(tool)) {
      const text = textOf(input.tool_response ?? input.error);
      appendNode(ctx.dir, sid, { kind: 'report', desc: `report of a helper agent [${ti.subagent_type ?? 'agent'}] "${clip(ti.description ?? '', 70)}" in session ${short(sid)}`, agent, tu: input.tool_use_id, lazy: true, marks: [...union(marksByLine(text))], text: text.slice(0, 8000), at: now() });
      return null;
    }
    // What a command changed in the files goes in first: a commit in the same command rests on it.
    if (SHELLS.has(tool)) {
      const snap = takePending(ctx.dir, sid, input.tool_use_id, 'snap');
      if (snap) recordShell(ctx, sid, agent, input, snap);
    }
    const going = COMMIT.test(command) || PUSH.test(command);
    const pending = (going || sending) ? takePending(ctx.dir, sid, input.tool_use_id) : null;
    if (!failed && going) {
      recordEffect(ctx, sid, agent, input, pending);
      told.push(await reminder(ctx));
    } else if (!failed && sending) {
      const out = pending ?? outgoing(ctx, sid, agent, input);
      const places = [...new Set([...(out.places ?? []), ...placesOut(textOf(input.tool_response))])];
      const before = (await openWork(ctx)).sends;
      recordEffect(ctx, sid, agent, input, { ...out, places });
      const fixed = before.filter(x => sharesPlace(x.m.places, places));
      if (fixed.length) told.push(`Ripple: recorded this as the correction of ${fixed.map(sendRow).join(' and ')}.`);
      told.push(await reminder(ctx));
    }
    if (!COMMIT.test(command) && !PUSH.test(command)) {
      const src = SHELLS.has(tool)
        ? { kind: 'command', desc: `output of \`${clip(command, 120)}\` in session ${short(sid)}${agent ? ` by helper agent ${short(agent)}` : ''}`, id: `command:${command}`, outside: NETWORK.test(command) }
        : describeSource(input, root);
      addSource(ctx, sid, { ...src, agent, cwd: input.cwd, text: textOf(input.tool_response ?? input.error) });
      told.push(await lesson(ctx, src));
    }
    return tell(event, told.filter(Boolean).join('\n'));
  });
}

// The same list twice: for the user's approval prompt, and for the agent.
function gateText(ctx, state, out, bad, items, who, earlier = []) {
  const what = out.kind === 'commit' ? (out.push ? 'commit and push' : 'commit') : out.kind === 'push' ? 'push' : 'message';
  const valueOf = f => { const v = state.valuesOf.get(f); return `${v ? `${v.map(x => x.slice(2)).join(', ')} from ` : ''}${f}`; };
  if (earlier.length) {
    const was = earlier.map(x => `${clip(x.m.desc ?? x.m.show, 90)} [${dayOf(x.m.at)}]`).join('; ');
    if (who === 'agent') return `Ripple: Claude Code asked the user before this message. It goes where an earlier one carried what was marked wrong (${was}), and it still names ${bad.slice(0, 3).map(valueOf).join('; ')}. If the user approves, ripple records it as the correction.`;
    return [`Ripple: this message goes where an earlier one carried what was marked wrong, and it still names it:`,
      ...bad.slice(0, 3).map(f => `  ${valueOf(f)}: ${clip(state.facts.get(f).text, 100)} (marked wrong: ${clip(state.facts.get(f).why, 90)})`),
      `  the earlier message: ${was}`,
      'Approve if this is the correction (ripple then records it as one).'].join('\n');
  }
  const lines = [who === 'user'
    ? `Ripple: this ${what} carries what was marked wrong:`
    : `Ripple: Claude Code asked the user before this ${what}, because it carries what was marked wrong:`];
  for (const f of bad.slice(0, 3)) {
    const v = state.valuesOf.get(f);
    lines.push(`  ${v ? `${v.map(x => x.slice(2)).join(', ')} from ` : ''}${f}: ${clip(state.facts.get(f).text, 100)} (marked wrong: ${clip(state.facts.get(f).why, 90)})`);
  }
  const row = (item, h) => `  ${item.meta.show}:${h.n}  ${clip(h.text.trim(), 90)}`;
  const hot = items.flatMap(item => item.hot.map(h => row(item, h)));
  const stale = items.flatMap(item => item.stale.map(h => row(item, h)));
  if (hot.length) lines.push('Lines going out that carry it:', ...hot.slice(0, 8), ...(hot.length > 8 ? [`  and ${hot.length - 8} more`] : []));
  if (stale.length) lines.push('Also check these numbers, worked out before the fix (they alone would not hold it up):', ...stale.slice(0, 6), ...(stale.length > 6 ? [`  and ${stale.length - 6} more`] : []));
  const v = state.valuesOf.get(bad[0]);
  const all = `node ${shellPath(SCRIPT)} whatif ${shellPath(ctx.dir)} ${bad[0]}${v ? ` ${v.map(x => x.slice(2)).join(' ')}` : ''}`;
  const keep = `node ${shellPath(SCRIPT)} keep ${shellPath(ctx.dir)} PATH:LINE because "<why>"`;
  if (who === 'user') lines.push(`Approve only if ${hot.length ? 'these lines are' : 'it is'} right as ${hot.length ? 'they are' : 'it is'}.${hot.length ? ` A line that is right as it is (the same number meaning something else) can be kept, so it holds up nothing: ${keep}` : ''}`);
  else lines.push(`Fix ${hot.length ? 'those lines' : 'it'} first (${all} lists all).${hot.length ? ` For a line that is right as it is (the same number meaning something else), say why: ${keep}, then ${what} again.` : ` If it is right as it is, tell the user why.`}`);
  return lines.join('\n');
}

async function reminder(ctx) {
  const { a, items, sends } = await openWork(ctx);
  if (!items.length && !sends.length) return null;
  const state = a.state;
  const row = h => `  ${h.show}:${h.n}  ${clip(h.text.trim(), 90)}`;
  const lines = items.flatMap(item => item.hot.map(h => row({ ...h, show: item.meta.show })));
  const stale = items.flatMap(item => item.stale.map(h => row({ ...h, show: item.meta.show })));
  const bad = [...new Set([...items, ...sends].flatMap(i => i.bad))];
  const v = state.valuesOf.get(bad[0]);
  const named = v ? `${v.map(x => x.slice(2)).join(', ')} from ${bad.join(', ')}` : bad.join(', ');
  const more = `node ${shellPath(SCRIPT)} whatif ${shellPath(ctx.dir)} ${bad[0]}${v ? ` ${v.map(x => x.slice(2)).join(' ')}` : ''}`;
  const out = [];
  if (lines.length) out.push(`Ripple: ${plural(lines.length, 'line')} in your files still ${lines.length === 1 ? 'carries' : 'carry'} what was marked wrong (${named}):`, ...lines.slice(0, 8), ...(lines.length > 8 ? [`  and ${lines.length - 8} more: ${more}`] : []));
  if (stale.length) out.push(`${lines.length ? 'Also check' : `Ripple: what was marked wrong (${named}) is fixed where it was stated; check`} these numbers, worked out before the fix:`, ...stale.slice(0, 6), ...(stale.length > 6 ? [`  and ${stale.length - 6} more: ${more}`] : []));
  if (sends.length) {
    out.push(`${out.length ? 'And ' : 'Ripple: '}${plural(sends.length, 'message')} already sent still ${sends.length === 1 ? 'carries' : 'carry'} what was marked wrong${out.length ? '' : ` (${named})`}, with no correction recorded:`,
      ...sends.slice(0, 6).map(x => `  ${sendRow(x)}`), ...(sends.length > 6 ? [`  and ${sends.length - 6} more: ${more}`] : []),
      `Post the correction where ${sends.length === 1 ? 'it' : 'each'} went (a later message to the same issue, channel or address counts as one), or if one needs none: node ${shellPath(SCRIPT)} handled ${shellPath(ctx.dir)} ${sends[0].node} because "<why>"`);
  }
  return out.join('\n');
}

export async function briefText(ctx) {
  const intro = `Ripple is on: each change you make is linked to what it took content from (files, command output, web pages, helper agents' reports, earlier sessions). If something you relied on turns out wrong, run: node ${shellPath(SCRIPT)} whatif ${shellPath(ctx.dir)} "<url, path or words>" [the wrong value] to list every line, later change, commit and message that carries it.`;
  if (!existsSync(recordFile(ctx.dir))) return intro;
  const open = await reminder(ctx);
  return open ? `${intro}\n${open}` : intro;
}

// ---------- reading the runtime's answers ----------

// The record replayed in the Caveat runtime, as notes-core's replay does it, but asking each step for no
// view at all (dispatchView with no fields): a plain dispatch builds the whole state after every step, so
// a long record took a minute (2,600 steps) where this takes half a second, with the same report. A runtime
// build that predates it gets the plain dispatch.
let runtimeLoaded;
export async function replayRecord(compiled) {
  const caveat = await (runtimeLoaded ??= loadRuntimeFromDirectory());
  let session;
  try { session = caveat.open(compiled.source); } catch (error) { throw new NoteError(`The runtime did not load the program built from these notes: ${error.message}`); }
  try {
    let viewless = typeof session.dispatchView === 'function';
    for (const { event } of compiled.events) {
      if (viewless) {
        try { session.dispatchView(event, {}, { fields: [] }); continue; } catch (error) {
          // A build without field selection refuses before it changes anything.
          if (error?.kind !== 'load') throw error;
          viewless = false;
        }
      }
      session.dispatch(event);
    }
    const snapshot = session.snapshot();
    return { snapshot, report: explain(snapshot, compiled.events.map(({ event }) => ({ event, payload: {} }))) };
  } finally {
    session.close();
  }
}

async function analyse(dir, extra = '') {
  const record = readRecord(dir);
  const text = record.text + extra;
  const full = { ...record, text, notes: parseNotes(text) };
  const compiled = compile(full.notes);
  const result = await replayRecord(compiled);
  const latest = new Map(result.report.decisions.map(series => [series.name, series.revisions[series.revisions.length - 1]]));
  // ownLines: how many lines are the record's own; any after them are a what-if.
  return { record: full, state: stateOf(full), compiled, result, latest, ownLines: record.text.split('\n').length - 1 };
}

function pick(state, match, wrong) {
  // Several names at once: s_1,s_2
  if (match.includes(',') && match.split(',').every(m => NAME.test(m.trim()))) return [...new Set(match.split(',').flatMap(m => pick(state, m.trim(), wrong)))];
  if (NAME.test(match) && state.facts.has(match)) return state.facts.get(match).wrong === wrong ? [match] : [];
  if (NAME.test(match) && state.nodes.get(match)?.own) return state.facts.get(state.nodes.get(match).own).wrong === wrong ? [state.nodes.get(match).own] : [];
  const words = match.toLowerCase();
  return [...state.facts].filter(([, fact]) => fact.wrong === wrong && fact.text.toLowerCase().includes(words)).map(([name]) => name);
}

const sourcesList = (state, words = '') => [...state.facts]
  .filter(([n, f]) => n.startsWith('s_') && (!words || f.text.toLowerCase().includes(words.toLowerCase())))
  .slice(-30).map(([n, f]) => `  ${n}${f.wrong ? ' (marked wrong)' : ''}: ${clip(f.text, 120)}${f.caveats.includes('outside') ? ' [outside]' : ''}`).join('\n');

const nodeLabel = (state, n) => {
  const m = state.nodes.get(n);
  if (!m) return n;
  if (m.kind === 'write') return `your change to ${m.show}${m.session ? ` (session ${short(m.session)})` : ''}`;
  if (m.kind === 'report') return `a helper agent's report${m.session ? ` (session ${short(m.session)})` : ''}`;
  if (m.kind === 'brief') return `your brief to a helper agent${m.session ? ` (session ${short(m.session)})` : ''}`;
  return m.show;
};
const markWords = marks => marks.filter(m => !m.startsWith('w:')).slice(0, 3).map(m => (m.startsWith('n:') || m.startsWith('i:') || m.startsWith('f:') || m.startsWith('h:') ? m.slice(2) : `"${clip(m.slice(2), 40)}"`)).join(', ')
  || (marks.length ? 'a run of words' : '');

const dayOf = at => (at ? String(at).slice(5, 10) : '?');
const stepLabel = (state, n, targets) => {
  if (targets.includes(n)) return 'the source';
  if (n.startsWith('file:')) return 'an earlier change to the same file';
  const m = state.nodes.get(n);
  if (!m) return n;
  if (m.kind === 'write') return m.show;
  if (m.kind === 'report') return "a helper agent's report";
  if (m.kind === 'brief') return 'your brief to a helper agent';
  if (m.kind === 'commit') return `commit ${m.sha.slice(0, 7)}`;
  return clip(m.show, 40);
};
// The shortest chain from a traced change back to the source.
function chainOf(state, t, name, targets) {
  const order = [...t.keys()];
  const stepsOf = n => (t.get(n)?.via ?? []).map(g => {
    if (!g.startsWith('file:')) return g;
    const path = g.slice(5);
    return order.slice(0, order.indexOf(n)).filter(x => state.nodes.get(x)?.path === path).pop() ?? null;
  }).filter(Boolean);
  const queue = [[name, []]];
  const seen = new Set([name]);
  while (queue.length) {
    const [at, path] = queue.shift();
    for (const g of stepsOf(at)) {
      if (targets.includes(g)) return [...path, g];
      if (seen.has(g) || !t.has(g)) continue;
      seen.add(g);
      queue.push([g, [...path, g]]);
    }
  }
  return [];
}

// mode: 'whatif' (nothing is marked; asks as if it were), 'marked' (just marked wrong), 'state' (marked
// wrong earlier: what still carries it now).
async function report(dir, targets, values, why, mode) {
  const dry = mode === 'whatif';
  const extra = dry ? targets.map(t => `wrong ${t}: ${safe(why)}\n`).join('') : '';
  const a = await analyse(dir, extra);
  const textOfPath = reader();
  const { t, reopened, carry, sent } = carriers(a, targets, values, textOfPath);
  const shown = values ? values.map(v => v.slice(2)).join(', ') : null;
  const out = [];
  const desc = targets.map(x => `  ${x}: ${clip(a.state.facts.get(x).text, 150)}${a.state.facts.get(x).caveats.includes('outside') ? ' [outside]' : ''}`);
  const when = targets.map(x => a.state.marked.get(x)).filter(Boolean).sort()[0];
  out.push(dry ? `If ${shown ? `${shown} from this` : 'this'} were wrong (nothing was marked):`
    : mode === 'state' ? `Marked wrong on ${dayOf(when)} (${clip(a.state.facts.get(targets[0]).why ?? '', 100)})${shown ? `: ${shown} from` : ':'}`
    : `Marked wrong (nothing was erased)${shown ? `: ${shown} from` : ':'}`, ...desc);
  const states = [];
  const uses = [];
  const amounts = [];
  const near = [];
  const keptRows = [];
  let gone = 0;
  const files = new Map();
  for (const [name, c] of carry) {
    const m = a.state.nodes.get(name);
    for (const l of c.kept ?? []) keptRows.push({ show: m.show, path: m.path, ...l, why: a.state.kept.get(l.key)?.why ?? '' });
    const live = c.live.filter(l => !l.import);
    gone += c.settled;
    if (!live.length) continue;
    if (!files.has(m.path)) files.set(m.path, { show: m.show, nodes: [] });
    files.get(m.path).nodes.push(name);
    for (const l of live) (l.states ? states : l.amount ? amounts : uses).push({ show: m.show, path: m.path, ...l });
  }
  for (const [path, f] of files) {
    const rows = [...states, ...uses, ...amounts].filter(r => r.path === path);
    for (const r of nearby(textOfPath(path), rows)) if (!(values && namesAsWrong(r.text, values))) near.push({ show: f.show, ...r });
  }
  const row = r => `  ${r.show}:${r.n}  ${clip(r.text.trim(), 84)}`;
  const byFile = list => [...list].sort((x, y) => x.show.localeCompare(y.show) || x.n - y.n);
  if (states.length) {
    out.push('', `Lines that state ${shown ? 'it' : 'what came from it'} (fix or keep each):`);
    for (const r of byFile(states)) out.push(`${row(r)}${r.weak ? '   (only the number in common: may be unrelated)' : ''}`);
  }
  if (uses.length) {
    out.push('', 'Lines that use a name worked out from it (check the numbers in them):');
    for (const r of byFile(uses)) out.push(`${row(r)}${r.stale ? '   (what it used was fixed; check this number)' : [...marksByLine(r.text)[0]].some(x => x.startsWith('n:')) ? '   (has a number)' : ''}`);
  }
  if (amounts.length) {
    out.push('', 'Lines that share only a duration, a time of day or an estimate with those (often worked out from it; check each):');
    for (const r of byFile(amounts)) out.push(row(r));
  }
  if (near.length) {
    out.push('', 'Numbers next to those lines (values worked out from it often sit nearby):');
    for (const r of byFile(near)) out.push(row(r));
  }
  if (keptRows.length) {
    out.push('', 'Kept as they are (they hold up nothing):');
    for (const r of byFile(keptRows)) out.push(`${row(r)}   (${clip(r.why, 70)})`);
  }
  if (!states.length && !uses.length && !amounts.length) out.push('', `No line now in your files carries ${shown ? 'it' : 'anything from it'}.`);
  if (gone) out.push(`${plural(gone, 'line')} that carried it no longer ${gone === 1 ? 'does' : 'do'} (changed since, or using a name that was fixed).`);
  const effects = [...t].filter(([, x]) => ['send', 'commit', 'push'].includes(x.kind)).map(([n]) => n);
  if (effects.length) {
    out.push('', dry ? 'Already went out (if it is wrong, these need a correction):' : 'Already went out:');
    const pushed = new Set(effects.filter(n => a.state.nodes.get(n).kind === 'push').flatMap(n => a.state.nodes.get(n).shas ?? []));
    const how = new Map(sent.map(x => [x.node, x]));
    for (const n of effects) {
      const m = a.state.nodes.get(n);
      if (m.kind === 'push') continue;
      if (m.kind === 'commit') { out.push(`  commit ${m.sha.slice(0, 7)} "${clip(m.subject, 70)}" [${dayOf(m.at)}]${pushed.has(m.sha) ? ', pushed' : ', not pushed yet'}`); continue; }
      const x = how.get(n);
      const status = dry || !x ? '' : x.status === 'open' ? ': no correction recorded'
        : x.status === 'corrected' ? `: corrected by ${clip(x.by.m.desc ?? x.by.m.show, 70)} [${dayOf(x.by.m.at)}]`
          : x.status === 'correction' ? `: the correction of ${x.of.node}` : `: marked handled (${clip(x.why, 70)})`;
      out.push(`  ${clip(m.desc ?? m.show, 110)} [${dayOf(m.at)}] (${n})${status}`);
    }
    const open = sent.filter(x => x.status === 'open');
    if (!dry && open.length) out.push(`To correct a message, post the correction where it went (a later message to the same issue, channel or address counts as one); ripple reminds you of each until then. If one needs none: node ${shellPath(SCRIPT)} handled ${shellPath(dir)} ${open[0].node} because "<why>"`);
  }
  if (files.size) {
    out.push('', 'How they connect:');
    for (const [, f] of files) {
      const last = f.nodes[f.nodes.length - 1];
      const m = a.state.nodes.get(last);
      out.push(`  ${f.show} [${dayOf(m.at)}] ← ${chainOf(a.state, t, last, targets).map(n => (a.state.nodes.get(n)?.path === m.path ? 'its earlier change' : `${stepLabel(a.state, n, targets)}${a.state.nodes.get(n)?.kind === 'write' ? ` [${dayOf(a.state.nodes.get(n).at)}]` : ''}`)).join(' ← ')}`);
    }
  }
  const others = [...reopened].filter(n => a.state.nodes.get(n)?.kind === 'write' && !t.has(n));
  if (values && others.length) out.push('', `Also resting on the source, but not on ${shown}: ${plural(others.length, 'change')} (${[...new Set(others.map(n => a.state.nodes.get(n).show))].join(', ')}). Without a value, whatif lists those too.`);
  const sessions = [...new Set([...t.keys()].map(n => a.state.nodes.get(n)?.session).filter(Boolean))];
  out.push('', `Sessions involved: ${sessions.map(x => `${short(x)} [${dayOf([...a.state.nodes.values()].find(m => m.session === x)?.at)}]`).join(', ') || 'none'}.`);
  const tail = `${targets.join(',')}${shown ? ` ${values.map(v => v.slice(2)).join(' ')}` : ''}`;
  if (dry) out.push(`To mark it wrong: node ${shellPath(SCRIPT)} withdraw ${shellPath(dir)} ${tail} because "<what you found>"`);
  else out.push(`Until those lines change, Claude Code asks before a commit or push that carries them (lines that share only a bare number are listed here but do not stop one). If this was a false alarm: node ${shellPath(SCRIPT)} reinstate ${shellPath(dir)} ${targets.join(',')} because "<why>"`);
  return out.join('\n');
}

function valuesFrom(words) {
  if (!words.length) return null;
  const marks = valueMarks(words);
  if (!marks.length) throw new NoteError(`Nothing to follow in "${words.join(' ')}": give a number of three or more digits, a code name, a URL or a quoted phrase.`);
  return marks;
}

async function whatif(dir, match, words = []) {
  const state = stateOf(readRecord(dir));
  const targets = pick(state, match, false);
  if (targets.length) return report(dir, targets, valuesFrom(words), 'what if', 'whatif');
  // Already marked wrong: what still carries it now.
  const marked = pick(state, match, true);
  if (!marked.length) throw new NoteError(`Nothing recorded matches "${match}". Sources:\n${sourcesList(state) || '  none'}`);
  return report(dir, marked, valuesFrom(words) ?? state.valuesOf.get(marked[0]) ?? null, '', 'state');
}

async function withdraw(dir, match, words, why) {
  return withLock(recordFile(dir), async () => {
    const record = readRecord(dir);
    const state = stateOf(record);
    const targets = pick(state, match, false);
    if (!targets.length) throw new NoteError(`Nothing recorded in good standing matches "${match}". Sources:\n${sourcesList(state) || '  none'}`);
    const values = valuesFrom(words);
    const batch = new Batch(state);
    for (const x of targets) batch.lines.push(`wrong ${x}: ${safe(why)}`);
    batch.meta({ marked: targets, values });
    save(record, batch);
    return report(dir, targets, values, why, 'marked');
  });
}

async function reinstate(dir, match, why) {
  return withLock(recordFile(dir), async () => {
    const record = readRecord(dir);
    const state = stateOf(record);
    const targets = pick(state, match, true);
    if (!targets.length) throw new NoteError(`Nothing marked wrong matches "${match}".`);
    const batch = new Batch(state);
    for (const t of targets) batch.lines.push(`back ${t}: ${safe(why)}`);
    save(record, batch);
    // Decide again, in their first order, everything reopened that now rests on nothing marked wrong.
    const a = await analyse(dir);
    const redo = [...a.state.decides.keys()].filter(name => {
      const r = a.latest.get(name);
      return r && r.status === 'reopened' && !badUnder(a.state, name).length;
    });
    const again = new Batch(a.state);
    for (const name of redo) {
      const note = a.state.decides.get(name);
      again.lines.push(`decide ${name} because ${note.grounds.join(', ')}: ${note.text}`);
    }
    save(a.record, again);
    // A folded change stands again by itself once nothing under it is marked wrong; it counts the same.
    const markAt = Math.min(...targets.map(f => a.state.markAt.get(f) ?? Infinity));
    const folded = [...a.state.folded.keys()].filter(name => a.state.nodes.has(name) && !a.latest.has(name)
      && (a.state.nodeAt.get(name) ?? Infinity) < markAt && [...factsOf(a.state, name)].some(f => targets.includes(f)) && !badUnder(a.state, name).length).length;
    const n = redo.length + folded;
    return `Back in good standing: ${targets.join(', ')}. ${plural(n, 'change')} that rested on it ${n === 1 ? 'is' : 'are'} in force again.`;
  });
}

// A message already sent that needs no correction, or was corrected where ripple cannot see (by hand,
// in another tool): marked handled, it is no longer listed. The reason is kept and shown by whatif.
async function handled(dir, match, reason) {
  return withLock(recordFile(dir), async () => {
    const { sends } = await openWork({ dir });
    if (!sends.length) throw new NoteError('No message already sent carries what was marked wrong without a correction recorded.');
    const words = match.toLowerCase();
    const hits = NAME.test(match) && sends.some(x => x.node === match) ? sends.filter(x => x.node === match)
      : sends.filter(x => [x.m.desc, x.m.show, ...(x.m.places ?? [])].some(y => String(y ?? '').toLowerCase().includes(words)));
    const list = xs => xs.map(x => `  ${sendRow(x)}`).join('\n');
    if (!hits.length) throw new NoteError(`No message still carrying what was marked wrong matches "${match}". These do:\n${list(sends)}`);
    if (hits.length > 1) throw new NoteError(`Several messages match "${match}"; give one name:\n${list(hits)}`);
    const record = readRecord(dir);
    const batch = new Batch(stateOf(record));
    batch.meta({ handled: [hits[0].node], why: clip(reason, 200), facts: [...new Set(hits[0].bad)] });
    save(record, batch);
    const left = sends.length - 1;
    return `Marked handled: ${sendRow(hits[0])}, because ${clip(reason, 200)}.${left ? ` ${plural(left, 'other message')} still ${left === 1 ? 'carries' : 'carry'} what was marked wrong with no correction recorded:\n${list(sends.filter(x => x !== hits[0]))}` : ''}`;
  });
}

async function why(dir, spec) {
  const m = /^(.*?)(?::(\d+)(?:-(\d+))?)?$/.exec(spec);
  const file = canon(resolve(m[1]));
  if (!existsSync(file)) throw new NoteError(`No such file: ${m[1]}`);
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  const from = m[2] ? Number(m[2]) : 1;
  const to = m[3] ? Number(m[3]) : m[2] ? from : lines.length;
  const lm = loadLines(dir);
  const a = await analyse(dir);
  const out = [];
  let unrecorded = 0;
  for (let n = from; n <= Math.min(to, lines.length); n += 1) {
    const k = lineKey(lines[n - 1]);
    if (!k) continue;
    const e = (lm.get(k) ?? []).filter(([, p]) => p === file);
    if (!e.length) { unrecorded += 1; if (m[2]) out.push(`line ${n}: not recorded (written before ripple was on, by a person, or by a shell command)`); continue; }
    const node = e[e.length - 1][0];
    const meta = a.state.nodes.get(node);
    const revision = a.latest.get(node);
    // A folded decision is not in the replay: what it rests on gives its standing.
    const folded = !revision && a.state.folded.has(node);
    const bad = badUnder(a.state, node);
    const standing = folded ? (bad.length ? 'reopened' : 'in force') : revision?.status ?? 'unknown';
    const status = standing === 'in force' ? '' : ` [${standing}: rests on ${bad.join(', ')} marked wrong]`;
    out.push(`line ${n}: ${clip(lines[n - 1].trim(), 90)}`);
    out.push(`  written in session ${short(meta.session)} at ${meta.at} with ${meta.tool}${meta.agent ? ` by helper agent ${short(meta.agent)}` : ''}${status}`);
    const line = marksByLine(lines[n - 1])[0];
    const seen = new Set();
    const walk = (name, depth, pad) => {
      if (depth > 4 || seen.has(name)) return;
      seen.add(name);
      const links = a.state.nodes.get(name)?.links ?? {};
      const grounds = Object.entries(links).filter(([, ms]) => depth > 0 || ms.some(x => line.has(x)));
      for (const [g, ms] of (grounds.length ? grounds : Object.entries(links)).slice(0, 4)) {
        const fact = a.state.facts.get(g);
        const label = fact ? `${clip(fact.text, 110)}${fact.caveats.includes('outside') ? ' [outside]' : ''}${fact.wrong ? ` [marked wrong: ${clip(fact.why, 60)}]` : ''}` : nodeLabel(a.state, g);
        out.push(`${pad}took ${markWords(ms) || 'content'} from ${label}`);
        if (!fact) walk(g, depth + 1, `${pad}  `);
      }
    };
    walk(node, 0, '    ');
    const under = folded ? [...factsOf(a.state, node)] : [];
    const evidence = revision ? [...new Set(revision.grounds.evidence.map(base))].filter(x => x.startsWith('s_')) : under.filter(x => x.startsWith('s_')).sort((x, y) => Number(x.slice(2)) - Number(y.slice(2)));
    const caveats = revision ? new Set([...revision.grounds.caveats, ...revision.retained]) : new Set(under.flatMap(f => a.state.facts.get(f)?.caveats ?? []));
    if (evidence.length) out.push(`  the whole change rests on ${plural(evidence.length, 'source')} in all (${folded ? "from the record's folded history" : "the Caveat record's count"})${caveats.has('outside') ? ', some from outside the project' : ''}: ${evidence.join(', ')}`);
  }
  if (!m[2] && unrecorded) out.push(`${plural(unrecorded, 'line')} not recorded (written before ripple was on, by a person, or by a shell command).`);
  return out.join('\n') || 'No recorded lines there.';
}

// ---------- command line ----------

export async function main(argv, stdin = () => readFileSync(0, 'utf8')) {
  const [command, ...rest] = argv;
  if (command === 'hook') {
    const flag = name => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };
    const dir = flag('--record');
    if (!dir) { console.error('usage: ripple.mjs hook --record DIR [--load FILE]...'); return 0; }
    const load = rest.flatMap((x, i) => (x === '--load' ? [rest[i + 1]] : []));
    const ctx = { dir: resolve(dir), load };
    try {
      const out = await hook(ctx, JSON.parse(stdin()));
      if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
    } catch (error) {
      // A hook must never stop the agent's work; the failure goes in the record's folder.
      try { mkdirSync(ctx.dir, { recursive: true }); appendFileSync(join(ctx.dir, 'errors.log'), `${now()} ${String(error.stack ?? error).slice(0, 600)}\n`); } catch { /* nowhere to note it */ }
      console.error(`ripple hook: ${error.message ?? error}`);
    }
    return 0;
  }
  const [dirArg, match, ...more] = rest;
  const at = more.indexOf('because');
  const values = at >= 0 ? more.slice(0, at) : more;
  const reason = at >= 0 ? more.slice(at + 1).join(' ').trim() : '';
  const needsWhy = ['withdraw', 'reinstate', 'handled', 'keep'].includes(command);
  if (!dirArg || !['whatif', 'withdraw', 'reinstate', 'handled', 'keep', 'why', 'sources', 'brief'].includes(command)
    || (['whatif', 'why', 'withdraw', 'reinstate', 'handled', 'keep'].includes(command) && !match)
    || (needsWhy && !reason)) {
    console.error('usage: ripple.mjs whatif DIR MATCH [VALUE...] | withdraw DIR MATCH [VALUE...] because WHY | reinstate DIR MATCH because WHY | handled DIR MATCH because WHY | keep DIR PATH:LINE because WHY | why DIR PATH[:LINE] | sources DIR [WORDS] | brief DIR | hook --record DIR');
    return 2;
  }
  const dir = resolve(dirArg);
  if (!existsSync(recordFile(dir))) { console.error(`No ripple record there: ${recordFile(dir)}`); return 1; }
  try {
    if (command === 'whatif') console.log(await whatif(dir, match, values));
    else if (command === 'withdraw') console.log(await withdraw(dir, match, values, reason));
    else if (command === 'reinstate') console.log(await reinstate(dir, match, reason));
    else if (command === 'handled') console.log(await handled(dir, match, reason));
    else if (command === 'keep') console.log(await keepLine(dir, match, reason));
    else if (command === 'why') console.log(await why(dir, match));
    else if (command === 'sources') console.log(sourcesList(stateOf(readRecord(dir)), [match, ...more].filter(Boolean).join(' ')) || 'No sources recorded yet.');
    else console.log(await briefText({ dir }));
    return 0;
  } catch (error) {
    if (error instanceof NoteError) { console.error(error.message); return 1; }
    throw error;
  }
}

const startedHere = process.argv[1] && realpathSync(process.argv[1]) === realpathSync(SCRIPT);
if (startedHere) process.exitCode = await main(process.argv.slice(2));
