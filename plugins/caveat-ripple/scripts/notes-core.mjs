#!/usr/bin/env node
// notes-core.mjs: one-line decision notes in, a checked Caveat record out.
//
// The notes file is the source. Every command rebuilds the program and its
// events from the whole file and replays them on the installed caveat-lang
// runtime. Answers come from the runtime's own reports (explain, undo list),
// not from this script's bookkeeping. Same notes, same bytes.
//
//   node notes-core.mjs add FILE "LINE"    check LINE; append it only if accepted
//   node notes-core.mjs build FILE [DIR]   write DIR/notes.cav and DIR/events.jsonl
//   node notes-core.mjs rethink FILE       decisions waiting to be rethought
//   node notes-core.mjs why FILE NAME      what a decision rests on
//   node notes-core.mjs check FILE         replay the whole file, report problems
//
// Note lines (a # line or a blank line is ignored):
//   fact NAME: TEXT [(caveat CAVEAT: WHY)]...
//   decide NAME because GROUND, GROUND [keeping CAVEAT, CAVEAT]: TEXT
//   wrong FACT: REASON
//   back FACT: REASON
// A GROUND is a fact or an earlier decision. Names: lowercase letters,
// digits and single underscores, starting with a letter.
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadRuntimeFromDirectory } from 'caveat-lang/node';
import { explain, undoList } from 'caveat-lang/explain';

const NAME = '[a-z](?:[a-z0-9]|_(?!_))*';
const NAME_ONLY = new RegExp(`^${NAME}$`);
const CAVEAT_TAIL = new RegExp(`\\s*\\(caveat (${NAME}): ([^()]+)\\)\\s*$`);
const LINE_FORMS = {
  fact: new RegExp(`^fact (${NAME}):\\s*(.+)$`),
  decide: new RegExp(`^decide (${NAME})( instead)? because ([^:]+?)(?: keeping ([^:]+?))?:\\s*(.+)$`),
  doubt: new RegExp(`^doubt (${NAME})((?:\\s*\\(caveat ${NAME}: [^()]+\\))+)\\s*$`),
  wrong: new RegExp(`^wrong (${NAME}):\\s*(.+)$`),
  back: new RegExp(`^back (${NAME}):\\s*(.+)$`),
};
const MAX_NAME = 48;

export class NoteError extends Error {}

const quote = text => `"${text.replace(/\\/g, '/').replace(/"/g, "'")}"`;
const list = text => text.split(',').map(part => part.trim()).filter(Boolean);
const checkName = (name, what) => {
  if (!NAME_ONLY.test(name) || name.length > MAX_NAME) {
    throw new NoteError(`"${name}" is not a usable ${what} name: lowercase letters, digits and single underscores, up to ${MAX_NAME} characters.`);
  }
};

// One note line to a note object; throws NoteError with a plain reason.
export function parseLine(raw) {
  const line = raw.trim();
  if (line === '' || line.startsWith('#')) return null;
  const word = line.split(' ', 1)[0];
  const form = LINE_FORMS[word];
  if (!form) throw new NoteError(`A note starts with fact, decide, doubt, wrong or back, not "${word}".`);
  const match = form.exec(line);
  if (!match) throw new NoteError(`This ${word} line does not have the expected shape. Write: ${usage(word)}`);
  if (word === 'fact') {
    let text = match[2];
    const caveats = [];
    for (let tail = CAVEAT_TAIL.exec(text); tail; tail = CAVEAT_TAIL.exec(text)) {
      caveats.unshift({ name: tail[1], why: tail[2].trim() });
      text = text.slice(0, tail.index);
    }
    if (text.trim() === '') throw new NoteError('A fact needs words saying what was observed.');
    for (const { name } of caveats) checkName(name, 'caveat');
    return { kind: 'fact', name: match[1], text: text.trim(), caveats };
  }
  if (word === 'decide') {
    const grounds = list(match[3]);
    const keeping = match[4] ? list(match[4]) : [];
    for (const name of [...grounds, ...keeping]) checkName(name, 'ground or caveat');
    if (grounds.length === 0) throw new NoteError('A decision needs at least one ground after "because".');
    return { kind: 'decide', name: match[1], instead: Boolean(match[2]), grounds, keeping, text: match[5].trim() };
  }
  if (word === 'doubt') {
    const caveats = [];
    let text = match[2];
    for (let tail = CAVEAT_TAIL.exec(text); tail; tail = CAVEAT_TAIL.exec(text)) {
      caveats.unshift({ name: tail[1], why: tail[2].trim() });
      text = text.slice(0, tail.index);
    }
    return { kind: 'doubt', name: match[1], caveats, text: caveats.map(c => c.why).join('; ') };
  }
  return { kind: word, name: match[1], text: match[2].trim() };
}

