// A bounded, in-memory baseline for exactly the policies in museum.cav.
// Evidence identities, decision journals and correction propagation are ordinary TS data.
type Stream = "catalog_rec" | "condition_rec";
type Decision = "lending" | "cleaning_plan";
type Event = "inspect_catalog" | "inspect_condition" | "approve_loan" | "schedule_cleaning" | "correct_catalog";
type Reading = { id: string; value: 1; sequence: number; event: Event };
type Revision = { id: string; evidence: string[]; reopened: boolean };
type Change = {
  decision: Decision; commitment: string; change: "committed" | "reopened";
  sequence: number; event: Event; because: string[]; caveats: string[];
};
type Withdrawal = { evidence: string; because: string; sequence: number; event: Event };
type State = {
  sequence: number; streams: Record<Stream, Reading[]>;
  decisions: Record<Decision, Revision[]>; decision_journal: Change[];
  withdrawals: Withdrawal[];
};
const decisions: Decision[] = ["lending", "cleaning_plan"];

export class Museum {
  private state: State = {
    sequence: 0, streams: { catalog_rec: [], condition_rec: [] },
    decisions: { lending: [], cleaning_plan: [] }, decision_journal: [], withdrawals: [],
  };

  // A rejected event leaves the earlier state intact.
  dispatch(event: Event, payload: { item?: number } = {}): string | undefined {
    const next = structuredClone(this.state);
    next.sequence++;
    const withdrawn = (id: string) => next.withdrawals.some(record => record.evidence === id);
    const record = (decision: Decision, revision: Revision, change: Change["change"], because: string[]) => {
      next.decision_journal.push({
        decision, commitment: revision.id, change, sequence: next.sequence,
        event, because: [...because], caveats: [],
      });
    };
    const inspect = (stream: Stream, full: string) => {
      const history = next.streams[stream];
      if (history.length >= 8) return full;
      history.push({ id: stream + "@" + (history.length + 1), value: 1, sequence: next.sequence, event });
    };
    const commit = (
      decision: Decision, stream: Stream, missing: string, duplicate: string, full: string,
    ) => {
      const reading = next.streams[stream].at(-1);
      if (!reading) return missing;
      if (withdrawn(reading.id)) return "Inspect the corrected catalog first.";
      const history = next.decisions[decision];
      if (history.length && !history.at(-1)!.reopened) return duplicate;
      if (history.length >= 4) return full;
      const revision = { id: decision + "@" + (history.length + 1), evidence: [reading.id], reopened: false };
      history.push(revision);
      record(decision, revision, "committed", revision.evidence);
    };
    const correct = () => {
      const item = payload.item;
      if (typeof item !== "number" || !Number.isInteger(item) || item < 1 || item > 8) {
        return "No such catalog reading.";
      }
      const reading = next.streams.catalog_rec[item - 1];
      if (!reading) return "No such catalog reading.";
      if (withdrawn(reading.id)) return "Catalog reading already corrected.";
      const ordinal = next.withdrawals.length + 1;
      const reason = ordinal === 1 ? "review" : "review@" + ordinal;
      next.withdrawals.push({ evidence: reading.id, because: reason, sequence: next.sequence, event });
      // Check the actual frozen grounds, not the latest catalog or every decision.
      for (const decision of decisions) {
        const revision = next.decisions[decision].at(-1);
        if (revision && !revision.reopened && revision.evidence.some(withdrawn)) {
          revision.reopened = true;
          record(decision, revision, "reopened", [reason]);
        }
      }
    };
    let rejection: string | undefined;
    switch (event) {
      case "inspect_catalog":
        rejection = inspect("catalog_rec", "Catalog history is full."); break;
      case "inspect_condition":
        rejection = inspect("condition_rec", "Condition history is full."); break;
      case "approve_loan":
        rejection = commit("lending", "catalog_rec", "Inspect the catalog first.", "Loan already approved.", "Lending history is full."); break;
      case "schedule_cleaning":
        rejection = commit("cleaning_plan", "condition_rec", "Inspect the condition first.", "Cleaning already scheduled.", "Cleaning history is full."); break;
      case "correct_catalog":
        rejection = correct(); break;
      default: throw new Error("Unknown event: " + event);
    }
    if (!rejection) this.state = next;
    return rejection;
  }

  snapshot() {
    const s = this.state;
    const label = (decision: Decision, notTaken: string, active: string) => {
      const revision = s.decisions[decision].at(-1);
      return revision ? (revision.reopened ? "review" : active) : notTaken;
    };
    return structuredClone({
      sequence: s.sequence,
      bindings: { museum: {
        loan: label("lending", "not approved", "approved"),
        cleaning: label("cleaning_plan", "not scheduled", "scheduled"),
      } },
      commitment_grounds: Object.fromEntries(
        decisions.flatMap(d => s.decisions[d].map(r => [r.id, { evidence: r.evidence, caveats: [] }])),
      ),
      decision_journal: s.decision_journal,
      ...(s.withdrawals.length ? { withdrawals: s.withdrawals } : {}),
    });
  }
}
