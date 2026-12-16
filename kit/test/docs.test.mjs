// The documentation that ships in the package: every source exists, every
// link in the kit's own documents resolves inside the package, the
// getting-started guide and the worked example, followed step by step, print
// what they show, and the one-page reference quotes only the worked example.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { followGuide, guideSteps } from './guide.mjs';
import { checkPackageDocuments } from '../../scripts/kit-docs.mjs';
import { packageLinks } from './links.mjs';

const kit = fileURLToPath(new URL('../', import.meta.url));
const repo = path.join(kit, '..');
const manifest = JSON.parse(await readFile(path.join(kit, 'pack-docs.json'), 'utf8'));

// Every path the packed tarball will hold, relative to the package root.
async function packageFiles() {
  const files = new Set(['README.md', 'package.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md',
    'runtime/caveat_runtime.js', 'runtime/caveat_runtime_bg.wasm', 'runtime/caveat_runtime.d.ts', 'runtime/build-info.json']);
  for (const directory of ['bin', 'lib', 'docs']) {
    for (const entry of await readdir(path.join(kit, directory), { withFileTypes: true })) {
      if (entry.isFile()) files.add(`${directory}/${entry.name}`);
    }
  }
  const walk = async directory => {
    for (const entry of await readdir(path.join(kit, directory), { withFileTypes: true })) {
      if (entry.isDirectory()) await walk(`${directory}/${entry.name}`);
      else if (entry.isFile()) files.add(`${directory}/${entry.name}`);
    }
  };
  await walk('examples');
  for (const file of manifest.reference) files.add(`docs/reference/${file}`);
  return files;
}

// The kit's own documents, whose links must all resolve inside the package.
const KIT_DOCUMENTS = ['README.md', 'docs/README.md', 'docs/GETTING_STARTED.md', 'docs/REFERENCE.md', 'docs/WORKED_EXAMPLE.md', 'docs/NAMES.md', 'docs/AGENT_START.md', 'docs/MCP.md', 'docs/HISTORY.md',
  'docs/STARTER.md', 'docs/AUTHORING_CARD.md', 'examples/agent-evidence/README.md', 'examples/readiness/README.md', 'examples/procedure-handles/README.md', 'examples/handoff/README.md',
  'docs/GAMES.md', 'examples/intel-betrayal/README.md', 'examples/retractions/README.md', 'examples/task-runner/README.md'];

export function relativeLinks(markdown) {
  return [...markdown.matchAll(/\]\(([^)\s]+)\)/g)].map(match => match[1])
    .filter(target => !/^(https?:|mailto:|#)/.test(target))
    .map(target => target.split('#')[0]);
}

test('every packaged documentation source exists', () => {
  for (const file of manifest.reference) {
    assert.ok(existsSync(path.join(repo, file)), `${file} is missing`);
  }
});

test('links in the kit documentation resolve inside the package', async () => {
  const files = await packageFiles();
  for (const document of KIT_DOCUMENTS) {
    // As packed: links to repository files the package copies point to the copies.
    const source = await readFile(path.join(kit, document), 'utf8');
    const { text: markdown } = packageLinks(source, { from: `kit/${document}`, shipped: file => manifest.reference.includes(file) });
    for (const target of relativeLinks(markdown)) {
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(document), target));
      assert.ok(files.has(resolved), `${document} links to ${target}, which is not in the package`);
    }
  }
});

// Package identity and exact installation examples must agree everywhere; a
// stray mention of the new version cannot excuse a stale install command.
test('the kit documentation matches its manifest and contains no moving release notices', async () => {
  await checkPackageDocuments(kit);
});

// Session methods the release candidate the README installs does not have,
// with the version that first has them. With that candidate installed, such a
// method is not a function at all, so wherever the documentation mentions one
// it names that version. Once that version is the one the README installs,
// this test fails until the entry and the markers are removed. None is newer
// than 0.1.0-rc.5, which has dispatchView.
const NEWER_METHODS = {};
const candidateNumber = version => Number(/^0\.1\.0-rc\.(\d+)$/.exec(version)?.[1] ?? NaN);

// Paragraphs, list items and table rows, each with its first line number: a
// blank line ends one, and a line that starts a list item or a table row
// starts one.
function passages(markdown) {
  const units = [];
  let current = null;
  markdown.split(/\r?\n/).forEach((text, index) => {
    if (!text.trim()) current = null;
    else if (!current || text.startsWith('- ') || text.startsWith('|')) units.push(current = { at: index + 1, text });
    else current.text += `\n${text}`;
  });
  return units;
}