function usage(word) {
  return {
    fact: 'fact NAME: what was observed (caveat NAME: why it may not hold)',
    decide: 'decide NAME [instead] because GROUND, GROUND keeping CAVEAT: what is decided',
    doubt: 'doubt FACT (caveat NAME: why it may not hold)',
    wrong: 'wrong FACT: why it turned out wrong',
    back: 'back FACT: why it stands again',
  }[word];
}

// Every note line, in order, with its line number. Throws on the first bad line.
export function parseNotes(text) {
  const notes = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    try {
      const note = parseLine(raw);
      if (note) notes.push({ ...note, line: index + 1 });
    } catch (error) {
      if (error instanceof NoteError) throw new NoteError(`line ${index + 1}: ${error.message}`);
      throw error;
    }
  });
  return notes;
}

// The notes as a program and its events. Checks the order rules the runtime
// cannot see (a ground must exist before it is cited); the runtime checks the rest.
export function compile(notes) {
  const facts = new Map();      // name -> { text, caveats, wrong, wrongs, backs }
  const decisions = new Map();  // name -> { decides, grounds:Set }
  const caveats = new Map();    // name -> why
  const events = [];            // { event, line, note }
  const lines = [];
  const reasons = new Map();    // reason evidence name -> the note's words

  for (const note of notes) {
    const at = `line ${note.line}`;
    const fail = message => { throw new NoteError(`${at}: ${message}`); };
    if (note.kind === 'fact') {
      checkName(note.name, 'fact');
      if (facts.has(note.name) || decisions.has(note.name) || caveats.has(note.name)) fail(`the name ${note.name} is already used.`);
      for (const { name, why } of note.caveats) {
        if (facts.has(name) || decisions.has(name) || name === note.name) fail(`the caveat name ${name} is already used for a fact or decision.`);
        if (!caveats.has(name)) caveats.set(name, why);
      }
      facts.set(note.name, { text: note.text, caveats: note.caveats.map(c => c.name), wrong: false, wrongs: 0, backs: 0, wrongAt: new Map(), backAt: new Map() });
      events.push({ event: `n__${note.name}`, note });
    } else if (note.kind === 'decide') {
      checkName(note.name, 'decision');
      if (facts.has(note.name) || caveats.has(note.name)) fail(`the name ${note.name} is already used for a fact or caveat.`);
      for (const ground of note.grounds) {
        if (ground === note.name) fail(`${note.name} cannot rest on itself.`);
        if (facts.has(ground)) {
          if (facts.get(ground).wrong) fail(`${ground} is marked wrong. Rest on something else, or write "back ${ground}: ..." first.`);
        } else if (!decisions.has(ground)) {
          fail(`${ground} is not a fact or decision noted above.`);
        }
      }
      for (const caveat of note.keeping) {
        if (!caveats.has(caveat)) fail(`${caveat} is not a caveat noted on any fact above.`);
      }
      if (note.instead) {
        if (!decisions.has(note.name)) fail(`${note.name} has not been decided before, so there is nothing to decide instead of. Leave out "instead".`);
        if (!note.grounds.some(g => facts.has(g))) fail('A decision made instead of another needs at least one fact among its grounds, to say why it replaced the old one.');
      }
      const decision = decisions.get(note.name) ?? { decides: 0, grounds: new Set() };
      decision.decides += 1;
      for (const ground of note.grounds) decision.grounds.add(ground);
      decisions.set(note.name, decision);
      events.push({ event: `d__${note.name}__${decision.decides}`, note });
    } else if (note.kind === 'doubt') {
      const fact = facts.get(note.name);
      if (!fact) fail(decisions.has(note.name) ? `${note.name} is a decision. Doubt the fact it rested on instead.` : `${note.name} is not a fact noted above.`);
      for (const { name, why } of note.caveats) {
        if (facts.has(name) || decisions.has(name)) fail(`the caveat name ${name} is already used for a fact or decision.`);
        if (fact.caveats.includes(name)) fail(`${note.name} already carries the caveat ${name}.`);
        if (!caveats.has(name)) caveats.set(name, why);
        fact.caveats.push(name);
      }
      fact.doubts = (fact.doubts ?? 0) + 1;
      events.push({ event: `q__${note.name}__${fact.doubts}`, note });
    } else {
      const fact = facts.get(note.name);
      if (!fact) fail(decisions.has(note.name)
        ? `${note.name} is a decision. Mark the fact it rested on wrong instead.`
        : `${note.name} is not a fact noted above.`);
      if (note.kind === 'wrong') {
        if (fact.wrong) fail(`${note.name} is already marked wrong.`);
        fact.wrong = true;
        fact.wrongs += 1;
        fact.wrongAt.set(note.line, fact.wrongs);
        events.push({ event: `w__${note.name}__${fact.wrongs}`, note });
      } else {
        if (!fact.wrong) fail(`${note.name} is not marked wrong, so there is nothing to take back.`);
        fact.wrong = false;
        fact.backs += 1;
        fact.backAt.set(note.line, fact.backs);
        events.push({ event: `b__${note.name}__${fact.backs}`, note });
      }
    }
  }

  const decideLines = [...decisions.values()].reduce((n, d) => n + d.decides, 0);
  if (decideLines > 1024) {
    throw new NoteError(`These notes hold ${decideLines} decide lines; one notes file holds at most 1024. Start a new notes file for new work.`);
  }

  // Which decisions rest on a fact, directly or through other decisions.
  const restsOn = (decision, fact, seen = new Set()) => {
    if (seen.has(decision)) return false;
    seen.add(decision);
    for (const ground of decisions.get(decision).grounds) {
      if (ground === fact) return true;
      if (decisions.has(ground) && restsOn(ground, fact, seen)) return true;
    }
    return false;
  };

  lines.push('# Generated by notes.mjs from a notes file. Edit the notes, not this program.');
  for (const [name, why] of caveats) {
    lines.push(`caveat ${name} consequence material;`);
    lines.push(`evidence ${name}__why from ${quote(why)};`);
  }
  // Each series holds exactly the revisions its notes make: the runtime caps the
  // whole program's declared history at 1024 revisions.
  for (const [name, { decides }] of decisions) lines.push(`decisions ${name} limit ${decides};`);
  const revealedWhy = new Set();
  for (const { event, note } of events) {
    lines.push('');
    lines.push(`# line ${note.line}: ${note.kind} ${note.name}`);
    if (note.kind === 'fact') {
      lines.push(`evidence ${note.name} from ${quote(note.text)};`);
      lines.push(`event ${event};`);
      lines.push(`on ${event} reveal ${note.name};`);
      for (const { name } of note.caveats) {
        if (!revealedWhy.has(name)) {
          lines.push(`on ${event} reveal ${name}__why;`);
          revealedWhy.add(name);
        }
        lines.push(`on ${event} qualify ${note.name} with ${name};`);
      }
    } else if (note.kind === 'decide') {
      const cited = note.grounds.map(g => (facts.has(g) ? `qualified(1, ${g})` : `committed(${g})`)).join(', ');
      const kept = note.keeping.length ? ` retaining ${note.keeping.map(c => `${c} because ${c}__why`).join(', ')}` : '';
      lines.push(`event ${event};`);
      if (note.instead) {
        const reason = note.grounds.find(g => facts.has(g));
        lines.push(`on ${event} when committed(${note.name}) and not reopened(${note.name}) reopen ${note.name} because ${reason};`);
      }
      lines.push(`on ${event} commit ${note.name} because enough citing ${cited}${kept};`);
    } else if (note.kind === 'doubt') {
      lines.push(`event ${event};`);
      for (const { name } of note.caveats) {
        if (!revealedWhy.has(name)) {
          lines.push(`on ${event} reveal ${name}__why;`);
          revealedWhy.add(name);
        }
        lines.push(`on ${event} qualify ${note.name} with ${name};`);
      }
      for (const [decision] of decisions) {
        if (restsOn(decision, note.name)) {
          lines.push(`on ${event} when committed(${decision}) and not reopened(${decision}) and in_basis(${decision}, ${note.name}) reopen ${decision} because ${note.name};`);
        }
      }
    } else if (note.kind === 'wrong') {
      const reason = `${note.name}__wrong${facts.get(note.name).wrongAt.get(note.line)}`;
      reasons.set(reason, note.text);
      lines.push(`evidence ${reason} from ${quote(note.text)};`);
      lines.push(`event ${event};`);
      lines.push(`on ${event} reveal ${reason};`);
      lines.push(`on ${event} withdraw ${note.name} because ${reason};`);
      for (const [decision] of decisions) {
        if (restsOn(decision, note.name)) {
          lines.push(`on ${event} when committed(${decision}) and not reopened(${decision}) and in_basis(${decision}, ${note.name}) reopen ${decision} because ${note.name};`);
        }
      }
    } else {
      const reason = `${note.name}__back${facts.get(note.name).backAt.get(note.line)}`;
      reasons.set(reason, note.text);
      lines.push(`evidence ${reason} from ${quote(note.text)};`);
      lines.push(`event ${event};`);
      lines.push(`on ${event} reveal ${reason};`);
      lines.push(`on ${event} reinstate ${note.name} because ${reason};`);
    }
  }
  const source = `${lines.join('\n')}\n`;
  const eventsText = events.map(({ event }) => `${JSON.stringify({ event })}\n`).join('');
  return { source, events, eventsText, facts, decisions, caveats, reasons };
}

