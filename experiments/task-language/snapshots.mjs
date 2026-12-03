import { createHash } from 'node:crypto';

// These are exact records in the demo's small document format, not a prose heuristic.
export const classifySnapshot = text => text === 'Runtime dependencies: none.' ? 1
  : text === 'Runtime dependencies: present.' ? 2 : 0;
const idOf = text => 'sha256-' + createHash('sha256').update(text, 'utf8').digest('hex');
const snapshotId = /^sha256-[a-f0-9]{64}$/;

export function snapshotBundle(bytes) {
  if (bytes.byteLength > 16_384) throw new Error('snapshot bundle exceeds 16384 bytes');
  const list = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  if (!Array.isArray(list) || list.length < 1 || list.length > 8) throw new Error('expected one to eight snapshots');
  const versions = new Set();
  return list.map(item => {
    if (!item || typeof item !== 'object' || Object.keys(item).length !== 2 ||
        !Number.isInteger(item.version) || item.version < 1 || item.version > 1000 ||
        versions.has(item.version) || typeof item.text !== 'string' ||
        item.text.length === 0 || item.text.length > 2048 || /[^ -~]/.test(item.text)) {
      throw new Error('each snapshot needs a unique version and one to 2048 printable ASCII characters');
    }
    versions.add(item.version);
    return Object.freeze({ version: item.version, id: idOf(item.text), classification: classifySnapshot(item.text) });
  });
}

export function snapshotRequest(bundle, version, doc) {
  if (typeof doc !== 'string' || !snapshotId.test(doc)) throw new Error('expected a SHA-256 snapshot ID');
  const match = bundle.find(entry => entry.version === version && entry.id === doc);
  return { version, doc, classification: match?.classification ?? 0 };
}
