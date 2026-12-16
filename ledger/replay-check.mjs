#!/usr/bin/env node
// Every recorded event must replay. A failed command, missing output, refused
// event or incomplete history cannot support a successful ledger check.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEvents } from '../kit/lib/explain.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function verifySnapshot(record, sequence) {
  if (record.sequence !== sequence || !isObject(record.snapshot) || record.snapshot.sequence !== sequence) {
    throw new Error(`replay returned an invalid sequence or snapshot at sequence ${sequence}`);
  }
  const ledger = record.snapshot.bindings?.ledger;
  if (!isObject(record.snapshot.bindings) || !isObject(ledger) || Object.keys(ledger).length === 0) {
    throw new Error(`replay returned no ledger bindings at sequence ${sequence}`);
  }
}

function verifyExit(result) {
  if (result.error) throw new Error(`replay could not run: ${result.error.message}`);
  if (result.signal) throw new Error(`replay stopped on ${result.signal}`);
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`replay exited with status ${result.status}: ${(result.stderr || '').trim()}`);
  }
}

// The CLI emits a growing snapshot after every event. Retain only the final
// bindings so a longer ledger cannot exhaust a fixed subprocess buffer.
export function replayChecker(eventsText) {
  const expected = parseEvents(eventsText);
  if (!expected.length) throw new Error('the project event record is empty');
  // Use the CLI's parser and physical-line convention, including blank lines.
  const lines = eventsText.split(/\r?\n/).flatMap((line, index) => line.trim() ? [index + 1] : []);
  let count = 0, initial = false, ledger;
  function accept(record) {
    if (!initial) {
      if (record?.record !== 'initial') throw new Error('replay did not return its initial record');
      verifySnapshot(record, 0);
      initial = true;
      return;
    }
    if (!isObject(record) || (record.record !== 'event' && record.record !== 'fatal')) {
      throw new Error('replay returned an unrecognized record');
    }
    if (record.record === 'fatal' || record.outcome !== 'accepted') {
      throw new Error(`line ${record.line}: ${record.event} ${JSON.stringify(record.payload ?? {})} was ${record.record === 'fatal' ? 'fatal' : `${record.outcome} (${record.origin}/${record.code}: ${record.message})`}`);
    }
    if (count >= expected.length) throw new Error(`replay returned ${count + 1} of ${expected.length} recorded events`);
    const wanted = expected[count];
    if (record.line !== lines[count] || record.event !== wanted.event || !isDeepStrictEqual(record.payload, wanted.payload)) {
      throw new Error(`replay event ${count + 1} does not match recorded line ${lines[count]} (${wanted.event})`);
    }
    verifySnapshot(record, count + 1);
    count++;
    ledger = record.snapshot.bindings.ledger;
  }
  function finish(result) {
    verifyExit(result);
    if (!initial) throw new Error('replay did not return its initial record');
    if (result.status !== 0) throw new Error(`replay exited with status ${result.status}`);
    if (count !== expected.length) throw new Error(`replay returned ${count} of ${expected.length} recorded events`);
    return { count, ledger };
  }
  return { accept, finish };
}

async function main() {
  const cli = path.join(here, '..', 'kit', 'bin', 'caveat.mjs');
  const eventsFile = path.join(here, 'events.jsonl');
  const runtime = process.argv.includes('--runtime') ? ['--runtime', process.argv[process.argv.indexOf('--runtime') + 1]] : [];
  const eventsText = readFileSync(eventsFile, 'utf8');
  const check = replayChecker(eventsText);
  const child = spawn(process.execPath, [cli, 'replay', ...runtime, path.join(here, 'project.cav'), eventsFile],
    { stdio: ['ignore', 'pipe', 'inherit'] });
  const closed = new Promise(resolve => {
    let error;
    child.once('error', cause => { error = cause; });
    child.once('close', (status, signal) => resolve({ status, signal, error }));
  });
  try {
    for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
      if (line) check.accept(JSON.parse(line));
    }
  } catch (error) {
    child.kill();
    await closed;
    throw error;
  }
  const { count, ledger } = check.finish(await closed);
  process.stdout.write(`${count} recorded events replay.\n`);
  for (const [name, value] of Object.entries(ledger)) {
    process.stdout.write(`  ledger.${name} = ${JSON.stringify(value)}\n`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(); }
  catch (error) {
    process.stderr.write(`Ledger replay failed: ${error.message}\n`);
    process.exitCode = 1;
  }
}