let runtimePromise;
const runtime = () => (runtimePromise ??= loadRuntimeFromDirectory());

// Replays the compiled notes. Returns the snapshot, each event's outcome and the runtime's reports.
export async function replay(compiled) {
  const caveat = await runtime();
  let session;
  try {
    session = caveat.open(compiled.source);
  } catch (error) {
    throw new NoteError(`The runtime did not load the program built from these notes: ${error.message}`);
  }
  try {
    const outcomes = [];
    for (const { event, note } of compiled.events) {
      const outcome = session.dispatch(event);
      outcomes.push({ note, event, outcome });
    }
    const snapshot = session.snapshot();
    const input = compiled.events.map(({ event }) => ({ event, payload: {} }));
    return { snapshot, outcomes, report: explain(snapshot, input), undo: undoList(snapshot) };
  } finally {
    session.close();
  }
}

const plainRefusal = (note, outcome) => {
  if (outcome.code === 'decision_in_force') return `${note.name} is still in force. To replace it, write "decide ${note.name} instead because ...".`;
  return `the runtime refused it (${outcome.origin}/${outcome.code}: ${outcome.message})`;
};

const factText = (compiled, name) => {
  const base = name.replace(/@\d+$/, '');
  if (compiled.facts.has(base)) return compiled.facts.get(base).text;
  if (compiled.reasons.has(base)) return compiled.reasons.get(base);
  const why = /^(.*)__why$/.exec(base);
  if (why && compiled.caveats.has(why[1])) return `why caveat ${why[1]} is kept: ${compiled.caveats.get(why[1])}`;
  return null;
};

