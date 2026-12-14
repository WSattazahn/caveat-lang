import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = /^[a-f0-9]{64}$/;

export function verifyTaskBinding(record, source, agent, component) {
  if (!record || record.schema !== 'caveat-experimental-task-binding/1' || record.status !== 'built' ||
      typeof record.taskSha256 !== 'string' || !digest.test(record.taskSha256) ||
      !Array.isArray(record.abilities) || record.abilities.length !== 0) {
    throw new Error('invalid checked task build record');
  }
  if (record.agent !== agent) throw new Error('checked task agent mismatch');
  if (record.programSha256 !== sha(source)) throw new Error('checked task program mismatch');
  if (record.componentSha256 !== sha(component)) throw new Error('checked task component mismatch');
}

// Preserve valid UTF-8 bytes exactly, including CRLF and any leading BOM.
export async function readUtf8(path) {
  const bytes = await readFile(path);
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error('Invalid UTF-8 in ' + basename(path));
  }
}

export async function checkedComponent(path, source, agent) {
  const binding = JSON.parse(await readUtf8(join(dirname(path), 'task-binding.json')));
  const bytes = await readFile(path);
  verifyTaskBinding(binding, source, agent, bytes);
  return bytes; // The engine receives these same bytes, not a path to reopen.
}
