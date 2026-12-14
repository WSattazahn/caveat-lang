import type { Program } from './policy_snapshot.d.ts';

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

export type ProgramEventName = keyof Program['events'] & keyof Program['senders'];
export type ProgramBindingName = keyof Program['bindings'];
export type SenderAgentOf<E extends ProgramEventName> = Program['senders'][E]['agent'];
export type EventsForAgent<A extends string> = {
  [E in ProgramEventName]: Program['senders'][E]['agent'] extends A ? E : never;
}[ProgramEventName];

export type RunnerAgent = SenderAgentOf<'check_started'> & SenderAgentOf<'check_stopped'>;
export type RunnerEvent = EventsForAgent<RunnerAgent>;

export interface RunnerTask<
  TStart extends RunnerEvent,
  TStop extends RunnerEvent,
  TReport extends ProgramEventName,
  TAnswers extends ProgramBindingName,
> {
  agent: SenderAgentOf<TReport>;
  answers: TAnswers;
  start: TStart;
  stop: TStop;
  perform(
    request: TaskRequest,
    report: ReportFn<TReport, Program['events'][TReport]>,
  ): Promise<void>;
  lookup(...args: readonly unknown[]): Promise<never>;
}

export type PolicyCheckTask = RunnerTask<
  'check_started',
  'check_stopped',
  'policy_checked',
  'check'
>;

type PolicyCheckedPayload = Omit<Program['events']['policy_checked'], 'revision'>;

function confidenceForClassification(
  classification: number,
): PolicyCheckedPayload['confidence'] {
  switch (classification) {
    case 1:
      return 90;
    case 2:
      return 10;
    default:
      throw new Error(`unsupported classification: ${String(classification)}`);
  }
}

function snapshotFromGrounds(
  grounds: readonly TaskGround[],
): PolicyCheckedPayload['snapshot'] {
  const docGrounds = grounds.filter(
    (ground) => ground.name.startsWith('docs@') && ground.name.length > 'docs@'.length,
  );
  if (docGrounds.length === 0) {
    throw new Error('missing docs@* ground');
  }
  if (docGrounds.length > 1) {
    throw new Error('ambiguous docs@* ground');
  }
  const [docGround] = docGrounds;
  if (!docGround || typeof docGround.note !== 'string' || docGround.note.trim().length === 0) {
    throw new Error('docs@* ground must have a non-empty string note');
  }
  return docGround.note;
}

export const agent: RunnerAgent = 'runner' as const;

export const tasks: [PolicyCheckTask] = [
  {
    agent: 'checker',
    answers: 'check',
    start: 'check_started',
    stop: 'check_stopped',
    async perform(
      request: TaskRequest,
      report: ReportFn<'policy_checked', Program['events']['policy_checked']>,
    ): Promise<void> {
      if (!request.waiting()) {
        throw new Error('request is no longer waiting');
      }
      const confidence = confidenceForClassification(request.value);
      const snapshot = snapshotFromGrounds(request.grounds);
      await report('policy_checked', { confidence, snapshot });
    },
    async lookup(): Promise<never> {
      throw new Error('no lookup');
    },
  },
];
