import type { CaveatRuntime } from './session.mjs';

export type RippleFact = { kind: 'fact'; id: string; text: string };
export type RippleDecision = { kind: 'decision'; id: string; text: string; because: string[] };
export type RippleEntry = RippleFact | RippleDecision | { kind: 'withdraw'; fact: string; reason: string };
export interface RippleArguments {
  caveat_record: { ledger?: RippleEntry[]; entries?: (RippleFact | RippleDecision)[] };
  caveat_what_if: { ledger: RippleEntry[]; fact: string };
  caveat_reconsider: { ledger: RippleEntry[]; fact: string; reason: string };
}
export interface RippleReport {
  schema: 'caveat-ripple/0.1';
  operation: keyof RippleArguments;
  fact?: string;
  ledger: RippleEntry[];
  affected: string[];
  standing: string[];
  reopened: string[];
  decisions?: { id: string; text: string; because: string[]; grounds: string[]; status: 'standing' | 'reopened' }[];
}
export declare function validateRipple(operation: string, args: unknown): void;
export declare function runRipple<K extends keyof RippleArguments>(
  runtime: CaveatRuntime, operation: K, args: RippleArguments[K] & { brief?: boolean }
): RippleReport;
