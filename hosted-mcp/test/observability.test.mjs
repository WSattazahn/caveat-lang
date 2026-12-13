import assert from 'node:assert/strict';
import { test } from 'node:test';
import { experimental_readRawConfig } from 'wrangler';

test('the Worker keeps error logs and usage counts without routine invocation logs', () => {
  const { rawConfig } = experimental_readRawConfig({ config: 'wrangler.toml' });
  const { observability, analytics_engine_datasets } = rawConfig;
  assert.equal(observability.enabled, true);
  assert.equal(observability.logs.enabled, true);
  assert.equal(observability.logs.invocation_logs, false);
  assert.equal(observability.traces.enabled, false);
  assert.ok(analytics_engine_datasets.some(
    ({ binding, dataset }) => binding === 'MCP_USAGE' && dataset === 'caveat_mcp_usage'
  ));
});
