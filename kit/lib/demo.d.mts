// CLI-internal demo report, with the actual public snapshot/explanation types.
import type { CaveatRuntime, Provenance, RuntimeIdentity, Snapshot } from './session.mjs';
import type { DependentsReport, ExplainReport } from './explain.mjs';

export declare const DEMO_SCHEMA: 'caveat-demo/0.1';

export interface AgentDemoStep {
  event: string;
  payload: Record<string, number>;
  snapshot: Snapshot;
  explanation: ExplainReport;
}

export interface AgentDemoReport {
  schema: 'caveat-demo/0.1';
  demo: 'agent';
  inputs: 'illustrative';
  runtime: RuntimeIdentity;
  source: { file: string; sha256: string };
  steps: AgentDemoStep[];
  preservation: {
    commitment: string;
    originalGrounds: Provenance;
    finalGrounds: Provenance;
    unchanged: boolean;
  };
}

export declare function runAgentDemo(runtime: CaveatRuntime): Promise<AgentDemoReport>;
export declare function formatAgentDemo(report: AgentDemoReport): string;

export interface RippleDemoDecision {
  decision: string;
  revision: string;
  status: string;
  grounds: string[];
  /** What the program's commit rule reads with latest(): a reading stream or an earlier decision. */
  built_on: string[];
}

export interface RippleDemoRedo extends RippleDemoDecision {
  /** Steps from the wrong fact through what each decision is built on. */
  steps: number | null;
  because: string[];
}

export interface RippleDemoReport {
  schema: 'caveat-demo/0.1';
  demo: 'ripple';
  inputs: 'illustrative';
  runtime: RuntimeIdentity;
  source: { file: string; events: string; directory: string; sha256: string };
  events: { event: string; payload: Record<string, number>; outcome: Record<string, unknown> }[];
  wrong: { evidence: string; says: string | null; because: string; correction: string | null };
  order: string[];
  redo: RippleDemoRedo[];
  stands: RippleDemoDecision[];
  dependents: DependentsReport;
}

export declare function runRippleDemo(runtime: CaveatRuntime): Promise<RippleDemoReport>;
export declare function formatRippleDemo(report: RippleDemoReport): string;
