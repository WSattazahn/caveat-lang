// Draft checker. No release CLI or public package export.
const IDENT = '[A-Za-z_][A-Za-z0-9_]*';
const SNAPSHOT_REPORT = new RegExp('^report (' + IDENT + ') \\{ (' + IDENT
  + '): score\\(snapshot\\), (' + IDENT + '): snapshot\\.id \\};$');
// Classified 1 = no dependencies; 2 = dependencies present. Unknown never reports.
const SNAPSHOT_SCORES = Object.freeze([90, 10]);
const REPORT = new RegExp('^report (' + IDENT + ') \\{ (.+) \\};$');
const REPORT_FIELD = new RegExp('^(' + IDENT + '): (.+)$');
// The only expression containing commas is if(...), whose operands are numbers.
const FIELD_SEPARATOR = new RegExp(', (?=' + IDENT + ': )');
const MAX_REPORT_FIELDS = 8;
const ID = /^"([A-Za-z0-9_-]{1,48})"( \+ text\(request\.value\))?$/;
const IF_NUMBER = /^if\(request\.value == (\d{1,5}), (\d{1,5}), (\d{1,5})\)$/;

export function checkTask(source, programName, program) {
  if (Buffer.byteLength(source, 'utf8') > 8192) throw new Error('task exceeds 8192 UTF-8 bytes');
  const rows = source.split(/\r?\n/).map((text, i) => ({ text: text.trim(), line: i + 1 }))
    .filter(row => row.text && !row.text.startsWith('#'));
  let cursor = 0;
  const next = () => rows[cursor++] ?? { text: '', line: source.split('\n').length };
  const reject = (row, message) => { throw new Error('task line ' + row.line + ': ' + message); };
  const expect = message => {
    const row = next();
    if (row.text !== message) reject(row, 'expected ' + message);
  };
  const header = next();
  const declared = /^program "([A-Za-z0-9_][A-Za-z0-9_.-]*\.cav)";$/.exec(header.text);
  if (!declared || declared[1] !== programName) reject(header, 'expected the explicitly supplied program name');
  const actor = next();
  const agent = new RegExp('^agent (' + IDENT + ');$').exec(actor.text)?.[1];
  const sends = program.agents?.find(item => item.name === agent)?.sends;
  if (!agent || !Array.isArray(sends)) reject(actor, 'unknown or missing agent');
  expect('abilities none;');

  function reportField(row, field, expression, whole) {
    const id = ID.exec(expression);
    const choice = IF_NUMBER.exec(expression);
    if (id && field.type === 'id') {
      if (id[2] && !whole) reject(row, 'request.value must have a whole-number guard first');
      return [id[2] ? 'receipt-number' : 'receipt-literal', field.name, id[1]];
    }
    if (field.type === 'number') {
      const inBounds = value => value >= field.min && value <= field.max;
      if (choice) {
        if (!whole) reject(row, 'request.value must have a whole-number guard first');
        const [pivot, yes, no] = choice.slice(1).map(Number);
        if (pivot < whole[0] || pivot > whole[1] || whole[0] === whole[1]) {
          reject(row, 'both if branches must be reachable within the input bounds');
        }
        if (![yes, no].every(inBounds)) reject(row, 'if result is outside the declared event field bounds');
        return ['number-if', field.name, pivot, yes, no];
      }
      if (expression === 'request.value') {
        if (!whole) reject(row, 'request.value must have a whole-number guard first');
        if (!whole.every(inBounds)) reject(row, 'request.value guard is outside the declared event field bounds');
        return ['number-request', field.name];
      }
      if (/^\d{1,5}$/.test(expression)) {
        const value = Number(expression);
        if (!inBounds(value)) reject(row, 'literal is outside the declared event field bounds');
        return ['number-literal', field.name, value];
      }
    }
    reject(row, 'report fields or value types do not match the Caveat program');
  }

  function block(name) {
    expect(name + ' {');
    const ops = [];
    let waiting = false, whole, ended = false;
    for (;;) {
      const row = next();
      if (row.text === '}') break;
      if (!row.text || ended || ops.length === 16) reject(row, 'expected end of block or one terminal statement');
      if (row.text === 'require waiting;') {
        ops.push(['waiting']);
        waiting = true;
        continue;
      }
      const range = /^require whole request\.value between (\d{1,5}) and (\d{1,5});$/.exec(row.text);
      if (range) {
        const lo = Number(range[1]), hi = Number(range[2]);
        if (lo > hi || hi > 10000) reject(row, 'invalid whole-number range');
        ops.push(['whole', lo, hi]);
        whole = whole ? [Math.max(whole[0], lo), Math.min(whole[1], hi)] : [lo, hi];
        if (whole[0] > whole[1]) reject(row, "whole-number guards cannot both pass");
        continue;
      }
      const fail = /^fail "([ -!#-\[\]-~]{1,100})";$/.exec(row.text);
      if (fail) { ops.push(['fail', fail[1]]); ended = true; continue; }
      const snapshot = SNAPSHOT_REPORT.exec(row.text);
      if (snapshot) {
        const [, event, numberField, idField] = snapshot;
        if (!waiting) reject(row, 'report must follow a waiting check');
        if (!sends.includes(event)) reject(row, agent + ' cannot report ' + event);
        const fields = program.events.find(item => item.name === event)?.parameters ?? [];
        const revision = fields.find(f => f.name === 'revision');
        const number = fields.find(f => f.name === numberField);
        const id = fields.find(f => f.name === idField);
        if (fields.length !== 3 || revision?.type !== 'number' || number?.type !== 'number'
            || id?.type !== 'id' || numberField === 'revision' || idField === 'revision') {
          reject(row, 'snapshot report needs a number and ID in addition to revision');
        }
        if (!SNAPSHOT_SCORES.every(value => value >= number.min && value <= number.max)) {
          reject(row, 'snapshot scores do not fit the declared event bounds');
        }
        ops.push(['snapshot-score', event, numberField, idField, ...SNAPSHOT_SCORES]);
        ended = true;
        continue;
      }
      const report = REPORT.exec(row.text);
      if (!report) reject(row, 'unknown statement');
      if (!waiting) reject(row, 'report must follow a waiting check');
      const [, event, body] = report;
      if (!sends.includes(event)) reject(row, agent + ' cannot report ' + event);
      const parameters = program.events.find(item => item.name === event)?.parameters;
      const revision = parameters?.find(item => item.name === 'revision');
      const payload = parameters?.filter(item => item.name !== 'revision');
      const fields = body.split(FIELD_SEPARATOR).map(text => REPORT_FIELD.exec(text));
      if (fields.length > MAX_REPORT_FIELDS) reject(row, 'report exceeds 8 fields');
      const names = fields.map(field => field?.[1]);
      if (revision?.type !== 'number' || fields.some(field => !field) ||
          new Set(names).size !== fields.length || payload?.length !== fields.length ||
          names.some(name => !payload.some(field => field.name === name))) {
        reject(row, 'report fields do not match the Caveat program');
      }
      const encoded = fields.map(([, name, expression]) =>
        reportField(row, payload.find(field => field.name === name), expression, whole));
      if (encoded.length === 1 && ['receipt-number', 'receipt-literal', 'number-if'].includes(encoded[0][0])) {
        const [kind, ...operands] = encoded[0];
        ops.push([kind, event, ...operands]);
      } else {
        ops.push(['report', event, encoded.length, ...encoded.flat()]);
      }
      ended = true;
    }
    if (!ended) reject(rows[cursor - 1], 'expected a terminal report or fail');
    return ops;
  }
  const perform = block('perform');
  const lookup = block('lookup');
  if (cursor < rows.length) reject(rows[cursor], 'unexpected trailing source');
  return { agent, perform, lookup };
}

export function encodeTask(task) {
  return [task.perform, task.lookup].map(ops => ops.map(op => op.join('\t')).join('\n')).join('\n\n');
}
