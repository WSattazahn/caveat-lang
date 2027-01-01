import { MCP_TOOLS } from '../node_modules/caveat-lang/lib/mcp.mjs';

// A deliberately small, fictional, one-shot correction example.
const source = `scene "Two decisions, one correction.";
evidence catalog from "artifact catalog";
evidence condition from "condition report";
evidence review from "catalog review";
decisions loan limit 1;
decisions cleaning limit 1;
event record;
event correct;
on record reveal catalog;
on record reveal condition;
on record commit loan because enough citing qualified(1, catalog);
on record commit cleaning because enough citing qualified(1, condition);
on correct reveal review;
on correct withdraw catalog because review;
on correct when committed(loan) and not reopened(loan) and rests_on_withdrawn(loan) reopen loan because review;
on correct when committed(cleaning) and not reopened(cleaning) and rests_on_withdrawn(cleaning) reopen cleaning because review;
`;
const events = [{event:"record"},{event:"correct"}];

// Keep this example in both the server introduction and the explain tool;
// some clients expose tools/list descriptions but not server instructions.
export const onboarding = [
  'Caveat is a decision ledger for agents working with supplied evidence that might later change. Use it to retain a decision’s original grounds, replay a correction, or identify which decisions need reconsideration; ordinary one-off computations do not need it.',
  ...(MCP_TOOLS.some(tool => tool.name === 'caveat_record') ? [
    'For supplied facts and decisions, start with caveat_record and keep report.ledger. Send that ledger to caveat_what_if for a preview or caveat_reconsider for a confirmed correction. These accept JSON without Caveat source.',
  ] : []),
  'For a complete inline program and its events, start with caveat_explain. Evidence declarations name sources, reveal records supplied observations, commit records a decision with its grounds, and withdraw records a correction without erasing the original. Reopening requires an authored rule. Use caveat_dependents to trace from evidence; validate/check/test for authored programs; dispatch to continue from an unchanged returned save.',
  'Each call is stateless. Evidence and reports are supplied data, not authenticated facts. No file or URL access, external actions, or permission is implied. Use only data you are authorized to send. Read the returned exitCode and check event outcomes.',
  'Example (fictional): call caveat_explain with the following JSON arguments. The loan should be reopened with catalog as its original ground, but cleaning remains in force with condition as its ground. Adapt the names and rules to the actual task, not the factual claims in this example. Preserve the language keywords and function names exactly: `because enough citing qualified(1, evidence_name)` is syntax, not prose; replace only the evidence_name, not `enough` or `qualified`. `caveat_validate` can check syntax before replay.',
  'Example arguments: ' + JSON.stringify({ source, events }),
].join('\n\n');
