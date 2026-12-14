import type { Program } from './tier_audit.d.ts';

export interface TaskGround {
  name: string;
  note: string | null;
}

export interface TaskRequest {
  revision: number;
  key: string;
  value: number;
  grounds: readonly TaskGround[];
  waiting(): boolean;
}

export type ReportFn<E extends string, P> = (
  event: E,
  payload: Omit<P, 'revision'>,
) => Promise<unknown>;

export type EventName = keyof Program['events'] & keyof Program['senders'];
export type BindingName = keyof Program['bindings'];
export type EventAgent<E extends EventName> = Program['senders'][E]['agent'];
export type RunnerAgent = EventAgent<'audit_started'> & EventAgent<'audit_stopped'>;
export type AuditReportFn = ReportFn<'audit_scored', Program['events']['audit_scored']>;

export interface RunnerTask<
  TStart extends EventName,
  TStop extends EventName,
  TAnswers extends BindingName,
  TResult extends EventName,
> {
  agent: EventAgent<TResult>;
  answers: TAnswers;
  start: TStart;
  stop: TStop;
  perform: (
    request: TaskRequest,
    report: ReportFn<TResult, Program['events'][TResult]>,
  ) => Promise<void>;
  lookup: (
    request?: TaskRequest,
    report?: ReportFn<TResult, Program['events'][TResult]>,
  ) => Promise<void>;
}

export type AuditTask = RunnerTask<'audit_started', 'audit_stopped', 'audit', 'audit_scored'>;

export const agent: RunnerAgent = 'runner' as const;

export const tasks: [AuditTask] = [
  {
    agent: 'auditor',
    answers: 'audit',
    start: 'audit_started',
    stop: 'audit_stopped',
    async perform(request: TaskRequest, report: AuditReportFn): Promise<void> {
      const tier = request.value;
      if (!Number.isFinite(tier) || !Number.isInteger(tier) || tier < 1 || tier > 2) {
        throw new Error(`expected tier to be a finite whole number in 1..2, got ${String(tier)}`);
      }
      if (request.waiting() !== true) {
        throw new Error('request is no longer waiting');
      }
      const risk_score = tier === 1 ? 15 : 85;
      const tag = `tier-${tier.toString(10)}`;
      await report('audit_scored', { risk_score, tag });
    },
    async lookup(): Promise<never> {
      throw new Error('no lookup');
    },
  },
];
