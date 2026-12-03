import { createHash } from 'node:crypto';

export function snapshotBundle(bytes) {
  if (bytes.byteLength > 16_384) throw new Error('snapshot bundle exceeds 16384 bytes');
  const list = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  if (!Array.isArray(list) || list.length < 1 || list.length > 8) throw new Error('expected one to eight snapshots');
  const versions = new Set();
  return list.map(item => {
    if (!item || typeof item !== 'object' || Object.keys(item).length !== 2 ||
        !Number.isInteger(item.version) || item.version < 1 || item.version > 1000 ||
        versions.has(item.version) || typeof item.text !== 'string' || item.text.length === 0 || item.text.length > 2048 || /[^ -~]/.test(item.text)) {
      throw new Error('each snapshot needs a unique version and one to 2048 printable ASCII characters');
    }
    versions.add(item.version);
    const id = 'sha256-' + createHash('sha256').update(item.text, 'utf8').digest('hex');
    return { ...item, id };
  });
}
