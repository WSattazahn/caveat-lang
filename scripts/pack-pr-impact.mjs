// Make the static example portable. No bundler, server or network needed.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';

const web = new URL('../web/', import.meta.url);
const output = new URL('../dist/', import.meta.url);
const read = name => readFile(new URL(name, web), 'utf8');
let html = await read('pr-impact.html');
const css = await read('pr-impact.css');
html = html.replace('<link rel="stylesheet" href="pr-impact.css">', () => '<style>\n' + css + '</style>');
for (const file of ['pr-impact-data.js', 'pr-impact-model.js', 'pr-impact.js']) {
  const script = await read(file);
  assert.doesNotMatch(script, /<\/script/i);
  const tag = '<script src="' + file + '"></script>';
  assert.ok(html.includes(tag), 'Missing asset ' + file);
  html = html.replace(tag, () => '<script>\n' + script + '\n</script>');
}
assert.doesNotMatch(html, /<script[^>]*\bsrc=|<link[^>]+rel="stylesheet"/i);
await mkdir(output, { recursive: true });
await writeFile(new URL('Caveat-Merge-Impact.html', output), html);
console.log('Created dist/Caveat-Merge-Impact.html');