test('every mention of a session method newer than the installed candidate names its version', async () => {
  const { CaveatSession } = await import(pathToFileURL(path.join(kit, 'lib', 'session.mjs')).href);
  const readme = await readFile(path.join(kit, 'README.md'), 'utf8');
  const installed = /Package: \*\*`caveat-lang@([^`]+)`\*\*/.exec(readme)?.[1];
  assert.ok(installed, 'the kit README names the release candidate it installs');
  const documents = ['README.md', 'docs/README.md', 'docs/GETTING_STARTED.md', 'docs/REFERENCE.md', 'docs/WORKED_EXAMPLE.md']
    .map(file => [`kit/${file}`, path.join(kit, file)]);
  documents.push(['README.md', path.join(repo, 'README.md')]);
  let mentions = 0;
  for (const [method, since] of Object.entries(NEWER_METHODS)) {
    assert.equal(typeof CaveatSession.prototype[method], 'function', `CaveatSession has no ${method}`);
    assert.ok(candidateNumber(since) > candidateNumber(installed), `${method} is in ${installed}, which the README installs; remove it here and its markers`);
    for (const [name, file] of documents) {
      for (const { at, text } of passages(await readFile(file, 'utf8'))) {
        if (!new RegExp(`\\b${method}\\b`).test(text)) continue;
        mentions += 1;
        assert.ok(text.includes(since), `${name}:${at} mentions ${method} without saying it is new in ${since}`);
      }
    }
  }
  if (Object.keys(NEWER_METHODS).length) assert.ok(mentions > 0, 'no document mentions the newer methods');
});

test('the getting-started guide marks its files, edits and commands', async () => {
  const steps = guideSteps(await readFile(path.join(kit, 'docs/GETTING_STARTED.md'), 'utf8'));
  assert.deepEqual(steps.map(step => step.kind), ['file', 'file', 'run', 'edit', 'run', 'edit', 'file', 'run', 'file', 'run', 'run']);
});

test('the authoring guide\'s script runs against its example', async () => {
  const guide = await readFile(path.join(repo, 'docs', 'AI_AUTHORING.md'), 'utf8');
  const script = /```js\n([\s\S]*?)```/.exec(guide)?.[1];
  assert.ok(script, 'the authoring guide has a script');
  const directory = path.join(repo, 'test-results', 'kit-docs', `authoring-${Date.now()}`);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'thermostat_history.cav'), await readFile(path.join(repo, 'examples', 'thermostat_history.cav')));
  await writeFile(path.join(directory, 'script.mjs'),
    script.replace("'caveat-lang/node'", `'${pathToFileURL(path.join(kit, 'lib', 'node.mjs')).href}'`));
  const result = spawnSync(process.execPath, ['script.mjs'], { cwd: directory, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^accepted \[/);
  assert.match(result.stdout, /commitment: 'heating@1'/);
});

// Follows a kit document in a fresh directory. The repository has no installed
// package: run the command and import the library from this checkout instead.
async function followInCheckout(document) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const directory = path.join(repo, 'test-results', 'kit-docs', `${path.basename(document, '.md')}-${stamp}`);
  await mkdir(directory, { recursive: true });
  const cli = path.join(kit, 'bin', 'caveat.mjs');
  return followGuide(await readFile(path.join(kit, document), 'utf8'), {
    directory,
    prepare: (name, content) => content.replace("'caveat-lang/node'", `'${pathToFileURL(path.join(kit, 'lib', 'node.mjs')).href}'`),
    run: (command, cwd) => {
      const args = command.startsWith('npx --no-install caveat ')
        ? [cli, ...command.slice('npx --no-install caveat '.length).split(' ')]
        : command.split(' ').slice(1);
      return spawnSync(process.execPath, args, { cwd, encoding: 'utf8' });
    },
  });
}

function assertPrintsWhatItShows(results) {
  for (const result of results) {
    assert.equal(result.status, result.expected.includes('FAIL') ? 1 : 0, `${result.command}\n${result.stdout}${result.stderr}`);
    assert.equal(result.actual, result.expected, result.command);
  }
}

test('following the getting-started guide prints what it shows', async () => {
  const results = await followInCheckout('docs/GETTING_STARTED.md');
  assert.equal(results.length, 5);
  assertPrintsWhatItShows(results);
});

// Each caveat block with the line before it, which must be a marker.
function programBlocks(markdown) {
  const lines = markdown.split(/\r?\n/);
  return lines.flatMap((line, index) => {
    if (!line.startsWith('```caveat')) return [];
    const end = lines.indexOf('```', index + 1);
    return [{ at: index + 1, marker: lines[index - 1] ?? '', body: lines.slice(index + 1, end) }];
  });
}

