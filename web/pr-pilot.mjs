import { loadRuntime } from './caveat-session.js';
import { collect } from './pr-pilot-github.mjs';
import { demo, choices, formatterReplay, parseNumbers, replay } from './pr-pilot-model.mjs';

const el = id => document.getElementById(id);
const node = (type, text, className) => {
  const n = document.createElement(type);
  if (text) n.textContent = text;
  if (className) n.className = className;
  return n;
};
const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
const statuses = { review: 'Review', retained: 'Still supported', gap: 'Unresolved', other: 'No pass' };
const labels = new Map([
  ['success', 'Passed'], ['failure', 'Failed'], ['cancelled', 'Cancelled'],
  ['timed_out', 'Timed out'], ['pending', 'Pending'], ['ambiguous', 'Conflicting'],
  ['neutral', 'Neutral'], ['skipped', 'Skipped'], ['action_required', 'Action needed'],
  ['stale', 'Stale'], ['startup_failure', 'Startup failed'],
]);
let runtime, data, controller;
let simulating = false;
const selected = new Set();

function link(url, label) {
  const a = node('a', label + ' ↗');
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}

// Keep this replay independent of the visitor's form, import and check scope.
function showExample(dispute) {
  const results = formatterReplay(runtime, dispute);
  const reopened = results.find(r => r.status === 'review');
  el('example-runs').replaceChildren(...results.map(({ row, status }) => {
    const line = node('div', '', 'case-line');
    const record = node('div');
    const job = link(row.log, '#' + row.pr);
    job.setAttribute('aria-label', 'Open the original job log for Cline PR #' + row.pr);
    record.append(job, node('span', 'Passed', 'pass'));
    const files = node('span', row.files.toLocaleString('en-US'), 'files');
    files.append(node('span', ' files checked', 'visually-hidden'));
    line.append(record, files, node('span', status === 'review' ? 'Review' : 'Supported', 'decision ' + status));
    return line;
  }));
  el('case').classList.toggle('disputed', !!reopened);
  el('case-result').textContent = reopened ? 'Review #' + reopened.row.pr + ' only' : 'Both approvals stand';
  el('case-detail').textContent = reopened
    ? 'Caveat reopened the first approval and kept the original pass on record. The pass on #15566 still stands.'
    : 'Assume each approval relied on its own passing check. Dispute the first pass to see what changes.';
  el('dispute-run').textContent = reopened ? 'Reset example' : 'Dispute the pass on #15520';
  el('dispute-run').onclick = () => showExample(!reopened);
}

function resultRow({ row, check, status, journal, grounds }, expanded) {
  const item = node('li');
  item.dataset.pr = row.pr;
  item.dataset.status = status;
  if (journal) {
    const box = node('input');
    box.type = 'checkbox';
    box.checked = selected.has(row.pr);
    box.setAttribute('aria-label', 'Include PR #' + row.pr + ' in the dispute');
    box.onchange = () => {
      if (box.checked) selected.add(row.pr);
      else selected.delete(row.pr);
      render();
      el('rows').querySelector('[data-pr="' + row.pr + '"] input')?.focus({ preventScroll: true });
    };
    item.append(box);
  }
  const details = node('details');
  details.open = expanded;
  const heading = node('summary');
  const title = node('span', '', 'title');
  title.append(node('b', '#' + row.pr), node('bdi', row.title));
  const result = row.error ? 'Unavailable' : !check ? 'No record' : labels.get(check.conclusion) || check.conclusion;
  heading.append(title, node('span', result, 'result'), node('span', statuses[status], 'badge ' + status));
  details.append(heading);
  const branch = row.base ? ' into ' + row.base : '';
  details.append(node('p', 'Merged ' + row.merged_at + branch + ' · Head ' + row.head));
  if (check) {
    const finished = check.completed_at ? ' · Completed ' + check.completed_at : '';
    details.append(node('p', check.app + ' · ' + check.name + finished));
  }
  if (journal) {
    const reason = status === 'review'
      ? 'The selected pass was withdrawn. Caveat reopened the approval and kept the original grounds.'
      : 'This pass still supports the simulated approval.';
    details.append(node('p', reason));
    details.append(node('p', 'Caveat journal · ' + journal.map(e => e.change).join(' → ') +
      ' · Original grounds ' + grounds.join(', ') + ' for PR #' + row.pr));
  } else {
    details.append(node('p', row.error || (status === 'gap'
      ? 'No conclusive result for this check at merge. Verify the original run.'
      : 'This check did not pass. There is no positive evidence to withdraw.')));
  }
  const url = 'https://github.com/' + data.repo;
  details.append(link(url + '/pull/' + row.pr, 'Open PR'));
  if (check?.id) {
    const path = check.action ? '/actions/runs/' + check.action + '/job/' + check.id :
      '/pull/' + row.pr + '/checks?check_run_id=' + check.id;
    details.append(link(url + path, 'Check run #' + check.id));
  }
  if (data.demo) details.append(link(url + '/blob/main/actions/pr-ledger/README.md', 'Ledger example'));
  item.append(details);
  return item;
}

