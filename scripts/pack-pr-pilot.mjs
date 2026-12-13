// Run after npm run build. The demo works offline. The optional importer uses GitHub.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';

const dist = new URL('../dist/', import.meta.url);
const read = (file, encoding = 'utf8') => readFile(new URL(file, dist), encoding);
const moduleURL = async file => 'data:text/javascript;base64,' + await read(file, 'base64');
const escapeScript = text => text.replace(/<(\/script)/gi, '<\\$1');

let html = await read('pr-pilot.html');
function inline(tag, content) {
  assert.ok(html.includes(tag), 'Missing pilot asset: ' + tag);
  html = html.replace(tag, () => content);
}

const css = await read('pr-pilot.css');
assert.doesNotMatch(css, /<\/style/i);
inline('<link rel="stylesheet" href="pr-pilot.css">', `<style>\n${css}\n</style>`);

const data = await read('pr-impact-data.js');
inline('<script src="pr-impact-data.js"></script>', `<script>\n${escapeScript(data)}\n</script>`);

let main = await read('pr-pilot.mjs');
for (const file of ['caveat-session.js', 'pr-pilot-model.mjs', 'pr-pilot-github.mjs']) {
  const specifier = `'./${file}'`;
  assert.ok(main.includes(specifier), 'Missing pilot import: ' + file);
  const url = await moduleURL(file);
  main = main.replaceAll(specifier, () => `'${url}'`);
}
assert.doesNotMatch(main, /\bfrom\s*['"]\.\.?\//);
assert.match(main, /\bbundledRuntime\b/);

const runtime = `const bundledRuntime = {
  module: '${await moduleURL('pkg-reactive/caveat_runtime.js')}',
  wasm: Uint8Array.from(atob('${await read('pkg-reactive/caveat_runtime_bg.wasm', 'base64')}'), c => c.charCodeAt(0))
};`;
const notices = await read('../LICENSE') + '\n' + await read('../THIRD_PARTY_NOTICES.md');
inline('<script type="module" src="pr-pilot.mjs"></script>',
  `<script type="text/plain" id="caveat-licenses">\n${escapeScript(notices)}\n</script>\n` +
  `<script type="module">\n${runtime}\n${escapeScript(main)}\n</script>`);

assert.doesNotMatch(html, /<script[^>]*\bsrc=|<link[^>]+rel="stylesheet"/i);
await writeFile(new URL('Caveat-PR-Pilot.html', dist), html);
console.log('Created dist/Caveat-PR-Pilot.html');
