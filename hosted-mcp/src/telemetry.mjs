// Usage counters only: never forward a request, headers, payload, report, or ID.
// Allowlisted dimensions stay bounded even for unexpected client input.
import { MCP_TOOLS } from '../node_modules/caveat-lang/lib/mcp.mjs';

const METHODS = new Set(['initialize', 'notifications/initialized', 'server/discover',
  'tools/list', 'tools/call', 'ping', 'notification_other', 'client_response',
  'method_other', 'invalid_request', 'unparsed', 'http_other']);
const RPC_METHODS = new Set(['initialize', 'server/discover', 'tools/list', 'tools/call', 'ping']);
const TOOLS = new Set(MCP_TOOLS.map(tool => tool.name));
const OUTCOMES = new Set(['accepted', 'operation_ok', 'program_failure', 'input_error',
  'limit', 'output_limit', 'runtime_error', 'tool_error', 'protocol_error',
  'http_rejected', 'server_exception', 'attempted']);
const choice = (allowed, value, fallback) => allowed.has(value) ? value : fallback;

export function methodLabel(method, notification = false) {
  if (notification) return method === 'notifications/initialized' ? method : 'notification_other';
  return choice(RPC_METHODS, method, 'method_other');
}
export function toolLabel(name) { return choice(TOOLS, name, 'unknown'); }
export function clientLabel(userAgent) {
  // Self-reported registry hint, not authenticated attribution.
  return /^mcpregistry-bot\/[0-9.]{1,24}$/.test(userAgent ?? '') ? 'registry_hint' : 'unclassified';
}
export function toolOutcome(result) {
  if (!result.isError) {
    const code = result.structuredContent?.exitCode;
    return code === 0 ? 'operation_ok' : Number.isInteger(code) ? 'program_failure' : 'tool_error';
  }
  switch (result.structuredContent?.error?.kind) {
    case 'input': return 'input_error';
    case 'limit': return 'limit';
    case 'output_limit': return 'output_limit';
    case 'runtime': return 'runtime_error';
    default: return 'tool_error';
  }
}

// A missing or failed analytics binding must never affect an MCP answer.
export function usageWriter(binding) {
  if (typeof binding?.writeDataPoint !== 'function') return null;
  return event => {
    const phase = event.phase === 'tool_attempt' ? 'tool_attempt' : 'request';
    const method = choice(METHODS, event.method, 'method_other');
    const tool = event.tool === 'none' ? 'none' : toolLabel(event.tool);
    const outcome = choice(OUTCOMES, event.outcome, 'tool_error');
    const client = event.client === 'registry_hint' ? 'registry_hint' : 'unclassified';
    const status = Number.isInteger(event.status) && event.status >= 100 && event.status <= 599 ? event.status : 0;
    try {
      binding.writeDataPoint({
        blobs: [phase, method, tool, outcome, client],
        doubles: [status],
        // A low-cardinality event class, never a per-person sampling key.
        indexes: [phase + ':' + method],
      });
    } catch { /* metrics are best-effort; do not log the error or its data */ }
  };
}