const latestRevision = (report, decision) => {
  const series = report.decisions.find(s => s.name === decision);
  return series && series.revisions.length ? series.revisions[series.revisions.length - 1] : null;
};

// The answer to one accepted note, from the runtime's reports.
export function answer(compiled, result, index) {
  const { note } = compiled.events[index];
  const sequence = index + 1;
  if (note.kind === 'fact') {
    return note.caveats.length
      ? `Saved fact ${note.name}, with caveat ${note.caveats.map(c => c.name).join(', ')}.`
      : `Saved fact ${note.name}.`;
  }
  if (note.kind === 'decide') {
    const revision = latestRevision(result.report, note.name);
    const facts = revision.grounds.evidence.filter(e => !/__(why|wrong\d+|back\d+)$/.test(e));
    const kept = note.keeping.length ? ` Keeping: ${note.keeping.join(', ')}.` : '';
    const carriedNames = revision.retained.filter(c => compiled.caveats.has(c) && !note.keeping.includes(c));
    const carried = carriedNames.length ? ` Carried from the revision before: ${carriedNames.join(', ')}.` : '';
    const replaced = note.instead ? result.report.decisions.find(x => x.name === note.name).revisions
      .filter(r => r.history.some(h => h.change === 'reopened' && h.sequence === sequence)).map(r => r.id) : [];
    const instead = replaced.length ? ` It replaces ${replaced.join(', ')}.` : '';
    return `Saved ${revision.id}. It rests on: ${facts.join(', ')}.${kept}${carried}${instead}`;
  }
  if (note.kind === 'wrong' || note.kind === 'doubt') {
    const verb = note.kind === 'wrong' ? `Marked ${note.name} wrong` : `Noted doubt on ${note.name} (${note.caveats.map(c => c.name).join(', ')})`;
    const reopened = result.report.decisions.flatMap(series => series.revisions
      .filter(r => r.history.some(h => h.change === 'reopened' && h.sequence === sequence))
      .map(r => r.id));
    return reopened.length
      ? `${verb}. Rethink: ${reopened.join(', ')}.`
      : `${verb}. Nothing in force rested on it.`;
  }
  const waiting = result.report.decisions
    .map(series => series.revisions[series.revisions.length - 1])
    .filter(r => r && r.status === 'reopened' && r.withdrawn.some(w => w.evidence.replace(/@\d+$/, '') === note.name))
    .map(r => r.id);
  return waiting.length
    ? `${note.name} stands again. Nothing reopens or closes by itself. Reopened because of it, to decide again if they still hold: ${waiting.join(', ')}.`
    : `${note.name} stands again. Nothing was waiting on it.`;
}

