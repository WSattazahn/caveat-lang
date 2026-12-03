// Draft checker. No release CLI or public package export.
const IDENT = '[A-Za-z_][A-Za-z0-9_]*';
const REPORT = new RegExp('^report (' + IDENT + ') \\{ (' + IDENT
  + '): "([A-Za-z0-9_-]{1,48})"( \\+ text\\(request\\.value\\))? \\};$');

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

  function block(name) {
    expect(name + ' {');
    const ops = [];
    let waiting = false, whole = false, ended = false;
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
        whole = true;
        continue;
      }
      const fail = /^fail "([ -!#-\[\]-~]{1,100})";$/.exec(row.text);
      if (fail) { ops.push(['fail', fail[1]]); ended = true; continue; }
      const report = REPORT.exec(row.text);
      if (!report) reject(row, 'unknown statement');
      if (!waiting) reject(row, 'report must follow a waiting check');
      const [, event, field, prefix, computed] = report;
      if (!sends.includes(event)) reject(row, agent + ' cannot report ' + event);
      const parameters = program.events.find(item => item.name === event)?.parameters;
      const revision = parameters?.find(item => item.name === 'revision');
      const payload = parameters?.filter(item => item.name !== 'revision');
      if (revision?.type !== 'number' || payload?.length !== 1 ||
          payload[0].name !== field || payload[0].type !== 'id') {
        reject(row, 'report fields do not match the Caveat program');
      }
      if (computed && !whole) reject(row, 'request.value must have a whole-number guard first');
      ops.push([computed ? 'receipt-number' : 'receipt-literal', event, field, prefix]);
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