// A program on the worked example that no step saves and runs could say
// anything; the page has none.
test('every program in the worked example is a file it runs', async () => {
  const markdown = await readFile(path.join(kit, 'docs/WORKED_EXAMPLE.md'), 'utf8');
  const blocks = programBlocks(markdown);
  assert.ok(blocks.length > 0);
  for (const block of blocks) {
    assert.match(block.marker, /^<!-- file: \S+\.cav -->$/, `the caveat block at line ${block.at} is not a file the page runs`);
  }
  assert.deepEqual(guideSteps(markdown).map(step => step.kind), ['file', 'run', 'run', 'file', 'run', 'file', 'run']);
});

// The authoring card's program, scenarios and outputs are a file and commands
// it runs, so the card cannot drift from the language it summarizes.
test('following the authoring card prints what it shows', async () => {
  const markdown = await readFile(path.join(kit, 'docs/AUTHORING_CARD.md'), 'utf8');
  for (const block of programBlocks(markdown)) {
    assert.match(block.marker, /^<!-- file: \S+\.cav -->$/, `the caveat block at line ${block.at} is not a file the card runs`);
  }
  const results = await followInCheckout('docs/AUTHORING_CARD.md');
  assert.deepEqual(results.map(result => result.command.split(' ')[3]), ['check', 'test']);
  assertPrintsWhatItShows(results);
});

test('following the worked example prints what it shows', async () => {
  const results = await followInCheckout('docs/WORKED_EXAMPLE.md');
  assert.deepEqual(results.map(result => result.command.split(' ')[3]), ['validate', 'check', 'test', 'explain']);
  assertPrintsWhatItShows(results);
});

// The one-page reference quotes the worked example's program rather than
// showing programs of its own, and stays one page.
test('every excerpt on the one-page reference is from the worked example\'s program', async () => {
  const markdown = await readFile(path.join(kit, 'docs/REFERENCE.md'), 'utf8');
  const example = guideSteps(await readFile(path.join(kit, 'docs/WORKED_EXAMPLE.md'), 'utf8'));
  const normalize = lines => lines.map(line => line.trim()).filter(Boolean).join('\n');
  const blocks = programBlocks(markdown);
  assert.ok(blocks.length > 0);
  for (const block of blocks) {
    const name = /^<!-- excerpt: (\S+\.cav) -->$/.exec(block.marker)?.[1];
    assert.ok(name, `the caveat block at line ${block.at} is not marked as an excerpt`);
    const program = example.find(step => step.kind === 'file' && step.name === name);
    assert.ok(program, `the worked example has no ${name}`);
    assert.ok(normalize(program.content.split(/\r?\n/)).includes(normalize(block.body)),
      `the excerpt at line ${block.at} is not in the worked example's ${name}`);
  }
  assert.ok(markdown.split(/\r?\n/).length <= 200, 'the one-page reference is longer than a page');
});

// The README's first example, as a newcomer pastes it: the program its
// heredoc writes and the events its printf writes, explained, print the lines
// the README shows.
test('the README hello, world prints what the README shows', async () => {
  const readme = await readFile(path.join(kit, 'README.md'), 'utf8');
  const block = /<!-- hello-world -->\n```sh\n([\s\S]*?)\n```/.exec(readme)?.[1];
  const shown = /<!-- hello-world-output -->\n```text\n([\s\S]*?)\n```/.exec(readme)?.[1];
  assert.ok(block && shown, 'the README has its hello, world block and output');
  const program = /^cat > hello\.cav <<'CAV'\n([\s\S]*?)\nCAV$/m.exec(block)?.[1];
  const events = /^printf '%s\\n' ((?:'[^']*' ?)+)> hello\.events\.jsonl$/m.exec(block)?.[1].match(/'[^']*'/g).map(line => line.slice(1, -1));
  assert.ok(program && events?.length, 'the block writes hello.cav and hello.events.jsonl');
  assert.match(block, /^npx --no-install caveat-lang explain hello\.cav hello\.events\.jsonl$/m);
  const directory = path.join(repo, 'test-results', 'hello-world');
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'hello.cav'), `${program}\n`);
  await writeFile(path.join(directory, 'hello.events.jsonl'), `${events.join('\n')}\n`);
  const result = spawnSync(process.execPath, [path.join(kit, 'bin', 'caveat.mjs'), 'explain', 'hello.cav', 'hello.events.jsonl'], { cwd: directory, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(`${shown}\n`), result.stdout);
  const root = await readFile(path.join(repo, 'README.md'), 'utf8');
  assert.ok(root.includes(`\`\`\`sh\n${block}\n\`\`\``) && root.includes(`\`\`\`text\n${shown}\n\`\`\``), 'the repository README shows the same hello, world');
});