function render() {
  const expanded = new Set([...el('rows').querySelectorAll('details[open]')].map(d => +d.parentElement.dataset.pr));
  const results = replay(runtime, data.rows, el('check').value, simulating ? selected : new Set());
  const count = status => results.filter(r => r.status === status).length;
  const review = count('review');
  const passes = review + count('retained');
  const gaps = count('gap');
  const other = count('other');
  el('rows').replaceChildren(...results.map(r => resultRow(r, expanded.has(r.row.pr))));
  el('all').checked = passes > 0 && selected.size === passes;
  el('all').indeterminate = selected.size > 0 && selected.size < passes;
  el('all').disabled = passes === 0;
  el('scopeLabel').textContent = selected.size + ' of ' + passes + ' passes selected';
  el('after').disabled = !selected.size;
  el('before').setAttribute('aria-pressed', String(!simulating));
  el('after').setAttribute('aria-pressed', String(simulating));
  el('summary').classList.toggle('active', simulating);
  el('headline').textContent = simulating ? plural(review, 'PR') + ' to review'
    : passes + ' of ' + results.length + ' with a passing result';
  el('counts').textContent = count('retained') + ' supported · ' + gaps + ' unresolved · ' + other + ' without a pass';
  el('explanation').textContent = !passes ? 'No passing evidence to dispute. Check missing results before drawing conclusions.'
    : !selected.size ? 'Select at least one passing run to test the effect of a withdrawal.'
    : simulating ? 'Reopened ' + results.filter(r => r.status === 'review').map(r => '#' + r.row.pr).join(', ') +
      '. This assumes each selected pass supported the merge. Verify the original runs.'
    : 'Assume this check supported each passing PR. Select the runs to question below, then choose “Dispute selected”.';
  el('feedback').value = [
    'Caveat merge pilot — ' + (data.demo ? 'built-in demo' : 'public repository'),
    (simulating ? 'After dispute' : 'Before dispute') + ' · ' + results.length + ' PRs · ' + passes +
      ' passed · ' + review + ' reopened · ' + gaps + ' unresolved · ' + other + ' without a pass',
    '', 'What would I review first? Did that change?', 'What evidence was missing?',
    'Where did I get stuck?', 'Would I use this on another incident?'
  ].join('\n');
  el('copied').textContent = '';
}

function resetScope(checked = true) {
  selected.clear();
  if (checked) {
    for (const row of data.rows) {
      if (!row.error && row.checks.some(c => c.key === el('check').value && c.conclusion === 'success')) {
        selected.add(row.pr);
      }
    }
  }
  render();
}

function show(source) {
  data = source;
  simulating = false;
  el('mode').textContent = data.demo ? 'Saved demo' : 'GitHub import';
  el('project').textContent = data.repo;
  el('sample').textContent = data.demo
    ? 'Five real merges from the Caveat ledger. Suppose the macOS job tested the wrong build. Dispute the selected passes to see what changes.'
    : (data.explicit ? plural(data.rows.length, 'requested merge') : data.rows.length + ' merges sampled from ' +
      data.scanned + ' recently updated closed PRs') + ' · ' + plural(data.requests, 'GitHub request') +
      ' · Reconstructed from PR head checks. Expand rows for timing and errors.';
  el('rows').replaceChildren();
  const options = choices(data.rows);
  el('check').disabled = !options.length;
  el('check').replaceChildren(...options.map(c => new Option(data.demo ? c.name :
    c.name + ' · ' + c.app + ' #' + c.appId + ' · ' + c.passes + ' passed', c.key)));
  if (!options.length) el('check').append(new Option('No check results available', ''));
  resetScope();
  el('work').hidden = false;
}

function busy(active) {
  el('load').hidden = active;
  el('cancel').hidden = !active;
  el('repo').disabled = el('numbers').disabled = el('saved').disabled = active;
  el('work').hidden = active || !data;
}

el('import').onsubmit = async event => {
  event.preventDefault();
  if (!runtime || controller) return;
  controller = new AbortController();
  busy(true);
  el('error').textContent = '';
  el('progress').textContent = 'Reading public pull requests…';
  let loaded = false;
  try {
    const numbers = parseNumbers(el('numbers').value);
    const imported = await collect(el('repo').value, {
      numbers, signal: controller.signal,
      progress: (done, total) => { el('progress').textContent = 'Checked ' + done + ' of ' + total + ' PRs…'; },
    });
    show({ ...imported, explicit: !!numbers });
    loaded = true;
  } catch (err) {
    el('error').textContent = (controller.signal.aborted ? 'Import cancelled.' : err.message) +
      (data ? ' Still showing ' + (data.demo ? 'the saved demo.' : 'the previous import.') : '');
  } finally {
    el('progress').textContent = '';
    busy(false);
    controller = null;
  }
  if (loaded) el('project').focus();
};
el('cancel').onclick = () => controller?.abort();
el('saved').onclick = el('reset').onclick = event => {
  if (event.currentTarget === el('reset')) el('import').reset();
  el('error').textContent = '';
  show(demo(globalThis.PR_IMPACT_DATA));
  el('project').focus();
};
el('check').onchange = () => { simulating = false; resetScope(); };
el('all').onchange = () => resetScope(el('all').checked);
el('before').onclick = () => { simulating = false; render(); };
el('after').onclick = () => { simulating = true; render(); };
el('copy').onclick = async () => {
  const field = el('feedback');
  try {
    await navigator.clipboard.writeText(field.value);
    el('copied').textContent = 'Copied.';
  } catch {
    field.select();
    el('copied').textContent = 'Use your device’s copy command.';
  }
};

try {
  runtime = await loadRuntime(typeof bundledRuntime !== 'undefined' ? bundledRuntime : {
    module: new URL('./pkg-reactive/caveat_runtime.js', import.meta.url),
    wasm: new URL('./pkg-reactive/caveat_runtime_bg.wasm', import.meta.url),
  });
  showExample(false);
  el('dispute-run').disabled = el('saved').disabled = el('load').disabled = false;
} catch {
  el('case-result').textContent = 'Replay unavailable';
  el('startup-error').textContent = 'Caveat could not load. Use the hosted pilot or open the complete standalone HTML file in a current browser.';
} finally {
  el('progress').textContent = '';
}