export function rethink(compiled, result) {
  const out = [];
  for (const series of result.report.decisions) {
    const revision = series.revisions[series.revisions.length - 1];
    if (!revision) continue;
    if (revision.status === 'reopened') {
      const change = [...revision.history].reverse().find(h => h.change === 'reopened');
      const withdrawn = revision.withdrawn.map(w => `${w.evidence} marked wrong (${factText(compiled, w.because) ?? w.because})`);
      const doubts = change.caveats.filter(c => c !== 'withdrawn' && compiled.caveats.has(c)).map(c => `${c} (${compiled.caveats.get(c)})`);
      const parts = [...withdrawn, ...(doubts.length ? [`doubts on ${change.because.join(', ')}: ${doubts.join(', ')}`] : [])];
      out.push(`${revision.id} reopened at note ${change.sequence}: ${parts.join('; ') || change.because.join(', ')}`);
    } else if (revision.status === 'in force' && revision.withdrawn.length) {
      out.push(`${revision.id} in force but rests on ${revision.withdrawn.map(w => w.evidence).join(', ')}, marked wrong`);
    }
  }
  return out.length ? `Rethink:\n  ${out.join('\n  ')}` : 'Nothing to rethink.';
}

export function why(compiled, result, decision) {
  if (!compiled.decisions.has(decision)) throw new NoteError(`${decision} is not a decision in these notes.`);
  const revision = latestRevision(result.report, decision);
  if (!revision) return `${decision} has no accepted decision yet.`;
  const out = [`${revision.id} is ${revision.status}.`];
  for (const evidence of revision.grounds.evidence) {
    if (/__why$/.test(evidence)) continue;
    const text = factText(compiled, evidence);
    const withdrawn = revision.withdrawn.find(w => w.evidence === evidence);
    out.push(`  rests on ${evidence}${text ? `: ${text}` : ''}${withdrawn ? `  [marked wrong: ${factText(compiled, withdrawn.because) ?? withdrawn.because}]` : ''}`);
  }
  if (revision.grounds.caveats.length) out.push(`  caveats on its grounds: ${revision.grounds.caveats.join(', ')}`);
  const lastDecide = [...compiled.events].reverse().find(e => e.note.kind === 'decide' && e.note.name === decision);
  const keeping = lastDecide ? lastDecide.note.keeping : [];
  for (const caveat of revision.retained.filter(c => compiled.caveats.has(c))) {
    const how = keeping.includes(caveat) ? 'keeping on purpose' : 'carried from the revision before';
    out.push(`  ${how}: ${caveat} (${compiled.caveats.get(caveat)})`);
  }
  const earlier = result.report.decisions.find(s => s.name === decision).revisions.length - 1;
  if (earlier) out.push(`  ${earlier} earlier revision(s); run explain on the built program for them.`);
  return out.join('\n');
}

