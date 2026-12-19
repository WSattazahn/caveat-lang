// One first reinstatement, then a separate read from a restored prefix. These
// closed fixtures choose source instructions only. Lean predicts the outcomes.
export const REINSTATE_SCHEMA = 'caveat-reinstatement/0.1';

export function reinstateCases() {
  return [
    { id: 'reinstate-inherit' },
    { id: 'reinstate-guarded-audit', indirect: true },
    { id: 'reinstate-live-target', withdraw: false },
    { id: 'reinstate-skipped', guard: false, observe: false },
    { id: 'reinstate-missing-audit', observe: false },
    { id: 'reinstate-withdrawn-audit', retract: true },
  ].map(options => ({
    withdraw: true, observe: true, retract: false, guard: true, indirect: false, ...options,
  }));
}

export function renderReinstateCase(fixture) {
  const { withdraw, observe, retract, guard, indirect } = fixture;
  const lines = [
    'caveat concern consequence material;',
    'caveat limit_note consequence low;',
    'evidence report from "report";',
    'evidence audit from "audit";',
    'evidence finding from "finding";',
    'limit_note qualifies audit;',
    'state score = 0;',
    'event seed;', 'event clear;', 'event read;',
    'on seed reveal report;',
    'on seed qualify report with concern;',
    'on seed commit prior because enough using qualified(3, report);',
    'on seed reveal finding;',
  ];
  if (withdraw) lines.push('on seed withdraw report because finding;');
  if (indirect) {
    lines.push('evidence receipt from "audit guard";', 'evidence another from "other report";',
      'on seed reveal receipt;', 'on seed reveal another;',
      'on seed when qualified(1, receipt) > 0 reveal audit;');
  } else if (observe) lines.push('on seed reveal audit;');
  else lines.push('event later;', 'on later reveal audit;'); // possible, but absent from this history
  if (retract) lines.push('on seed withdraw audit because finding;');
  lines.push('on clear' + (guard ? '' : ' when false') + ' reinstate report because audit;');
  if (indirect) {
    // The same grounds must traverse a withdrawal predicate. Only lineage
    // includes the receipt that controlled the reveal of the audit (R1).
    lines.push('on read withdraw another because report;',
      'on read set score = if(withdrawn(another), 7, 0);');
  } else lines.push('on read set score = qualified(7, report);');
  return { source: lines.join('\n') + '\n', events: ['seed', 'clear', 'read'] };
}
