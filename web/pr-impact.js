(() => {
  'use strict';
  const el = id => document.getElementById(id);
  const data = globalThis.PR_IMPACT_DATA;
  if (!data || !globalThis.PRImpact) {
    el('problem').hidden = false;
    el('problem').textContent = 'The ledger could not load. Open the complete demo with its snapshot and scripts.';
    document.querySelector('.workbench').hidden = document.querySelector('.records').hidden = true;
    return;
  }
  const mac = 'replay / macos-latest';
  const base = 'https://github.com/' + data.repo;
  const ledger = base + '/tree/' + data.commit + '/pr-ledger';
  const macJob = base + '/actions/runs/47940325790/job/147063713021';
  const sources = new Map(data.sources.map(s => [s.id, s]));
  const choices = data.sources.filter(s => s.role === 'check').sort((a, b) => a.name.localeCompare(b.name));
  const numbers = data.rows.map(row => row.pr);
  const min = Math.min(...numbers);
  const max = Math.max(...numbers);
  const pageSize = 12;
  let current, results, simulated, error;
  let filter = 'any';
  let page = 0;

  function element(tag, cls, ...children) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    node.append(...children);
    return node;
  }

  function svg(tag, attributes) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
    return node;
  }

  function icon(name) {
    const node = svg('svg', { class: 'icon', 'aria-hidden': 'true' });
    node.append(svg('use', { href: '#i-' + name }));
    return node;
  }

  function link(label, href) {
    const a = element('a', '', label, icon('out'));
    a.target = '_blank';
    a.rel = 'noopener';
    a.href = href;
    return a;
  }

  function evidence(item) {
    // The ledger's 0 means non-passing. The specific cancellation for #560
    // was verified independently against the linked GitHub Actions job.
    if (item.status === 'affected') return { label: 'Passed', symbol: 'ok' };
    if (item.status === 'absent') return { label: 'No record', symbol: 'none' };
    const cancelled = item.row.pr === 560 && current.name === mac;
    return { label: cancelled ? 'Cancelled' : 'Did not pass', symbol: 'cancel', cancelled };
  }

  function outcome(item) {
    const { label, symbol } = evidence(item);
    return element('span', 'check-result' + (item.status === 'affected' ? ' passed' : ''), icon(symbol), label);
  }

  function impact(item) {
    const used = item.status === 'affected';
    const label = simulated ? (used ? 'Review' : 'Unaffected') : (used ? 'Relied on' : 'Not used');
    return element('span', 'state' + (used ? simulated ? ' flag' : ' relied' : ''), label);
  }

  function show(kind, title, ...nodes) {
    el('kind').textContent = kind;
    const heading = element('h2', '', title);
    heading.id = 'title';
    el('body').replaceChildren(heading, ...nodes);
    el('detail').showModal();
    el('detail').scrollTop = 0;
  }

  function inspect(item) {
    const { row, status, index } = item;
    const relied = status === 'affected';
    const { cancelled } = evidence(item);
    const fact = index === null ? 'No recorded reading' : 'Reading ' + index;
    const reason = relied
      ? simulated
        ? 'This merge relied on the passing result. If that result were unreliable, the merge would need review. Its original evidence stays on record.'
        : 'This check passed. The recorded decision includes this reading among its reasons for merging.'
      : status === 'against'
        ? (cancelled ? 'GitHub cancelled this check.' : 'This check did not pass.') + ' Caveat recorded it as evidence against the merge. The merge did not rely on it.'
        : 'The ledger contains no result for this check on this PR. The merge did not rely on it. A missing record alone cannot tell us whether the job ran.';
    const insight = element('div', 'insight' + (relied && simulated ? ' flag' : ''),
      element('strong', '', current.name), element('p', '', reason),
      element('div', 'meta', 'Chapter ' + row.chapter + ' · main@' + row.revision + ' · ' + fact));
    if (cancelled) insight.append(link('View cancelled job', macJob));
    const facts = element('details', '', element('summary', '', 'Original grounds (' + row.grounds.length + ')'));
    for (const [id, occurrence] of row.grounds) {
      const source = sources.get(id);
      const label = source.role === 'check' ? source.name : source.role + ' · ' + source.name;
      facts.append(element('div', 'fact' + (id === current.id ? ' chosen' : ''), label, element('code', '', '@' + occurrence)));
    }
    const path = base + '/blob/' + data.commit + '/pr-ledger/chapter-' + String(row.chapter).padStart(3, '0') + '/chapter.json';
    const merged = row.merged_at.slice(0, 16).replace('T', ' ') + ' UTC';
    show('Pull request #' + row.pr, row.title,
      element('div', 'evidence', outcome(item), impact(item)), insight, facts,
      element('p', 'meta', 'Merged ' + merged + '. Reading numbers are local to each source within a chapter. Recovered entries reflect the evidence available at recovery.'),
      element('div', 'outlinks', link('PR #' + row.pr, base + '/pull/' + row.pr),
        link('Commit ' + row.merge_commit.slice(0, 7), base + '/commit/' + row.merge_commit),
        link('Chapter ' + row.chapter, path)));
  }

  function help() {
    const h = text => element('h3', '', text);
    const p = text => element('p', '', text);
    show('Caveat PR ledger', 'How the simulation works',
      p('Suppose a CI check passed because it tested the wrong build. Which merges would you revisit?'),
      h('1. Choose a check and a PR range'),
      p('The range includes both endpoints. Missing PR numbers have no merge in this snapshot. Select All 311 to explore the full record.'),
      h('2. Compare Original and What if?'),
      p('Original shows which merges relied on the check. What if? treats its passing readings in the range as unreliable. Only merges that cited those readings need review. A review flag does not mean the code is faulty.'),
      h('3. Inspect a pull request'),
      p('Select a numbered node or a row to see the exact reading and the original grounds for merging. For larger ranges, each mark represents one merge in ascending PR order. Search and filters narrow the list only.'),
      h('Where the data comes from'),
      p('Caveat ' + data.version + ' replayed 12 chapters from the December 12, 2026 snapshot. The page queries those saved results locally. It makes no changes to GitHub or the ledger.'),
      p('The snapshot includes 309 merges into main and two into release/1.5.x. Backfilled entries reflect the checks available when recovered, which may differ from the checks at merge time.'),
      element('div', 'outlinks', link('Ledger snapshot', ledger), link('PR ledger Action', base + '/tree/main/actions/pr-ledger')));
  }

  function drawGraph(count) {
    const map = document.querySelector('.map');
    map.classList.toggle('recorded', !simulated);
    for (const mode of ['original', 'simulated']) el(mode).setAttribute('aria-pressed', (mode === 'simulated') === simulated);
    const graphic = el('graphic');
    const legend = el('legend');
    graphic.replaceChildren();
    legend.replaceChildren();
    const n = results.length;
    if (!n) {
      el('headline').textContent = error ? 'Check the range' : 'No recorded merges';
      graphic.append(element('p', 'map-empty', error || 'Try a wider PR range or select All 311.'));
      return;
    }
    const action = simulated ? (count === 1 ? ' needs review' : ' need review') : ' relied on it';
    if (n === 1) {
      const single = simulated ? ' is unaffected' : ' did not rely on it';
      el('headline').replaceChildren(element('b', '', '#' + results[0].row.pr), count ? action : single);
    } else {
      el('headline').replaceChildren(element('b', '', count + ' of ' + n), ' merges' + action);
    }
    graphic.append(element('div', 'source-node', icon(simulated ? 'warn' : 'branch'), current.name));
    if (n <= 5) {
      const lines = svg('svg', { viewBox: '0 0 600 60', preserveAspectRatio: 'none', class: 'links', 'aria-hidden': 'true' });
      const nodes = element('div', 'nodes');
      nodes.style.setProperty('--n', n);
      const paths = [];
      results.forEach((item, i) => {
        const used = item.status === 'affected';
        const x = (i + .5) * 600 / n;
        const r = Math.sign(x - 300) * 11;
        const d = x === 300 ? 'M300 0 V60' :
          'M300 0 V16 Q300 27 ' + (300 + r) + ' 27 H' + (x - r) + ' Q' + x + ' 27 ' + x + ' 38 V60';
        const path = svg('path', { d, class: used ? 'used' : '' });
        if (used) paths.push(path);
        else paths.unshift(path);
        const button = element('button', 'node' + (used ? ' used' : ''), icon(used && simulated ? 'warn' : evidence(item).symbol), '#' + item.row.pr);
        button.setAttribute('aria-label', 'Inspect PR ' + item.row.pr + ', ' + evidence(item).label + ', ' + impact(item).textContent);
        button.title = item.row.title;
        button.onclick = () => inspect(item);
        nodes.append(button);
      });
      lines.append(...paths);
      graphic.append(lines, nodes);
    } else {
      const matrix = element('div', 'matrix');
      const cols = Math.min(n, Math.max(8, Math.ceil(Math.sqrt(n * 3))));
      matrix.style.setProperty('--cols', cols);
      matrix.style.setProperty('--h', Math.min(20, Math.floor(102 / Math.ceil(n / cols)) - 4) + 'px');
      matrix.setAttribute('role', 'img');
      matrix.setAttribute('aria-label', 'One mark per merge, in ascending PR order. Details in the list below.');
      for (const item of results) {
        const mark = element('i', item.status === 'affected' ? 'used' : '');
        mark.title = '#' + item.row.pr + ' · ' + impact(item).textContent;
        matrix.append(mark);
      }
      graphic.append(matrix);
    }
    legend.append(element('span', '', element('i', 'key used'), (simulated ? 'Review' : 'Relied on') + ' (' + count + ')'),
      element('span', '', element('i', 'key'), (simulated ? 'Unaffected' : 'Not used') + ' (' + (n - count) + ')'));
    if (n > 5) legend.append(element('span', '', '1 mark per merge'));
  }

  function renderRows() {
    const search = el('query').value.trim().toLowerCase();
    const visible = results.filter(item => {
      const keep = filter === 'any' || (filter === 'yes') === (item.status === 'affected');
      return keep && ('#' + item.row.pr + ' ' + item.row.title).toLowerCase().includes(search);
    });
    for (const id of ['any', 'yes', 'no']) el(id).setAttribute('aria-pressed', id === filter);
    el('total').textContent = String(visible.length);
    const offset = page * pageSize;
    const list = el('results');
    list.replaceChildren();
    for (const item of visible.slice(offset, offset + pageSize)) {
      const { row } = item;
      const identity = element('span', 'pr-id', element('b', '', '#' + row.pr), element('span', 'pr-title', row.title));
      const button = element('button', 'pr-row', identity, outcome(item), impact(item), icon('next'));
      button.setAttribute('aria-haspopup', 'dialog');
      button.title = row.title;
      button.onclick = () => inspect(item);
      list.append(button);
    }
    if (!visible.length) list.append(element('p', 'empty', error || (results.length
      ? 'No pull requests match these filters.' : 'No merges in this range.')));
    el('pages').hidden = visible.length <= pageSize;
    el('page-count').textContent = (offset + 1) + '–' + Math.min(offset + pageSize, visible.length) + ' of ' + visible.length;
    el('back').disabled = page === 0;
    el('next').disabled = offset + pageSize >= visible.length;
  }

  function update(clear = true) {
    if (clear) {
      page = 0;
      filter = 'any';
      el('query').value = '';
    }
    current = sources.get(Number(el('source').value));
    el('source').title = current.name;
    const [start, end] = ['from', 'to'].map(id => el(id).value.trim().replace(/^#/, ''));
    const from = Number(start);
    const to = Number(end);
    const invalid = [start, end].some(s => !/^\d+$/.test(s) || +s < min || +s > max);
    error = invalid ? 'Enter PR numbers from ' + min + ' to ' + max + '.'
      : from > to ? 'The first PR must come before the last or match it.' : '';
    for (const id of ['from', 'to']) el(id).setAttribute('aria-invalid', !!error);
    el('hint').textContent = error || 'Snapshot covers #' + min + '–#' + max + '.';
    el('hint').classList.toggle('invalid', !!error);
    results = error ? [] : globalThis.PRImpact.preview(data, current.id, from, to);
    const count = results.filter(item => item.status === 'affected').length;
    drawGraph(count);
    el('result-label').textContent = simulated ? 'Impact' : 'Original grounds';
    el('yes').textContent = (simulated ? 'Review' : 'Relied on') + ' ' + count;
    el('no').textContent = (simulated ? 'Unaffected' : 'Not used') + ' ' + (results.length - count);
    el('finder').hidden = results.length <= 5;
    renderRows();
  }

  function reset() {
    el('source').value = String(choices.find(s => s.name === mac).id);
    el('from').value = '557';
    el('to').value = '561';
    simulated = true;
    update();
  }

  for (const s of choices) el('source').add(new Option(s.name, String(s.id)));
  el('source').onchange = () => update();
  el('from').oninput = el('to').oninput = () => update();
  el('all').onclick = () => {
    el('from').value = String(min);
    el('to').value = String(max);
    update();
  };
  el('reset').onclick = reset;
  el('original').onclick = () => { simulated = false; update(false); };
  el('simulated').onclick = () => { simulated = true; update(false); };
  for (const id of ['any', 'yes', 'no']) el(id).onclick = () => {
    filter = id;
    page = 0;
    renderRows();
  };
  el('query').oninput = () => { page = 0; renderRows(); };
  for (const id of ['back', 'next']) el(id).onclick = () => {
    page += id === 'back' ? -1 : 1;
    renderRows();
    el('list-title').scrollIntoView({ block: 'start' });
    el('results').firstElementChild.focus({ preventScroll: true });
  };
  el('snapshot').href = ledger;
  el('help').onclick = help;
  el('close').onclick = () => el('detail').close();
  el('detail').onclick = event => {
    if (event.target !== el('detail')) return;
    const box = event.target.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) {
      event.target.close();
    }
  };
  reset();
})();