const refusedLines = (result) => result.outcomes
  .filter(({ outcome }) => outcome.outcome !== 'accepted')
  .map(({ note, outcome }) => `line ${note.line}: ${plainRefusal(note, outcome)}`);

async function main(argv) {
  const [command, file, extra] = argv;
  if (!command || !file) {
    console.error('usage: notes.mjs add FILE "LINE" | build FILE [DIR] | rethink FILE | why FILE NAME | check FILE');
    return 2;
  }
  const existing = existsSync(file) ? readFileSync(file, 'utf8') : '';
  try {
    if (command === 'add') {
      if (!extra || extra.includes('\n')) throw new NoteError('add takes exactly one note line.');
      let note;
      try { note = parseLine(extra); } catch (error) {
        if (error instanceof NoteError) throw new NoteError(`Not added: ${error.message}`);
        throw error;
      }
      if (!note) throw new NoteError('That line is empty or a comment; nothing to add.');
      const joined = existing === '' || existing.endsWith('\n') ? existing : `${existing}\n`;
      const candidate = `${joined}${extra.trim()}\n`;
      let compiled;
      try {
        compiled = compile(parseNotes(candidate));
      } catch (error) {
        if (error instanceof NoteError) throw new NoteError(`Not added: ${error.message.replace(/^line \d+: /, '')}`);
        throw error;
      }
      const result = await replay(compiled);
      const refused = refusedLines(result);
      const lastLine = candidate.split('\n').length - 1;
      const own = result.outcomes.findIndex(o => o.note.line === lastLine);
      if (refused.length) {
        const mine = result.outcomes[own];
        const earlier = refused.filter(r => !r.startsWith(`line ${lastLine}:`));
        if (earlier.length) throw new NoteError(`The notes file already has refused lines; run check:\n  ${earlier.join('\n  ')}`);
        throw new NoteError(`Not added: ${plainRefusal(mine.note, mine.outcome)}`);
      }
      appendFileSync(file, `${joined === existing ? '' : '\n'}${extra.trim()}\n`);
      console.log(answer(compiled, result, own));
      return 0;
    }
    const compiled = compile(parseNotes(existing));
    if (command === 'build') {
      const dir = extra ?? '.';
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'notes.cav'), compiled.source);
      writeFileSync(join(dir, 'events.jsonl'), compiled.eventsText);
      console.log(`Wrote ${join(dir, 'notes.cav')} and ${join(dir, 'events.jsonl')} (${compiled.events.length} events). Check them with: caveat explain ${join(dir, 'notes.cav')} ${join(dir, 'events.jsonl')}`);
      return 0;
    }
    const result = await replay(compiled);
    const refused = refusedLines(result);
    if (command === 'check') {
      if (refused.length) { console.log(`Refused:\n  ${refused.join('\n  ')}`); return 1; }
      console.log(`${compiled.events.length} notes replay with nothing refused.`);
      return 0;
    }
    if (refused.length) console.log(`Warning, refused lines (run check):\n  ${refused.join('\n  ')}`);
    if (command === 'rethink') { console.log(rethink(compiled, result)); return 0; }
    if (command === 'why') { console.log(why(compiled, result, extra)); return 0; }
    throw new NoteError(`Unknown command ${command}.`);
  } catch (error) {
    if (error instanceof NoteError) { console.log(error.message); return 1; }
    throw error;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = await main(process.argv.slice(2));
}
