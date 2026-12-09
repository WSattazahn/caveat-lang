import assert from 'node:assert/strict';
import { test } from 'node:test';
import { previewWidth } from './dimensions.mjs';

test('preview width is capped', () => {
  assert.equal(previewWidth(640), 320);
  assert.equal(previewWidth(200), 200);
});
