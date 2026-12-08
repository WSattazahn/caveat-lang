import type { Program } from './grant_disbursement.d.ts';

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
export type EventSender<E extends EventName> = Program['senders'][E]['agent'];
export type EventPayload<E extends EventName> = Program['events'][E];

export type StartEventName = {
  [E in EventName]: EventPayload<E> extends { revision: number; key: string } ? E : never;
}[EventName];

export type StopEventName = {
  [E in EventName]: EventPayload<E> extends { revision: number } ? E : never;
}[EventName];

export type ReportableEventName = {
  [E in EventName]: EventPayload<E> extends { revision: number } ? E : never;
}[EventName];

export interface RunnerTask<
  B extends BindingName,
  S extends StartEventName,
  T extends StopEventName,
  E extends ReportableEventName,
  A extends EventSender<E>,
> {
  agent: A;
  answers: B;
  start: S;
  stop: T;
  perform(
    request: TaskRequest,
    report: ReportFn<E, EventPayload<E>>,
  ): Promise<void>;
  lookup(
    request?: TaskRequest,
    report?: ReportFn<E, EventPayload<E>>,
  ): Promise<never>;
}

export type DisbursementEvent = Extract<ReportableEventName, 'disbursement_sent'>;
export type DisbursementAgent = Extract<EventSender<DisbursementEvent>, 'treasury'>;
export type DisbursementPayload = EventPayload<DisbursementEvent>;
export type DisbursementReportFn = ReportFn<DisbursementEvent, DisbursementPayload>;

export type DisbursementTask = RunnerTask<
  'grant',
  'disbursement_started',
  'disbursement_stopped',
  DisbursementEvent,
  DisbursementAgent
>;

const MIN_GRANT_AMOUNT = 10;
const MAX_GRANT_AMOUNT = 5000;
const DISBURSEMENT_EVENT: DisbursementEvent = 'disbursement_sent';

export const agent: EventSender<'disbursement_started'> &
  EventSender<'disbursement_stopped'> = 'runner' as const;

const disbursementTask: DisbursementTask = {
  agent: 'treasury',
  answers: 'grant',
  start: 'disbursement_started',
  stop: 'disbursement_stopped',
  async perform(
    request: TaskRequest,
    report: DisbursementReportFn,
  ): Promise<void> {
    const amount = request.value;
    if (
      typeof amount !== 'number' ||
      !Number.isFinite(amount) ||
      !Number.isInteger(amount) ||
      amount < MIN_GRANT_AMOUNT ||
      amount > MAX_GRANT_AMOUNT
    ) {
      throw new Error(
        `request.value must be a finite whole number in ${MIN_GRANT_AMOUNT}..${MAX_GRANT_AMOUNT}`,
      );
    }

    if (request.waiting() !== true) {
      throw new Error('request is no longer waiting');
    }

    const payload: Omit<DisbursementPayload, 'revision'> = {
      amount,
      voucher: `voucher-${amount.toString(10)}`,
    };

    await report(DISBURSEMENT_EVENT, payload);
  },
  async lookup(
    _request?: TaskRequest,
    _report?: DisbursementReportFn,
  ): Promise<never> {
    throw new Error('no lookup');
  },
};

export const tasks: [DisbursementTask] = [disbursementTask];
