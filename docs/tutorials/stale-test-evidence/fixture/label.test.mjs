import assert from 'node:assert/strict';
import { test } from 'node:test';
import { previewLabel } from './label.mjs';

test('preview label is normalized', () => {
  assert.equal(previewLabel('  oak  '), 'OAK');
});
