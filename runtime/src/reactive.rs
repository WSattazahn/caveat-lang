//! Bounded, deterministic event programs over the CAVEAT epistemic graph.
//!
//! The host dispatches declared inputs. Source owns numeric updates and graph
//! effects; an entire event publishes atomically or leaves the session intact.

use crate::ast::{Program, Statement};
use crate::chunked::Chunked;
use crate::eval::ResourceLedger;
use crate::fast_hash::{HashMap, HashSet};
use crate::game_session::GameSymbol;
use crate::map::{CaveatMap, MapBudget, MapCommitment, MapRelation, MapWorld};
use crate::presentation::Number;
use crate::reactive_expr::{
    self, EvalError, EvalFailure, Expr, FunctionDef, HistoryRead, Reads, TrueInRoute, Value,
    ValueType,
};
pub use crate::reactive_expr::{Marker, Name, NameSet, Provenance, Tracked};
use crate::release_line::Release;
use crate::{Attention, Consequence, EpistemicGraph, NodeId, NodeKind, Relation, StopReason};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::ops::RangeInclusive;
use std::sync::{Arc, OnceLock};

const LIMIT: f64 = 1_000_000_000_000.0;
/// The caveat a withdrawal applies. See spec/caveat-withdrawal-0.1.md.
const WITHDRAWN: &str = "withdrawn";
const MAX_HISTORY_LIMIT: usize = 256;
const MAX_DECLARED_HISTORY_CAPACITY: usize = 1024;
const MAX_PROCEDURES: usize = 128;
const MAX_PROCEDURE_PARAMETERS: usize = 32;
const MAX_PROCEDURE_STEPS: usize = 4096;
const MAX_PROCEDURE_DEPTH: usize = 64;
const MAX_EVENT_STEPS: usize = 4096;
const MAX_RENEWAL_LIMIT: usize = 1024;
/// The records a windowed history holds, live and retired, until departure.
/// See spec/caveat-windows-0.1.md.
pub(crate) const MAX_WINDOWED_RECORDS: usize = 65_536;
const MAX_SCHEDULED_QUALIFICATIONS: usize = 4096;
/// `carries(EVIDENCE, CAVEAT)` is a predicate on EVIDENCE named with this
/// prefix and the caveat, so it travels through every predicate path.
const CARRIES: &str = "carries:";

/// The lineage a withdrawal adds to a value read through a record: the
/// `withdrawn` caveat alone. Built once rather than on every read.
fn withdrawn_lineage() -> &'static Provenance {
    static LINEAGE: OnceLock<Provenance> = OnceLock::new();
    LINEAGE.get_or_init(|| {
        let mut lineage = Provenance::default();
        lineage.caveats.insert(WITHDRAWN);
        lineage
    })
}

/// The union of a lineage that holds nothing with `lineage`: `lineage`
/// itself, checked as the union checks it, without copying it. Debug builds
/// compare it with the union, error included.
fn union_with_nothing(lineage: Provenance) -> Result<Provenance, EvalError> {
    #[cfg(debug_assertions)]
    let union = Provenance::default().union(&lineage);
    let taken = lineage.validate().map(|()| lineage);
    #[cfg(debug_assertions)]
    assert_eq!(
        taken, union,
        "a lineage taken whole differs from its union with nothing"
    );
    taken
}

#[cfg(test)]
mod union_with_nothing_tests {
    use super::*;

    #[test]
    fn a_lineage_taken_whole_is_its_union_with_nothing() {
        let names = |evidence: &[&str], caveats: &[&str]| {
            Provenance::from_names(
                evidence.iter().map(|name| name.to_string()),
                caveats.iter().map(|name| name.to_string()),
            )
            .unwrap()
        };
        let mut inherited = names(&["a", "b"], &["k"]);
        inherited.inherited.insert("a");
        inherited.kept.insert("k");
        let mut departed = names(&["s@1", "s@2"], &["k"]);
        assert!(departed.depart("s@1", "s", 1, 5, "source"));
        // Only a host could send these: what is inherited or kept with no
        // name it belongs to.
        let mut inherited_alone = Provenance::default();
        inherited_alone.inherited.insert("a");
        let mut kept_alone = Provenance::default();
        kept_alone.kept.insert("k");
        let mut identifiers = Provenance::default();
        for at in 0..=reactive_expr::MAX_PROVENANCE_IDENTIFIERS {
            identifiers.evidence.insert(format!("e{at}"));
        }
        let mut bytes = Provenance::default();
        bytes
            .caveats
            .insert("c".repeat(reactive_expr::MAX_PROVENANCE_BYTES + 1));
        for (case, lineage) in [
            ("nothing", Provenance::default()),
            ("one name", names(&["a"], &[])),
            ("names", names(&["a", "b"], &["k", "m"])),
            ("inherited and kept", inherited),
            ("departed", departed),
            ("inherited alone", inherited_alone),
            ("kept alone", kept_alone),
            ("too many identifiers", identifiers),
            ("too many bytes", bytes),
        ] {
            // Debug builds fail inside `union_with_nothing` first; the test's
            // output names the case.
            eprintln!("case: {case}");
            assert_eq!(
                union_with_nothing(lineage.clone()),
                Provenance::default().union(&lineage),
                "{case}"
            );
            assert_eq!(lineage.holds_nothing(), case == "nothing", "{case}");
        }
    }
}

/// The level `carries_any(…)` names after [`reactive_expr::ANY_CAVEAT`]: none
/// for any caveat, or the least consequence it counts.
fn any_caveat_level(level: &str) -> Result<Option<Consequence>, String> {
    Ok(match level {
        "" => None,
        "negligible" => Some(Consequence::Negligible),
        "low" => Some(Consequence::Low),
        "material" => Some(Consequence::Material),
        "high" => Some(Consequence::High),
        "catastrophic" => Some(Consequence::Catastrophic),
        _ => return Err(format!("carries_any names no consequence {level}")),
    })
}
/// A predicate on a live state's grounds, not on an evidence alias.
const HAS_CAVEAT: &str = "has_caveat:";

/// A read of a state declared `unset` that has no value. See
/// spec/caveat-unset-states-0.1.md.
fn unset_read(name: &str) -> EvalError {
    EvalError::new(
        EvalFailure::UnsetState,
        format!("state {name} is unset: no rule has set it; read it inside is_set({name}) or after a rule sets it"),
    )
}
pub const REACTIVE_SCHEMA: &str = "caveat-reactive/0.1";
pub const REACTIVE_VIEW_SCHEMA: &str = "caveat-reactive-view/0.1";
pub const REACTIVE_PRELUDE_SOURCE: &str = include_str!("../prelude.cav");

#[path = "reactive_save.rs"]
mod save;
pub use save::{
    Compact, ReactiveSave, SavedGraph, SavedNode, SavedResources, SavedState, REACTIVE_SAVE_SCHEMA,
};

#[path = "reactive_replay_save.rs"]
mod replay_save;
pub use replay_save::{POSITIONAL_REPLAY_SAVE_SCHEMA, REPLAY_SAVE_MAX_BYTES, REPLAY_SAVE_SCHEMA};

#[path = "reactive_outcome.rs"]
mod outcome;

#[path = "reactive_view2.rs"]
mod view2;
pub use view2::{
    CommitmentChanges, DispatchViewDeltaOutcome, DispatchViewDeltaResult, ListChanges,
    NamedChanges, OrderedGrounds, PropertyChanges, ReactiveViewV2, ViewCommitment, ViewDelta,
    ViewDeltaBase, REACTIVE_VIEW_DELTA_SCHEMA, REACTIVE_VIEW_V2_SCHEMA,
};

#[path = "reactive_view_patch.rs"]
mod view_patch;
pub use view_patch::{
    DispatchViewPatchOutcome, DispatchViewPatchResult, Entry, Item, MapChange, MemberChange,
    ViewPatch, ViewPatchBase, REACTIVE_VIEW_PATCH_SCHEMA,
};

#[path = "reactive_collector.rs"]
mod collector;
#[path = "reactive_departure.rs"]
mod departure;
#[path = "reactive_reach.rs"]
mod reach;
#[path = "reactive_relations.rs"]
mod relations;
#[path = "reactive_releases.rs"]
mod releases;
use releases::Readings;
#[path = "reactive_reads.rs"]
mod reads;
#[path = "reactive_write.rs"]
mod write;
pub use crate::reactive_archive::{ArchiveOperation, ArchiveProvenance};
#[cfg(feature = "collector-metrics")]
pub use collector::WithdrawalCollectionMetrics;
use collector::{CollectorOwner, WithdrawalCollector};
#[cfg(all(feature = "withdrawal-extraction-profile", not(target_arch = "wasm32")))]
pub use departure::WithdrawalExtractionProfile;
pub use departure::{ArchiveEntry, ArchiveItem, Holder};
use write::{
    Logged, NameTable, NamedRecords, Observations, RecordMap, Records, Same, Sealed, SealedGraph,
};

#[cfg(all(feature = "renewal-removal-profile", not(target_arch = "wasm32")))]
#[path = "reactive_renewal_profile.rs"]
mod renewal_profile;
#[cfg(all(feature = "renewal-removal-profile", not(target_arch = "wasm32")))]
pub use renewal_profile::{RemovalProfile, RenewalRemovalProfile};

#[cfg(all(feature = "event-phase-profile", not(target_arch = "wasm32")))]
#[path = "reactive_event_profile.rs"]
mod event_profile;
#[cfg(all(feature = "event-phase-profile", not(target_arch = "wasm32")))]
pub use event_profile::{
    current_event_phase_index, EventPhase, EventPhaseProfile, EVENT_PHASE_COUNT, EVENT_PHASE_NAMES,
};

#[path = "reactive_identifiers.rs"]
mod identifiers;

#[path = "reactive_check.rs"]
mod check;
pub use check::{
    check_save_with, check_source, check_source_with, CheckOptions, CheckReport, Diagnostic,
    LateCaveatGap, Related, CHECK_SCHEMA,
};

#[path = "reactive_interface.rs"]
mod interface;

#[cfg(test)]
#[path = "reactive_unchanged_tests.rs"]
mod unchanged_tests;
use identifiers::{Identifiers, MAX_IDENTIFIER_LIMIT};
pub use interface::{
    interface_source, InterfaceBinding, InterfaceCue, InterfaceDecisions, InterfaceEvent,
    InterfaceParameter, InterfaceReadings, InterfaceState, ProgramInterface, INTERFACE_SCHEMA,
};
use outcome::DispatchFailure;
pub use outcome::{
    DispatchFatal, DispatchOutcome, DispatchResult, DispatchViewOutcome, DispatchViewResult,
    RejectionCode, RejectionOrigin, DISPATCH_SCHEMA,
};

/// Compile the standard library through the same parser and function checker
/// as application source. Nothing in the host implements these algorithms.
pub(crate) fn prelude_functions() -> Result<BTreeMap<String, FunctionDef>, String> {
    source_functions(REACTIVE_PRELUDE_SOURCE)
}

fn source_functions(source: &str) -> Result<BTreeMap<String, FunctionDef>, String> {
    let mut functions = BTreeMap::new();
    for statement in crate::parser::parse(source)?.statements {
        let Statement::Reactive(Directive::Function(function)) = statement else {
            return Err("reactive prelude may contain only pure function definitions".into());
        };
        let name = function.name.clone();
        if functions.insert(name.clone(), function).is_some() {
            return Err(format!("duplicate prelude function {name}"));
        }
    }
    reactive_expr::validate_functions(&functions)?;
    Ok(functions)
}

#[cfg(test)]
mod prelude_tests {
    use super::*;

    #[test]
    fn the_prelude_defines_the_functions_the_function_limit_excludes() {
        assert_eq!(
            prelude_functions().unwrap().len(),
            reactive_expr::PRELUDE_FUNCTIONS
        );
    }

    #[test]
    fn changing_only_prelude_source_changes_numeric_and_formatting_algorithms() {
        let evaluate = |source: &str, expression: &str| {
            let functions = source_functions(source).unwrap();
            let expression = reactive_expr::expand(
                &reactive_expr::parse_unresolved(expression).unwrap(),
                &functions,
            )
            .unwrap();
            expression
                .evaluate(&|_| None, &|_, _| Err("pure library has no graph".into()))
                .unwrap()
        };
        let alternative = REACTIVE_PRELUDE_SOURCE
            .replace(
                "fn abs(value) = if(value < 0, -value, value + 0);",
                "fn abs(value) = value * value;",
            )
            .replace("text(round(value))", "text(floor(value))");
        assert_eq!(
            evaluate(REACTIVE_PRELUDE_SOURCE, "abs(-8)"),
            Value::Number(8.0)
        );
        assert_eq!(evaluate(&alternative, "abs(-8)"), Value::Number(64.0));
        assert_eq!(
            evaluate(REACTIVE_PRELUDE_SOURCE, "number_text(12.6)"),
            Value::Text("13".into())
        );
        assert_eq!(
            evaluate(&alternative, "number_text(12.6)"),
            Value::Text("12".into())
        );
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Parameter {
    pub name: String,
    pub min: Number,
    pub max: Number,
    #[serde(skip_serializing_if = "ParameterDomain::is_numeric")]
    pub domain: ParameterDomain,
}

/// What a host may send for a parameter. See spec/caveat-typed-parameters-0.1.md.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ParameterDomain {
    Numeric,
    /// `NAME kind KIND`: an entity of that kind, sent by name. Its value is the
    /// entity's position in the kind, counted from 1 as `$index` counts.
    Entity {
        kind: String,
        members: Vec<String>,
    },
    /// `NAME in A B C`: one of these names, sent as text. Its value is the
    /// name's position, counted from 1.
    Member {
        members: Vec<String>,
    },
    /// `NAME id`: any text, learned at run time. Its value is the text's
    /// handle in the session. See spec/caveat-identifiers-0.1.md.
    Identifier {
        limit: usize,
    },
}

impl ParameterDomain {
    fn is_numeric(&self) -> bool {
        matches!(self, Self::Numeric)
    }

    fn members(&self) -> &[String] {
        match self {
            Self::Numeric | Self::Identifier { .. } => &[],
            Self::Entity { members, .. } | Self::Member { members } => members,
        }
    }
}

/// The caveats a `sample ... with` puts on the reading it takes, and the
/// condition under which it does: spec/caveat-reading-caveats-0.1.md.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadingCaveats {
    pub caveats: Vec<String>,
    pub condition: Option<Expr>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Effect {
    Call {
        name: String,
        arguments: Vec<Expr>,
    },
    /// `stance` is absent for a neutral sample. See
    /// spec/caveat-neutral-sample-0.1.md.
    Sample {
        stream: String,
        value: Expr,
        stance: Option<(Relation, String)>,
        /// `noting EXPRESSION`: the text of the identifier it names, kept
        /// with the reading. See spec/caveat-reading-notes-0.1.md.
        note: Option<Box<Expr>>,
        /// `with CAVEAT[, CAVEAT…] [when CONDITION]`: caveats on this
        /// reading alone. See spec/caveat-reading-caveats-0.1.md.
        with: Option<Box<ReadingCaveats>>,
    },
    Emit {
        name: String,
    },
    /// Fail the event with this message. Nothing the event did is kept.
    Reject {
        message: String,
    },
    /// A caveat learned late: every current value that depends on the evidence
    /// gains it. Decisions already made keep what they were made on. See
    /// spec/caveat-late-qualification-0.1.md.
    Qualify {
        evidence: String,
        caveat: String,
        /// `after SECONDS`: apply once that much time has passed, to the
        /// occurrence current now. See spec/caveat-renewal-0.1.md.
        after: Option<Expr>,
        /// `qualify occurrence(EVIDENCE, INDEX) …`: the held occurrence the
        /// index names instead of the current one. See
        /// spec/caveat-earlier-occurrence-0.1.md.
        index: Option<Box<Expr>>,
        /// `qualify latest(NAME) …`: a reading stream's current reading, or
        /// the evidence's current occurrence. See spec/caveat-latest-0.1.md.
        latest: bool,
    },
    /// Record that the live qualifications of every held occurrence of the
    /// evidence by the caveat no longer stand. See
    /// spec/caveat-take-back-0.1.md.
    Unqualify {
        evidence: String,
        caveat: String,
        /// `unqualify occurrence(EVIDENCE, INDEX) …`: only the held occurrence
        /// the index names. See spec/caveat-earlier-occurrence-0.1.md.
        index: Option<Box<Expr>>,
        /// `unqualify latest(NAME) …`: only a reading stream's current
        /// reading, or the evidence's current occurrence. See
        /// spec/caveat-latest-0.1.md.
        latest: bool,
    },
    /// Give renewable evidence a new occurrence: from now on its name means a
    /// new, unobserved piece of evidence. See spec/caveat-renewal-0.1.md.
    Renew {
        evidence: String,
    },
    /// `reinstate EVIDENCE because REASON;`: stand behind withdrawn evidence
    /// again by creating a new observed occurrence grounded on `because`.
    /// See spec/caveat-reinstatement-0.1.md.
    Reinstate {
        evidence: String,
        because: String,
    },
    /// `withdraw EVIDENCE because REASON;` or `withdraw latest(STREAM) …`:
    /// record that an observation is no longer stood behind. The target is
    /// `Named`, `Latest`, `Occurrence` or `Every`. See
    /// spec/caveat-withdrawal-0.1.md.
    Withdraw {
        target: EvidenceSelector,
        because: String,
    },
    /// `unset STATE`: take a state declared `unset` back to having no value,
    /// lineage or grounds. See spec/caveat-unset-states-0.1.md.
    Unset {
        name: String,
    },
    Set {
        name: String,
        value: Expr,
        /// Authored grounds; `None` grounds the state on its value expression.
        /// See spec/caveat-explanations-0.2.md.
        because: Option<Vec<Expr>>,
    },
    /// Record an observation without a stance toward any claim.
    Observe {
        evidence: String,
    },
    Reveal {
        evidence: String,
        relation: Relation,
        claim: String,
    },
    Examine {
        caveat: String,
        cost: u64,
    },
    Commit {
        action: String,
        reason: StopReason,
        using: Option<Expr>,
        /// `citing X, Y`: grounds without a value. See spec/caveat-citing-0.1.md.
        citing: Vec<Expr>,
        /// `permitted by GRANT [for X]`. See spec/caveat-permission-0.1.md.
        /// Boxed so that adding `citing` leaves `Effect` smaller than before.
        permission: Option<Box<PermissionClause>>,
        retaining: Vec<String>,
        /// `retaining C because E`: each caveat that names a reason, with that
        /// evidence and `qualified(1, E)` to read it. See
        /// spec/caveat-retention-reasons-0.1.md. The flag is `because once E`,
        /// a reason no other commitment may hold. See
        /// spec/caveat-untrusted-sources-0.1.md.
        reasons: Vec<(String, String, Expr, bool)>,
    },
    /// `reopen D because E`, and from 1.2 `hold D because E` and
    /// `release D because E`, which share its target and selector. See
    /// spec/caveat-holds-0.1.md.
    Reopen {
        action: String,
        because: EvidenceSelector,
        form: DecisionChange,
    },
    /// From 1.3, `resolve D = VALUE because E [materialized C, …]`, or of
    /// `revision(D, K)`. See spec/caveat-outcomes-0.1.md.
    Resolve(Box<Resolution>),
}

/// A `resolve` effect: the outcome it records and the revision it records
/// it on. See spec/caveat-outcomes-0.1.md.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resolution {
    pub action: String,
    /// `revision(D, K)`: K. Otherwise the current revision.
    pub revision: Option<Expr>,
    pub value: Expr,
    pub because: EvidenceSelector,
    pub materialized: Vec<String>,
}

/// What `resolve` recorded on a revision. See spec/caveat-outcomes-0.1.md.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Outcome {
    pub value: f64,
    /// The evidence the outcome was read from, in observation order.
    pub because: Vec<String>,
    /// The revision's retained caveats that came true, in source order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub materialized: Vec<String>,
    pub sequence: u64,
    pub event: String,
    /// The value's lineage, the evidence's and the guard's, frozen.
    pub lineage: Provenance,
}

/// What a `reopen`, `hold` or `release` effect does to a decision. See
/// spec/caveat-holds-0.1.md.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DecisionChange {
    Reopen,
    Hold,
    Release,
}

impl DecisionChange {
    pub fn verb(self) -> &'static str {
        match self {
            Self::Reopen => "reopen",
            Self::Hold => "hold",
            Self::Release => "release",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EvidenceSelector {
    Named(String),
    Latest(String),
    /// Observed evidence in a state's grounds that currently bears a caveat.
    Caveated {
        state: String,
        caveat: String,
    },
    /// `occurrence(EVIDENCE, INDEX)`: a held occurrence of renewable evidence,
    /// chosen when the effect runs. See spec/caveat-earlier-occurrence-0.1.md.
    Occurrence {
        evidence: String,
        index: Box<Expr>,
    },
    /// `withdraw every NAME`: every held, observed occurrence of a reading
    /// stream or of evidence and the streams that read from it, listed when
    /// the effect runs. Only `withdraw` takes it. See
    /// spec/caveat-untrusted-sources-0.1.md.
    Every(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rule {
    pub event: String,
    pub condition: Expr,
    pub effect: Effect,
}

/// An ordered effect program. Parameters are frozen numeric values; global
/// state and graph reads observe earlier effects in the same transaction.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Procedure {
    pub name: String,
    /// Numeric parameters, in order.
    pub parameters: Vec<String>,
    /// Parameters that name a graph symbol. A procedure with any is a
    /// template: each call is specialized with the names it passes. See
    /// spec/caveat-procedure-symbols-0.1.md.
    pub symbol_parameters: Vec<SymbolParameter>,
    pub body: Vec<GuardedEffect>,
}

/// `NAME evidence`, `NAME claim`, `NAME caveat`, `NAME readings` or
/// `NAME decisions` in a parameter list.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SymbolParameter {
    /// Its position among all the procedure's parameters, from 0.
    pub position: usize,
    pub name: String,
    pub kind: String,
}

/// How many procedures specialization may add, over the declared ones.
const MAX_SPECIALIZED_PROCEDURES: usize = 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GuardedEffect {
    pub condition: Expr,
    pub effect: Effect,
}

fn expand_effect(
    effect: &mut Effect,
    functions: &BTreeMap<String, FunctionDef>,
    defines: &BTreeMap<String, Expr>,
) -> Result<(), String> {
    match effect {
        Effect::Set { value, because, .. } => {
            *value = reactive_expr::expand_with(value, functions, defines)?;
            for citation in because.iter_mut().flatten() {
                *citation = reactive_expr::expand_with(citation, functions, defines)?;
            }
        }
        Effect::Sample {
            value, note, with, ..
        } => {
            *value = reactive_expr::expand_with(value, functions, defines)?;
            if let Some(note) = note {
                **note = reactive_expr::expand_with(note, functions, defines)?;
            }
            if let Some(condition) = with.as_mut().and_then(|with| with.condition.as_mut()) {
                *condition = reactive_expr::expand_with(condition, functions, defines)?;
            }
        }
        Effect::Qualify { after, index, .. } => {
            for value in after
                .iter_mut()
                .chain(index.iter_mut().map(|index| &mut **index))
            {
                *value = reactive_expr::expand_with(value, functions, defines)?;
            }
        }
        Effect::Unqualify {
            index: Some(index), ..
        }
        | Effect::Withdraw {
            target: EvidenceSelector::Occurrence { index, .. },
            ..
        }
        | Effect::Reopen {
            because: EvidenceSelector::Occurrence { index, .. },
            ..
        } => {
            **index = reactive_expr::expand_with(index, functions, defines)?;
        }
        Effect::Commit {
            using,
            citing,
            permission,
            reasons,
            ..
        } => {
            let scope = permission.as_mut().and_then(|clause| clause.scope.as_mut());
            let reasons = reasons.iter_mut().map(|(_, _, reading, _)| reading);
            for value in using
                .iter_mut()
                .chain(citing.iter_mut())
                .chain(scope)
                .chain(reasons)
            {
                *value = reactive_expr::expand_with(value, functions, defines)?;
            }
        }
        Effect::Call { arguments, .. } => {
            for argument in arguments {
                *argument = reactive_expr::expand_with(argument, functions, defines)?;
            }
        }
        // D139: an outcome's value and indexes call functions like any
        // other effect's expressions.
        Effect::Resolve(resolution) => {
            let Resolution {
                revision,
                value,
                because,
                ..
            } = &mut **resolution;
            *value = reactive_expr::expand_with(value, functions, defines)?;
            if let Some(revision) = revision {
                *revision = reactive_expr::expand_with(revision, functions, defines)?;
            }
            if let EvidenceSelector::Occurrence { index, .. } = because {
                **index = reactive_expr::expand_with(index, functions, defines)?;
            }
        }
        _ => {}
    }
    Ok(())
}

/// Expands every expression a directive holds: its source function calls,
/// and the defines it reads. These are all the expressions of a program that
/// are expanded, so a call of `min` or `max` is read as a choice here or
/// nowhere (`FunctionDef::choice`); `caveat check` asks the same of one
/// statement at a time.
fn expand_directive(
    directive: &mut Directive,
    functions: &BTreeMap<String, FunctionDef>,
    defines: &BTreeMap<String, Expr>,
) -> Result<(), String> {
    match directive {
        Directive::State { initial, .. } => {
            *initial = reactive_expr::expand_with(initial, functions, defines)?
        }
        Directive::Rule(rule) => {
            rule.condition = reactive_expr::expand_with(&rule.condition, functions, defines)?;
            expand_effect(&mut rule.effect, functions, defines)?;
        }
        Directive::Procedure(procedure) => {
            for step in &mut procedure.body {
                step.condition = reactive_expr::expand_with(&step.condition, functions, defines)?;
                expand_effect(&mut step.effect, functions, defines)?;
            }
        }
        Directive::Binding(binding) => {
            binding.condition = reactive_expr::expand_with(&binding.condition, functions, defines)?;
            if let BindingExpression::Expression(value) = &mut binding.value {
                *value = reactive_expr::expand_with(value, functions, defines)?;
            }
            for citation in binding.because.iter_mut().flatten() {
                *citation = reactive_expr::expand_with(citation, functions, defines)?;
            }
        }
        // Expanded on its own too, so a cycle or bad call in an unused
        // define is still an error.
        Directive::Define { expression, .. } => {
            *expression = reactive_expr::expand_with(expression, functions, defines)?;
        }
        _ => {}
    }
    Ok(())
}

/// The parameters an effect runs with. An event's parameters are plain. A
/// procedure's are its evaluated arguments, read two ways: `evaluate` reads
/// each argument's lineage and `evaluate_grounds` its grounds, so a parameter
/// grounds a value as its argument would inline (F268).
enum Parameters<'a> {
    /// An event's payload in declared parameter order: zero `BTreeMap` or key
    /// `String` allocation on the hot JSON dispatch path.
    Slots {
        signature: &'a [Parameter],
        values: &'a [f64],
    },
    /// An event's payload, read where it is: a plain value has the same
    /// lineage and grounds, so nothing is copied for either.
    Payload(&'a BTreeMap<String, f64>),
    /// A procedure's arguments.
    Arguments {
        lineage: BTreeMap<String, Tracked<f64>>,
        grounds: BTreeMap<String, Tracked<f64>>,
    },
}

impl Default for Parameters<'_> {
    /// No parameters, as for a binding or a state's initial value.
    fn default() -> Self {
        Self::Arguments {
            lineage: BTreeMap::new(),
            grounds: BTreeMap::new(),
        }
    }
}

impl Parameters<'_> {
    /// The parameter `name`, with what its value rests on.
    fn lineage(&self, name: &str) -> Option<Tracked<f64>> {
        match self {
            Self::Slots { signature, values } => signature
                .iter()
                .position(|parameter| parameter.name == name)
                .map(|index| Tracked::plain(values[index])),
            Self::Payload(payload) => payload.get(name).map(|&value| Tracked::plain(value)),
            Self::Arguments { lineage, .. } => lineage.get(name).cloned(),
        }
    }

    /// The parameter `name`, with what its grounds rest on.
    fn grounds(&self, name: &str) -> Option<Tracked<f64>> {
        match self {
            Self::Slots { signature, values } => signature
                .iter()
                .position(|parameter| parameter.name == name)
                .map(|index| Tracked::plain(values[index])),
            Self::Payload(payload) => payload.get(name).map(|&value| Tracked::plain(value)),
            Self::Arguments { grounds, .. } => grounds.get(name).cloned(),
        }
    }
}

struct ExecutionBudget {
    remaining: usize,
    depth: usize,
}

/// What remains of a rule's guard once its leading compiled route terms have
/// matched the event payload.
#[derive(Debug, Clone, Default)]
enum RouteBody {
    /// Every term of the guard was covered by `terms`, or was a `true` that
    /// 1.5.0's reading strips (or the guard was `true`), so a matching
    /// payload makes the guard `true` with empty provenance.
    #[default]
    AlwaysTrue,
    /// The remainder after stripping `stripped_nodes` AST nodes of leading
    /// route terms, and of any `true` 1.5.0's reading strips, from the front
    /// of the guard.
    Expr { expr: Expr, stripped_nodes: usize },
}

/// A rule's route, compiled at load (`compile_route`), and the work the rule
/// counts when an event's payload routes it elsewhere.
#[derive(Debug, Clone, Default)]
struct Route {
    /// Each term's parameter, by its place among the event's declared
    /// parameters, and the value that keeps the route open.
    terms: Vec<(usize, f64)>,
    /// The steps `retain_skipped_effect` spends on the rule when its guard is
    /// false and rests on nothing: one, and through a call one for each step
    /// of its procedure, nested calls included.
    steps: usize,
    /// What still needs evaluating when `terms` match the payload.
    body: RouteBody,
}

impl ExecutionBudget {
    fn spend(&mut self) -> Result<(), DispatchFailure> {
        self.remaining = self.remaining.checked_sub(1).ok_or_else(|| {
            DispatchFailure::rejected(
                RejectionOrigin::Limit,
                RejectionCode::WorkLimit,
                format!("event exceeds work limit {MAX_EVENT_STEPS}"),
            )
        })?;
        Ok(())
    }

    fn enter(&mut self) -> Result<(), DispatchFailure> {
        if self.depth >= MAX_PROCEDURE_DEPTH {
            return Err(DispatchFailure::rejected(
                RejectionOrigin::Limit,
                RejectionCode::DepthLimit,
                format!("procedure exceeds call depth limit {MAX_PROCEDURE_DEPTH}"),
            ));
        }
        self.depth += 1;
        Ok(())
    }
}

#[cfg(test)]
mod dispatch_budget_tests {
    use super::*;

    #[test]
    fn defensive_depth_failure_is_classified_without_changing_legacy_text() {
        let mut budget = ExecutionBudget {
            remaining: MAX_EVENT_STEPS,
            depth: MAX_PROCEDURE_DEPTH,
        };
        let failure = budget.enter().unwrap_err();
        assert_eq!(
            failure.to_string(),
            format!("procedure exceeds call depth limit {MAX_PROCEDURE_DEPTH}")
        );
        let report = serde_json::to_value(failure.outcome().unwrap()).unwrap();
        assert_eq!(report["origin"], "limit");
        assert_eq!(report["code"], "depth_limit");
        assert_eq!(budget.depth, MAX_PROCEDURE_DEPTH);
    }
}

#[cfg(test)]
mod elapsed_guard_tests {
    use super::*;

    // F151: the accumulator cannot become nonfinite through declared bounds,
    // whose magnitude is at most 1e12, nor through restore, which refuses a
    // nonfinite clock. The guard is reached here only by setting the clock
    // directly, which no public entry point can do.
    #[test]
    fn f151_nonfinite_clock_refuses_the_event_as_bound_exceeded() {
        let source = "event advance dt min 0 max 1; clock advance every 1; event idle;";
        let mut session = ReactiveSession::from_source(source).unwrap();
        session.elapsed = f64::INFINITY;
        let before = session.snapshot();
        let outcome = session
            .dispatch_outcome_json("advance", r#"{"dt":1}"#)
            .unwrap();
        let report = serde_json::to_value(outcome).unwrap();
        assert_eq!(report["outcome"], "rejected");
        assert_eq!(report["origin"], "evaluation");
        assert_eq!(report["code"], "bound_exceeded");
        assert_eq!(session.snapshot(), before, "the refusal rolls back");
        let shown = session.dispatch_json("idle", "{}").unwrap();
        assert_eq!(shown.sequence, before.sequence + 1, "the session continues");
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Directive {
    Procedure(Procedure),
    Readings {
        name: String,
        template: String,
        limit: usize,
        /// `window N` in place of `limit N`: spec/caveat-windows-0.1.md.
        window: bool,
    },
    Decisions {
        name: String,
        limit: usize,
        /// `window N` in place of `limit N`: spec/caveat-decision-windows-0.1.md.
        window: bool,
        /// `reopened by …`. See spec/caveat-reopening-triggers-0.1.md.
        triggers: Vec<ReopeningTrigger>,
        /// `irreversible`. See spec/caveat-foreclosure-0.1.md.
        irreversible: bool,
        /// `forecloses ACTION, …`: for an irreversible series, the actions it
        /// forecloses once committed; for any other, the actions it
        /// forecloses while its current revision is in force. See
        /// spec/caveat-foreclosure-0.2.md.
        forecloses: Vec<String>,
        /// `irreversible strict`: its commits check every caveat in their
        /// lineage, not only in their grounds. See
        /// spec/caveat-strict-irreversible-0.1.md.
        strict: bool,
    },
    /// `renewable EVIDENCE limit N;` or `renewable EVIDENCE window N;`
    Renewable {
        evidence: String,
        limit: usize,
        window: bool,
    },
    /// `journal window N;`
    JournalWindow {
        limit: usize,
    },
    /// `identifiers limit N;`
    Identifiers {
        limit: usize,
    },
    /// `work skips other routes;` See spec/caveat-routed-work-0.1.md.
    RoutedWork,
    /// `agent NAME [sends EVENT, …];` See spec/caveat-agents-0.1.md.
    Agent {
        name: String,
        sends: Vec<String>,
    },
    Function(FunctionDef),
    Binding(Binding),
    Cue(Cue),
    Control {
        name: String,
        control: Control,
    },
    Clock(Clock),
    State {
        name: String,
        initial: Expr,
        min: Number,
        max: Number,
        /// `state NAME unset;`: no value until a rule sets it; `initial` is
        /// unused. See spec/caveat-unset-states-0.1.md.
        unset: bool,
    },
    Event {
        name: String,
        parameters: Vec<Parameter>,
    },
    Rule(Rule),
    /// `define NAME = EXPRESSION;`, inlined where NAME is read.
    Define {
        name: String,
        expression: Expr,
    },
    /// `threshold NAME = NUMBER;`: a named number a commitment lists when
    /// it reads it. See spec/caveat-thresholds-0.1.md.
    Threshold {
        name: String,
        value: Number,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BindingExpression {
    Expression(Expr),
    Text(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Binding {
    pub target: String,
    pub property: String,
    pub value: BindingExpression,
    pub condition: Expr,
    /// What this binding cites when it wins: `None` cites its whole lineage,
    /// `Some(vec![])` is `because nothing`. See spec/caveat-explanations-0.1.md.
    pub because: Option<Vec<Expr>>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(untagged)]
pub enum BindingValue {
    Number(f64),
    Bool(bool),
    Text(String),
}

impl BindingValue {
    pub fn as_number(&self) -> Option<f64> {
        if let Self::Number(value) = self {
            Some(*value)
        } else {
            None
        }
    }
    pub fn as_bool(&self) -> Option<bool> {
        if let Self::Bool(value) = self {
            Some(*value)
        } else {
            None
        }
    }
    pub fn as_str(&self) -> Option<&str> {
        if let Self::Text(value) = self {
            Some(value)
        } else {
            None
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum CueColor {
    Number(u32),
    Text(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Cue {
    Sound {
        id: String,
        frequency: Number,
        duration: Number,
        gain: Number,
    },
    Toast {
        id: String,
        text: String,
        duration: Number,
    },
    Flash {
        id: String,
        target: String,
        duration: Number,
    },
    Ring {
        id: String,
        target: String,
        color: CueColor,
        duration: Number,
    },
}

impl Cue {
    pub fn id(&self) -> &str {
        match self {
            Self::Sound { id, .. }
            | Self::Toast { id, .. }
            | Self::Flash { id, .. }
            | Self::Ring { id, .. } => id,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Control {
    pub event: String,
    pub reset: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Clock {
    pub event: String,
    pub step: Number,
    /// `clock EVENT every STEP integer`: time counts whole units
    /// (spec/caveat-elapsed-0.1.md, "Integer clocks"). Published only when
    /// set, so a clock without it keeps its metadata bytes.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub integer: bool,
}

/// The largest whole number of units an integer clock reads, 2^53 - 1: the
/// integers binary64 and a JSON host hold exactly.
pub(crate) const MAX_INTEGER_CLOCK: f64 = 9_007_199_254_740_991.0;

/// A whole number of integer-clock units within +-(2^53 - 1).
pub(crate) fn whole_clock_reading(value: f64) -> bool {
    value.fract() == 0.0 && value.abs() <= MAX_INTEGER_CLOCK
}

/// A whole delay an integer clock can wait: 0..2^53 - 1.
pub(crate) fn whole_clock_delay(value: f64) -> bool {
    whole_clock_reading(value) && value >= 0.0
}

pub type QualifiedValue = Tracked<f64>;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CommitmentBasis {
    pub value: Option<f64>,
    pub provenance: Provenance,
    /// The thresholds the commit named, with their values. Left out when it
    /// named none. See spec/caveat-thresholds-0.1.md.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub thresholds: BTreeMap<String, f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReadingOccurrence {
    pub id: String,
    pub ordinal: u64,
    pub sequence: u64,
    pub event: String,
    /// The agent the host said sent the event, in a program that declares
    /// agents. See spec/caveat-agents-0.1.md.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    pub value: f64,
    pub provenance: Provenance,
    /// Both absent for a neutral reading: spec/caveat-neutral-sample-0.1.md.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claim: Option<String>,
    /// What was observed, as text: spec/caveat-reading-notes-0.1.md.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReadingStream {
    pub template: String,
    pub limit: usize,
    pub current: Option<String>,
    /// Each reading is shared with the copies of the stream, so a sample
    /// copies the list of them and no reading.
    pub occurrences: Vec<Arc<ReadingOccurrence>>,
    pub selection_qualifications: Provenance,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DecisionRevision {
    pub id: String,
    pub previous: Option<String>,
    pub ordinal: u64,
    pub sequence: u64,
    pub event: String,
    /// How it turned out, once a `resolve` says. Left out until then. See
    /// spec/caveat-outcomes-0.1.md.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<Outcome>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DecisionSeries {
    pub limit: usize,
    pub current: Option<String>,
    pub revisions: Vec<DecisionRevision>,
    pub selection_qualifications: Provenance,
    /// While the current revision is on hold, the evidence each `hold` cited,
    /// in the order cited. Empty, and left out, otherwise. See
    /// spec/caveat-holds-0.1.md.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub on_hold: Vec<String>,
    /// The causes of the reopenings deferred while on hold, in the order
    /// deferred. Empty, and left out, when none waits.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deferred: Vec<String>,
}

/// Evidence that can be renewed, and every occurrence it has had. See
/// spec/caveat-renewal-0.1.md.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Renewal {
    pub limit: usize,
    /// First to current: the declared name, then `NAME@2`, `NAME@3`, ...
    /// Each name is shared with the copies of the record, so a renewal
    /// copies the list of them and no name.
    pub occurrences: Vec<Name>,
    /// The caveats declared on the evidence. Every occurrence inherits them.
    #[serde(skip)]
    template_caveats: Vec<NodeId>,
}

/// `qualify EVIDENCE with CAVEAT after SECONDS`, waiting for its time.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ScheduledQualification {
    /// The occurrence that was current when it was scheduled.
    pub evidence: String,
    pub caveat: String,
    /// The elapsed time when it was scheduled, and how long after that it applies.
    pub scheduled_at: f64,
    pub after: f64,
    /// The scheduling rule's guard and the delay's lineage, which join the
    /// lineage of what it qualifies.
    pub guard: Provenance,
}

#[derive(Debug, Clone, Default)]
struct LoadedGraph {
    last_node: NodeId,
    edges: usize,
    /// Every state as the program set it when it loaded; a save leaves out
    /// the states still the same as these, to the bit.
    states: Arc<Vec<Arc<StateCell>>>,
}

#[derive(Debug, Clone)]
struct StateRange {
    min: f64,
    max: f64,
    /// Declared `state NAME unset;`: `unset` and `is_set` may name it. See
    /// spec/caveat-unset-states-0.1.md.
    unset: bool,
}

/// A state's current value, with its lineage, and what it is grounded on.
#[derive(Debug, Clone)]
struct StateCell {
    value: QualifiedValue,
    grounds: Provenance,
    /// A state declared `unset` that no rule has set, or that `unset` took
    /// back: no value to read, and no lineage or grounds. See
    /// spec/caveat-unset-states-0.1.md.
    unset: bool,
}

impl StateCell {
    /// The same value to the bit, lineage and grounds. Not `==` on the
    /// number: `-0.0 == 0.0`, but the sign is observable, for example through
    /// atan2, so a state that only changed its zero's sign has changed.
    fn same(&self, other: &Self) -> bool {
        self.value.value.to_bits() == other.value.value.to_bits()
            && self.value.provenance == other.value.provenance
            && self.grounds == other.grounds
            && self.unset == other.unset
    }

    /// A state with no value: the program's start for a state declared
    /// `unset`, and what `unset STATE` leaves.
    fn unset() -> Self {
        Self {
            value: QualifiedValue {
                value: 0.0,
                provenance: Provenance::default(),
            },
            grounds: Provenance::default(),
            unset: true,
        }
    }
}

/// A compact set of small dense load-time indices (state slots or history ids).
/// Holds indices 0..64 inline with no heap allocation, spilling to `rest` only
/// for programs with more than 64 states or histories.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct SlotBits {
    first: u64,
    rest: Vec<u64>,
}

impl SlotBits {
    #[inline]
    fn insert(&mut self, slot: usize) {
        if slot < 64 {
            self.first |= 1_u64 << slot;
        } else {
            let word = (slot >> 6) - 1;
            if self.rest.len() <= word {
                self.rest.resize(word + 1, 0);
            }
            self.rest[word] |= 1_u64 << (slot & 63);
        }
    }

    #[inline]
    #[cfg(test)]
    fn is_empty(&self) -> bool {
        self.first == 0 && self.rest.is_empty()
    }

    #[inline]
    #[cfg(test)]
    fn contains(&self, slot: usize) -> bool {
        if slot < 64 {
            (self.first & (1_u64 << slot)) != 0
        } else {
            let word = (slot >> 6) - 1;
            self.rest
                .get(word)
                .is_some_and(|bits| (bits & (1_u64 << (slot & 63))) != 0)
        }
    }

    #[inline]
    fn intersects(&self, other: &Self) -> bool {
        (self.first & other.first) != 0
            || (!self.rest.is_empty()
                && !other.rest.is_empty()
                && self
                    .rest
                    .iter()
                    .zip(&other.rest)
                    .any(|(left, right)| (left & right) != 0))
    }

    #[inline]
    fn for_each_bit(&self, mut visit: impl FnMut(usize)) {
        let mut bits = self.first;
        while bits != 0 {
            let tz = bits.trailing_zeros() as usize;
            visit(tz);
            bits &= bits - 1;
        }
        for (word_index, &word) in self.rest.iter().enumerate() {
            let mut bits = word;
            let base = (word_index + 1) << 6;
            while bits != 0 {
                let tz = bits.trailing_zeros() as usize;
                visit(base + tz);
                bits &= bits - 1;
            }
        }
    }
}

/// Every declared state, in a slot fixed at load. A transaction's copy shares
/// every cell until an effect writes one, so an event copies only the states
/// it changes, and comparing before with after checks pointers first.
#[derive(Debug, Clone, Default)]
struct States {
    slots: Arc<HashMap<String, usize>>,
    names: Arc<Vec<String>>,
    cells: Arc<Vec<Arc<StateCell>>>,
}

impl States {
    fn contains_key(&self, name: &str) -> bool {
        self.slots.contains_key(name)
    }

    fn slot(&self, name: &str) -> Option<usize> {
        self.slots.get(name).copied()
    }

    fn get(&self, name: &str) -> Option<&StateCell> {
        self.slot(name).map(|slot| &*self.cells[slot])
    }

    fn value(&self, name: &str) -> Option<&QualifiedValue> {
        self.get(name).map(|cell| &cell.value)
    }

    fn names(&self) -> impl Iterator<Item = &String> {
        self.names.iter()
    }

    fn len(&self) -> usize {
        self.cells.len()
    }

    /// Load time: a new state. The caller has checked the name is unused.
    fn declare(&mut self, name: String, cell: StateCell) {
        let slot = self.names.len();
        Arc::make_mut(&mut self.slots).insert(name.clone(), slot);
        Arc::make_mut(&mut self.names).push(name);
        Arc::make_mut(&mut self.cells).push(Arc::new(cell));
    }

    fn set(&mut self, slot: usize, cell: StateCell) {
        Arc::make_mut(&mut self.cells)[slot] = Arc::new(cell);
    }

    fn cell_mut(&mut self, slot: usize) -> &mut StateCell {
        Arc::make_mut(&mut Arc::make_mut(&mut self.cells)[slot])
    }

    /// The slots of states whose value, lineage or grounds differ from `old`'s.
    fn changed_since(&self, old: &Self) -> SlotBits {
        let mut changed = SlotBits::default();
        if Arc::ptr_eq(&self.cells, &old.cells) {
            return changed;
        }
        for (slot, (new, old)) in self.cells.iter().zip(old.cells.iter()).enumerate() {
            if !Arc::ptr_eq(new, old) && !new.same(old) {
                changed.insert(slot);
            }
        }
        changed
    }

    fn values(&self) -> BTreeMap<String, QualifiedValue> {
        self.names
            .iter()
            .zip(self.cells.iter())
            .filter(|(_, cell)| !cell.unset)
            .map(|(name, cell)| (name.clone(), cell.value.clone()))
            .collect()
    }

    /// The states with no value, in name order.
    fn unset_names(&self) -> Vec<String> {
        let mut names = self
            .names
            .iter()
            .zip(self.cells.iter())
            .filter(|(_, cell)| cell.unset)
            .map(|(name, _)| name.clone())
            .collect::<Vec<_>>();
        names.sort();
        names
    }

    fn grounds(&self) -> BTreeMap<String, Provenance> {
        self.names
            .iter()
            .zip(self.cells.iter())
            .filter(|(_, cell)| !cell.unset)
            .map(|(name, cell)| (name.clone(), cell.grounds.clone()))
            .collect()
    }
}

/// A step an event runs, as the observation-order check sees it.
struct OrderStep<'a> {
    place: String,
    /// The guards of the calls that led here.
    inherited: Vec<&'a Expr>,
    /// This step's own guard, split at `and`.
    own: Vec<&'a Expr>,
    effect: &'a Effect,
}

impl<'a> OrderStep<'a> {
    fn guard(&self) -> impl Iterator<Item = &'a Expr> + '_ {
        self.inherited.iter().chain(&self.own).copied()
    }

    fn revealed(&self) -> Option<String> {
        match self.effect {
            Effect::Reveal { evidence, .. } | Effect::Observe { evidence } => {
                Some(evidence.clone())
            }
            _ => None,
        }
    }

    fn reveals(&self, evidence: &str) -> bool {
        matches!(self.effect, Effect::Reveal { evidence: revealed, .. } | Effect::Observe { evidence: revealed } if revealed == evidence)
    }

    /// Evidence this step certainly needs observed once it runs as far as the
    /// use, the guard already passed by then, and the use in words.
    fn uses(&self) -> Vec<(String, Vec<&'a Expr>, String)> {
        let mut uses = Vec::new();
        for (position, conjunct) in self.own.iter().enumerate() {
            let mut evidence = BTreeSet::new();
            conjunct.qualified_unconditionally(&mut evidence);
            let guard = self
                .inherited
                .iter()
                .chain(&self.own[..position])
                .copied()
                .collect::<Vec<_>>();
            for name in evidence {
                uses.push((name.clone(), guard.clone(), format!("qualified(…, {name})")));
            }
        }
        let guard = self.guard().collect::<Vec<_>>();
        let mut expressions = Vec::new();
        match self.effect {
            Effect::Set { value, because, .. } => {
                expressions.push(value);
                expressions.extend(because.iter().flatten());
            }
            Effect::Sample {
                value, note, with, ..
            } => {
                expressions.push(value);
                expressions.extend(note.as_deref());
                expressions.extend(with.as_ref().and_then(|with| with.condition.as_ref()));
            }
            Effect::Commit {
                using,
                citing,
                permission,
                reasons,
                ..
            } => {
                expressions.extend(using);
                expressions.extend(citing);
                expressions.extend(reasons.iter().map(|(_, _, reading, _)| reading));
                if let Some(clause) = permission {
                    if let EvidenceSelector::Named(grant) = &clause.grant {
                        uses.push((
                            grant.clone(),
                            guard.clone(),
                            format!("permitted by {grant}"),
                        ));
                    }
                    expressions.extend(&clause.scope);
                }
            }
            Effect::Call { arguments, .. } => expressions.extend(arguments),
            Effect::Qualify {
                evidence,
                after,
                index,
                latest,
                ..
            } => {
                // An earlier occurrence, or a stream's latest reading, is
                // checked when the effect runs.
                if index.is_none() && !latest {
                    uses.push((
                        evidence.clone(),
                        guard.clone(),
                        format!("qualify {evidence}"),
                    ));
                }
                expressions.extend(after);
            }
            Effect::Reopen {
                because: EvidenceSelector::Named(evidence),
                form,
                ..
            } => uses.push((
                evidence.clone(),
                guard.clone(),
                format!("{} because {evidence}", form.verb()),
            )),
            Effect::Withdraw { target, because } => {
                if let EvidenceSelector::Named(evidence) = target {
                    uses.push((
                        evidence.clone(),
                        guard.clone(),
                        format!("withdraw {evidence}"),
                    ));
                }
                uses.push((
                    because.clone(),
                    guard.clone(),
                    format!("withdraw because {because}"),
                ));
            }
            Effect::Reinstate { because, .. } => {
                uses.push((
                    because.clone(),
                    guard.clone(),
                    format!("reinstate because {because}"),
                ));
            }
            _ => {}
        }
        for expression in expressions {
            let mut evidence = BTreeSet::new();
            expression.qualified_unconditionally(&mut evidence);
            for name in evidence {
                uses.push((name.clone(), guard.clone(), format!("qualified(…, {name})")));
            }
        }
        uses
    }
}

/// What a session shows: bindings, their lineage and what each cites, with
/// what each binding group scoped to histories last consulted. Rules never
/// read any of it.
type Shown = (
    BTreeMap<String, BTreeMap<String, BindingValue>>,
    BTreeMap<String, BTreeMap<String, Provenance>>,
    BTreeMap<String, BTreeMap<String, Provenance>>,
    Vec<Option<Arc<Consulted>>>,
);

/// Every `bind` declaration for one `TARGET.PROPERTY`, and what any of them
/// can read. The property is shown from the last declaration that matches,
/// with every declaration's guard in its lineage, so the group is the unit
/// that is evaluated again or kept.
#[derive(Debug, Clone)]
struct BindingGroup {
    target: String,
    property: String,
    /// Declared state slots this group can read (constants never change).
    states: SlotBits,
    /// Queries the epistemic graph, a reading stream or a decision series.
    graph: bool,
    /// Reads the session clock independently of numeric state and the graph.
    clock: bool,
    /// Could read anything; never skip it.
    anything: bool,
    /// When every graph read names a reading stream or decision series:
    /// their load-time history ids. A graph change that touches none of them,
    /// and none of the records every value's caveats are read from, leaves
    /// the group as it was. `None` for any other graph read.
    histories: Option<SlotBits>,
    /// Indices into `binding_rules` belonging to this group, in source order.
    rules: Vec<usize>,
    /// Position of this group in `(target, property)` name order.
    order_rank: usize,
    /// `number`, `boolean` or `text`: one type for every declaration.
    value_type: &'static str,
}

/// Inverted index over `binding_groups` built once at load so an event with
/// scoped history/state changes finds its stale binding groups directly by
/// integer slot without scanning every binding group in the program.
#[derive(Debug, Default)]
struct BindingIndex {
    by_history: Vec<Vec<usize>>,
    by_state: Vec<Vec<usize>>,
    clock_groups: Vec<usize>,
    unscoped_graph_groups: Vec<usize>,
    anything_groups: Vec<usize>,
}

/// Each bound property's value type, by target and property.
type BindingTypes = BTreeMap<(String, String), &'static str>;

/// What one evaluation of a binding group scoped to histories consulted of
/// the qualification state that a read of any history can reach. A change
/// to that state that touches none of it leaves the group as it was.
/// Derived: never saved or shown, and compared only by the debug check of
/// incremental evaluation. Names are noted by key (`consulted_key`). Once
/// the evaluation has `settle`d it, each list of nodes or keys is sorted,
/// without repeats; `listed` keeps the order the records were read in.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct Consulted {
    /// Every node whose incoming `qualifies` relations, and their take-backs,
    /// were followed: the roots of each search for caveats (evidence, the
    /// claims it bears on, extra caveats) and every caveat it reached.
    reached: Vec<NodeId>,
    /// The evidence of each record read live: whether any of it is withdrawn,
    /// and the late caveats that now qualify it.
    listed: Vec<NameSet>,
    /// Each name a withdrawal was looked up for.
    withdrawals: Vec<u64>,
    /// Each predicate dependency looked up, by kind and name, found or not.
    predicates: Vec<u64>,
    /// Each renewable evidence whose occurrences were looked up.
    renewals: Vec<u64>,
}

impl Consulted {
    fn clear(&mut self) {
        self.reached.clear();
        self.listed.clear();
        self.withdrawals.clear();
        self.predicates.clear();
        self.renewals.clear();
    }

    fn settle(&mut self) {
        for keys in [
            &mut self.reached,
            &mut self.withdrawals,
            &mut self.predicates,
            &mut self.renewals,
        ] {
            keys.sort_unstable();
            keys.dedup();
        }
    }

    /// Adds the notes of a read noted apart, or of a read made again.
    fn absorb(&mut self, other: &Consulted) {
        self.reached.extend_from_slice(&other.reached);
        self.listed.extend(other.listed.iter().cloned());
        self.withdrawals.extend_from_slice(&other.withdrawals);
        self.predicates.extend_from_slice(&other.predicates);
        self.renewals.extend_from_slice(&other.renewals);
    }
}

/// The key a consulted name is noted under, in one process: equal names have
/// equal keys. Names that share a key only make a group evaluate again when
/// it need not, so a name is noted without copying it.
fn consulted_key(kind: &str, name: &str) -> u64 {
    use std::hash::BuildHasher;
    crate::fast_hash::FastState::default().hash_one((kind, name))
}

#[inline]
fn push_unique<T: PartialEq>(items: &mut Vec<T>, value: T) {
    if !items.contains(&value) {
        items.push(value);
    }
}

/// What one event changed of the qualification state a read of any history
/// can reach, when every change was an addition this can name. Stored by node
/// id, pre-hashed consulted key and shared record name so checking every
/// history-scoped binding group avoids copying or re-hashing text.
#[derive(Debug, Default)]
struct Requalified {
    /// The node each new `qualifies` relation names, the evidence of each new
    /// take-back, and the evidence of each new `supports` or `opposes`
    /// relation, whose claims it now bears on.
    nodes: Vec<NodeId>,
    /// The names of the nodes new `qualifies` relations, take-backs and
    /// withdrawals name, sharing the names index's copy when live.
    listed: Vec<Name>,
    /// `consulted_key("", evidence)` for each new withdrawal.
    withdrawals: Vec<u64>,
    /// `consulted_key(kind, name)` for each predicate dependency added,
    /// changed or cleared.
    predicates: Vec<u64>,
    /// `consulted_key("", evidence)` for each renewable evidence whose
    /// occurrences changed.
    renewals: Vec<u64>,
}

impl Requalified {
    fn is_empty(&self) -> bool {
        self.nodes.is_empty()
            && self.listed.is_empty()
            && self.withdrawals.is_empty()
            && self.predicates.is_empty()
            && self.renewals.is_empty()
    }

    /// Whether this changed anything `consulted` holds.
    fn reaches(&self, consulted: &Consulted) -> bool {
        if self.is_empty() {
            return false;
        }
        let noted = |keys: &[u64], key: u64| keys.binary_search(&key).is_ok();
        (!self.nodes.is_empty()
            && self
                .nodes
                .iter()
                .any(|&node| noted(&consulted.reached, node)))
            || (!self.listed.is_empty()
                && consulted
                    .listed
                    .iter()
                    .any(|listed| self.listed.iter().any(|name| listed.contains_name(name))))
            || (!self.withdrawals.is_empty()
                && self
                    .withdrawals
                    .iter()
                    .any(|&key| noted(&consulted.withdrawals, key)))
            || (!self.predicates.is_empty()
                && self
                    .predicates
                    .iter()
                    .any(|&key| noted(&consulted.predicates, key)))
            || (!self.renewals.is_empty()
                && self
                    .renewals
                    .iter()
                    .any(|&key| noted(&consulted.renewals, key)))
    }
}

thread_local! {
    /// The records one binding evaluation fills, one for each stale group
    /// scoped to histories. Their lists keep their room from one evaluation
    /// to the next. Never part of a session or a transaction.
    static CONSULTING: std::cell::RefCell<Vec<Consulted>> =
        const { std::cell::RefCell::new(Vec::new()) };
    /// One more than the index in `CONSULTING` of the record being filled; 0
    /// while none is.
    static NOTING: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Notes what an evaluation consults, while a record is being filled.
fn consult(note: impl FnOnce(&mut Consulted)) {
    let noting = NOTING.get();
    if noting != 0 {
        CONSULTING.with_borrow_mut(|records| note(&mut records[noting - 1]));
    }
}

/// Debug builds: runs `read`, noting what it consults in a record of its
/// own, and returns those notes settled. The record being filled, if any, is
/// left as it was.
#[cfg(debug_assertions)]
fn noted_apart<T>(read: impl FnOnce() -> T) -> (T, Consulted) {
    // Puts the record being filled back however `read` ends.
    struct Apart(usize);
    impl Drop for Apart {
        fn drop(&mut self) {
            CONSULTING.with_borrow_mut(|records| records.pop());
            NOTING.set(self.0);
        }
    }
    let slot = CONSULTING.with_borrow_mut(|records| {
        records.push(Consulted::default());
        records.len()
    });
    let _apart = Apart(NOTING.replace(slot));
    let value = read();
    let mut notes = CONSULTING.with_borrow(|records| records[slot - 1].clone());
    notes.settle();
    (value, notes)
}

/// Runs `evaluate`, noting what it consults in record `slot` of
/// `CONSULTING`, if there is one.
fn consulting<T>(slot: Option<usize>, evaluate: impl FnOnce() -> T) -> T {
    let Some(slot) = slot else {
        return evaluate();
    };
    // Stops noting however `evaluate` ends.
    struct Noted;
    impl Drop for Noted {
        fn drop(&mut self) {
            NOTING.set(0);
        }
    }
    NOTING.set(slot + 1);
    let _noted = Noted;
    evaluate()
}

/// What one event changed that an expression can read: state slots whose
/// value, lineage or grounds differ, and whether anything the graph queries
/// read (graph, observation and predicate records, commitments, histories) did.
struct Changes {
    states: SlotBits,
    graph: bool,
    clock: bool,
    /// When the graph changed: the load-time ids of the reading streams and
    /// decision series whose records changed, if every change belongs to one
    /// of them or to nothing a history read reaches. `None` when a change
    /// could reach any of them.
    histories: Option<SlotBits>,
    /// With `histories`: what changed of the qualification state any history
    /// read can reach. It reaches a group only if the group consulted it.
    requalified: Requalified,
}

impl Changes {
    fn between(old: &ReactiveSession, new: &ReactiveSession) -> Self {
        #[cfg(debug_assertions)]
        {
            old.symbols.check();
            new.symbols.check();
            old.graph.check();
            new.graph.check();
            old.check_observations();
            new.check_observations();
        }
        let states = new.states.changed_since(&old.states);
        // Copy-on-write fields an event never wrote still share their pointer.
        fn same<T: PartialEq>(old: &Arc<T>, new: &Arc<T>) -> bool {
            Arc::ptr_eq(old, new) || **old == **new
        }
        let graph = new.bindings_read_graph
            && (!new.graph.unchanged_since(&old.graph)
                || !(old.symbols.shares_all(&new.symbols) || old.symbols == new.symbols)
                || old.observations != new.observations
                || !new
                    .observation_qualifications
                    .unchanged_since(&old.observation_qualifications)
                || !new
                    .examination_qualifications
                    .unchanged_since(&old.examination_qualifications)
                || !new
                    .reopening_qualifications
                    .unchanged_since(&old.reopening_qualifications)
                || !same(&old.predicate_qualifications, &new.predicate_qualifications)
                || !new.commitment_bases.unchanged_since(&old.commitment_bases)
                || !new
                    .commitment_grounds
                    .unchanged_since(&old.commitment_grounds)
                || !new.reading_streams.unchanged_since(&old.reading_streams)
                || !new.decision_series.unchanged_since(&old.decision_series)
                || !same(&old.renewals, &new.renewals)
                || !same(&old.retired, &new.retired)
                || !same(&old.taken_back, &new.taken_back)
                || !same(&old.withdrawals, &new.withdrawals)
                || !same(&old.reinstatements, &new.reinstatements));
        let (histories, requalified) = if graph && new.bindings_scoped_to_histories {
            match Self::histories_between(old, new) {
                Some((histories, requalified)) => (Some(histories), requalified),
                None => (None, Requalified::default()),
            }
        } else if !graph {
            (Some(SlotBits::default()), Requalified::default())
        } else {
            (None, Requalified::default())
        };
        Self {
            states,
            graph,
            // Signed zero is observable, for example through atan2.
            clock: old.elapsed.to_bits() != new.elapsed.to_bits(),
            histories,
            requalified,
        }
    }

    /// The histories whose records an event changed, and what it changed of
    /// the qualification state any history read can reach: new `qualifies`
    /// relations, take-backs and withdrawals, changed predicate dependencies,
    /// renewals, and new `supports` or `opposes` relations, which bring the
    /// caveats of a claim to evidence a history read can list outside every
    /// history (a withdrawal's reason, a reopening's cause or an outcome's
    /// evidence, D036). `None` if it changed something else a read of any
    /// history can reach: an examination, retirement or permission, a record
    /// it cannot place in one history, or a record that was not only added to.
    /// Any other change to a record no history read consults (a claim, or
    /// evidence outside every history) places nowhere.
    fn histories_between(
        old: &ReactiveSession,
        new: &ReactiveSession,
    ) -> Option<(SlotBits, Requalified)> {
        fn same<T: PartialEq>(old: &Arc<T>, new: &Arc<T>) -> bool {
            Arc::ptr_eq(old, new) || **old == **new
        }
        if !new
            .examination_qualifications
            .unchanged_since(&old.examination_qualifications)
            || !same(&old.retired, &new.retired)
            || !same(&old.late_caveats, &new.late_caveats)
            || !same(&old.take_back_caveats, &new.take_back_caveats)
            || !same(&old.commitment_permissions, &new.commitment_permissions)
        {
            return None;
        }
        let mut requalified = Requalified::default();
        // Renewable evidence is declared at load. A renewal changes what its
        // name means to a read that looks up its occurrences.
        if !Arc::ptr_eq(&old.renewals, &new.renewals) {
            if old.renewals.len() != new.renewals.len() {
                return None;
            }
            for (evidence, renewal) in new.renewals.iter() {
                match old.renewals.get(evidence) {
                    Some(previous) if previous == renewal => {}
                    Some(_) => {
                        push_unique(&mut requalified.renewals, consulted_key("", evidence));
                    }
                    None => return None,
                }
            }
        }
        // Take-backs and withdrawals are only added to here.
        if !Arc::ptr_eq(&old.taken_back, &new.taken_back) {
            for record in new.taken_back.strip_prefix(old.taken_back.as_slice())? {
                let name = match new.symbols.get(&record.evidence) {
                    Some(&id) => {
                        push_unique(&mut requalified.nodes, id);
                        new.symbols
                            .shared_name_of(id)
                            .unwrap_or_else(|| Name::from(record.evidence.as_str()))
                    }
                    None => Name::from(record.evidence.as_str()),
                };
                push_unique(&mut requalified.listed, name);
            }
        }
        if !Arc::ptr_eq(&old.withdrawals, &new.withdrawals) {
            for withdrawal in new.withdrawals.strip_prefix(old.withdrawals.as_slice())? {
                let name = new
                    .symbols
                    .get(&withdrawal.evidence)
                    .and_then(|&id| new.symbols.shared_name_of(id))
                    .unwrap_or_else(|| Name::from(withdrawal.evidence.as_str()));
                push_unique(&mut requalified.listed, name);
                push_unique(
                    &mut requalified.withdrawals,
                    consulted_key("", &withdrawal.evidence),
                );
            }
        }
        if !Arc::ptr_eq(&*old.reinstatements, &*new.reinstatements) {
            for reinstatement in new
                .reinstatements
                .strip_prefix(old.reinstatements.as_slice())?
            {
                push_unique(
                    &mut requalified.renewals,
                    consulted_key("", &reinstatement.evidence),
                );
            }
        }
        if !Arc::ptr_eq(&old.predicate_qualifications, &new.predicate_qualifications) {
            let (old, new) = (&old.predicate_qualifications, &new.predicate_qualifications);
            for (kind, targets) in new.iter() {
                for (name, dependency) in targets {
                    if old.get(kind).and_then(|targets| targets.get(name)) != Some(dependency) {
                        push_unique(&mut requalified.predicates, consulted_key(kind, name));
                    }
                }
            }
            for (kind, targets) in old.iter() {
                for name in targets.keys() {
                    if new
                        .get(kind)
                        .is_none_or(|targets| !targets.contains_key(name))
                    {
                        push_unique(&mut requalified.predicates, consulted_key(kind, name));
                    }
                }
            }
        }
        // The history id a record belongs to: a history itself, or `NAME@N`.
        let history_of = |name: &str| -> Option<usize> {
            if let Some(&slot) = new.history_slots.get(name) {
                return Some(slot);
            }
            let (history, ordinal) = name.rsplit_once('@')?;
            let &slot = new.history_slots.get(history)?;
            ordinal
                .bytes()
                .all(|byte| byte.is_ascii_digit())
                .then_some(slot)
        };
        let mut changed = SlotBits::default();
        // Keyed records: every changed key must place in a history. Only the
        // records the event wrote can differ, when its log says which.
        fn keyed<M: RecordMap>(
            old: &Logged<M>,
            new: &Logged<M>,
            added_only: bool,
            place: &dyn Fn(&str) -> Option<Option<usize>>,
            changed: &mut SlotBits,
        ) -> Option<()>
        where
            M::Value: Same,
        {
            #[cfg(debug_assertions)]
            if new.written().is_some() {
                let (mut logged, mut every) = (SlotBits::default(), SlotBits::default());
                assert_eq!(
                    places(old, new, new.written(), added_only, place, &mut logged)
                        .map(|()| logged),
                    places(old, new, None, added_only, place, &mut every).map(|()| every),
                    "an event wrote a record its log does not name"
                );
            }
            places(old, new, new.written(), added_only, place, changed)
        }
        // Adds to `changed` where the records of `written` changed, or of
        // every name when `None`; `None` if one was removed, one that may
        // only be added to changed, or one changed that does not place.
        fn places<M: RecordMap>(
            old: &Logged<M>,
            new: &Logged<M>,
            written: Option<&BTreeSet<String>>,
            added_only: bool,
            place: &dyn Fn(&str) -> Option<Option<usize>>,
            changed: &mut SlotBits,
        ) -> Option<()>
        where
            M::Value: Same,
        {
            let mut check = |name: &str, value: Option<&M::Value>| -> Option<()> {
                match (old.record(name), value) {
                    (Some(previous), Some(value)) if previous.same(value) => {}
                    (None, None) => {}
                    (Some(_), None) => return None,
                    (Some(_), Some(_)) if added_only => return None,
                    (_, Some(_)) => {
                        if let Some(slot) = place(name)? {
                            changed.insert(slot);
                        }
                    }
                }
                Some(())
            };
            match written {
                Some(written) => {
                    for name in written {
                        check(name, new.record(name))?;
                    }
                }
                None => {
                    if let Some(name) = new.touched_one() {
                        check(name, new.record(name))?;
                    } else {
                        if old.records().any(|(name, _)| new.record(name).is_none()) {
                            return None;
                        }
                        for (name, value) in new.records() {
                            check(name, Some(value))?;
                        }
                    }
                }
            }
            Some(())
        }
        let placed = |name: &str| history_of(name).map(Some);
        if !Arc::ptr_eq(&old.reading_streams, &new.reading_streams) {
            keyed(
                &old.reading_streams,
                &new.reading_streams,
                false,
                &placed,
                &mut changed,
            )?;
        }
        if !Arc::ptr_eq(&old.decision_series, &new.decision_series) {
            keyed(
                &old.decision_series,
                &new.decision_series,
                false,
                &placed,
                &mut changed,
            )?;
        }
        if !Arc::ptr_eq(&old.commitment_bases, &new.commitment_bases) {
            keyed(
                &old.commitment_bases,
                &new.commitment_bases,
                false,
                &placed,
                &mut changed,
            )?;
        }
        if !Arc::ptr_eq(&old.commitment_grounds, &new.commitment_grounds) {
            keyed(
                &old.commitment_grounds,
                &new.commitment_grounds,
                false,
                &placed,
                &mut changed,
            )?;
        }
        if !Arc::ptr_eq(&old.reopening_qualifications, &new.reopening_qualifications) {
            keyed(
                &old.reopening_qualifications,
                &new.reopening_qualifications,
                false,
                &placed,
                &mut changed,
            )?;
        }
        // A new reading's qualification is new; one that changes could be
        // read through any value that holds that reading.
        if !Arc::ptr_eq(
            &old.observation_qualifications,
            &new.observation_qualifications,
        ) {
            let anywhere = |name: &str| Some(history_of(name));
            keyed(
                &old.observation_qualifications,
                &new.observation_qualifications,
                true,
                &anywhere,
                &mut changed,
            )?;
        }
        // Names only gain symbols: every node named before keeps its name.
        if !old.symbols.shares_all(&new.symbols) && !old.symbols.kept_in(&new.symbols) {
            return None;
        }
        if !old.observations.begins(&new.observations) {
            return None;
        }
        if !Arc::ptr_eq(&old.graph, &new.graph) {
            // Edges are only added here. A `qualifies` edge reaches what
            // follows the relations into the node it names. A `supports` or
            // `opposes` edge makes its evidence bear on a claim, whose
            // caveats the evidence then carries.
            let (added, nodes) = new.graph.added_since(&old.graph)?;
            let mut mark_touched = |id: NodeId| {
                if let Some(name) = new.symbols.name_of(id) {
                    if let Some(slot) = history_of(name) {
                        changed.insert(slot);
                    }
                }
            };
            for edge in added {
                match edge.relation {
                    Relation::Qualifies => {
                        if old.graph.nodes.contains_key(&edge.to) {
                            push_unique(&mut requalified.nodes, edge.to);
                            if let Some(name) = new.symbols.shared_name_of(edge.to) {
                                push_unique(&mut requalified.listed, name);
                            }
                        }
                    }
                    Relation::Supports | Relation::Opposes => {
                        if old.graph.nodes.contains_key(&edge.from) {
                            push_unique(&mut requalified.nodes, edge.from);
                        }
                        mark_touched(edge.from);
                        mark_touched(edge.to);
                    }
                    _ => {
                        mark_touched(edge.from);
                        mark_touched(edge.to);
                    }
                }
            }
            for id in nodes {
                mark_touched(id);
            }
        }
        Some((changed, requalified))
    }

    /// Whether `group` must be evaluated again. One scoped to `histories` is
    /// when one of them changed, or when the qualification state changed in
    /// something its last evaluation `consulted`; without that record, when
    /// the qualification state changed at all.
    fn touch(&self, group: &BindingGroup, consulted: Option<&Consulted>) -> bool {
        group.anything
            || (group.graph
                && self.graph
                && match (&group.histories, &self.histories) {
                    (Some(read), Some(changed)) => {
                        changed.intersects(read)
                            || consulted.map_or(!self.requalified.is_empty(), |consulted| {
                                self.requalified.reaches(consulted)
                            })
                    }
                    _ => true,
                })
            || (group.clock && self.clock)
            || self.states.intersects(&group.states)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum EffectReport {
    Sample {
        stream: String,
        id: String,
        value: f64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        relation: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target: Option<String>,
        /// `noting`: spec/caveat-reading-notes-0.1.md.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        note: Option<String>,
    },
    Reveal {
        evidence: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        relation: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target: Option<String>,
    },
    Examine {
        caveat: String,
        cost: u64,
    },
    Commit {
        action: String,
        retained: Vec<String>,
    },
    Reopen {
        action: String,
        because: String,
    },
    Qualify {
        evidence: String,
        caveat: String,
    },
    /// The occurrences whose qualification a take-back marked, in
    /// occurrence order. See spec/caveat-take-back-0.1.md.
    Unqualify {
        evidence: String,
        caveat: String,
        occurrences: Vec<String>,
    },
    Renew {
        evidence: String,
        occurrence: String,
    },
    Withdraw {
        evidence: String,
        because: String,
    },
    /// A withdrawn observation was stood behind again as a new occurrence.
    /// See spec/caveat-reinstatement-0.1.md.
    Reinstate {
        evidence: String,
        occurrence: String,
        because: String,
    },
    /// The oldest live record of a windowed history left the live graph.
    /// See spec/caveat-windows-0.1.md.
    Retire {
        history: String,
        record: String,
    },
    /// A retired record that nothing pins left the session for the archive.
    /// See spec/caveat-departure-0.1.md.
    Depart {
        history: String,
        record: String,
    },
}

/// One `reopened by` trigger: either a reading stream (optionally filtered by
/// stance and/or `changed`) or any newly observed evidence revealed bearing on
/// a claim (`any evidence supporting|opposing|on CLAIM`). See
/// spec/caveat-reopening-triggers-0.1.md, spec/caveat-changed-triggers-0.1.md
/// and spec/caveat-evidence-triggers-0.1.md.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReopeningTrigger {
    Stream {
        stream: String,
        filter: Option<(Relation, String)>,
        changed: bool,
    },
    Evidence {
        /// `Some(Relation::Supports)` for `supporting`, `Some(Relation::Opposes)`
        /// for `opposing`, or `None` for `on` (either stance).
        relation: Option<Relation>,
        claim: String,
    },
}

impl ReopeningTrigger {
    /// A neutral reading, with no stance, matches only an unfiltered
    /// stream trigger. See spec/caveat-neutral-sample-0.1.md.
    fn matches_stream(&self, stream: &str, stance: Option<&(Relation, String)>) -> bool {
        match self {
            Self::Stream {
                stream: watched,
                filter,
                ..
            } => {
                watched == stream
                    && match (filter, stance) {
                        (None, _) => true,
                        (Some((want, about)), Some((relation, claim))) => {
                            want == relation && about == claim
                        }
                        (Some(_), None) => false,
                    }
            }
            Self::Evidence { .. } => false,
        }
    }

    fn matches_stream_changed(
        &self,
        stream: &str,
        stance: Option<&(Relation, String)>,
        changed: bool,
    ) -> bool {
        match self {
            Self::Stream {
                changed: needs_change,
                ..
            } => self.matches_stream(stream, stance) && (changed || !*needs_change),
            Self::Evidence { .. } => false,
        }
    }

    /// Whether a newly observed `reveal EVIDENCE supports|opposes CLAIM`
    /// matches this trigger. See spec/caveat-evidence-triggers-0.1.md.
    pub(crate) fn matches_reveal(&self, relation: Relation, claim: &str) -> bool {
        match self {
            Self::Evidence {
                relation: want,
                claim: about,
            } => about == claim && want.is_none_or(|want| want == relation),
            Self::Stream { .. } => false,
        }
    }

    pub(crate) fn is_changed(&self) -> bool {
        matches!(self, Self::Stream { changed: true, .. })
    }

    pub(crate) fn is_evidence(&self) -> bool {
        matches!(self, Self::Evidence { .. })
    }
}

/// `permitted by GRANT [for X]` on a commit: the grant is named evidence or
/// `latest(STREAM)`, and `for X` only takes a stream's reading.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermissionClause {
    pub grant: EvidenceSelector,
    pub scope: Option<Expr>,
}

/// What a commitment was permitted by, frozen when it was made. Not its
/// grounds; the grant is in its lineage. See spec/caveat-permission-0.1.md.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PermissionRecord {
    /// The concrete grant occurrence.
    pub grant: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<PermissionScope>,
    /// The caveats the grant carried when the commitment was made.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub caveats: Vec<String>,
}

/// The two values `for X` compared: the grant's and the required one.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PermissionScope {
    pub granted: f64,
    pub required: f64,
}

/// One withdrawn observation, resolved to its occurrence when it was
/// withdrawn. See spec/caveat-withdrawal-0.1.md.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Withdrawal {
    pub evidence: String,
    pub because: String,
    pub sequence: u64,
    pub event: String,
    /// The agent the host said sent the event, in a program that declares
    /// agents. See spec/caveat-agents-0.1.md.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
}

/// One taken-back qualification: the occurrence whose live `qualifies`
/// relation by the caveat it marked, and the event that marked it. See
/// spec/caveat-take-back-0.1.md.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TakeBack {
    pub evidence: String,
    pub caveat: String,
    pub sequence: u64,
    pub event: String,
    /// The agent the host said sent the event, in a program that declares
    /// agents. See spec/caveat-agents-0.1.md.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
}

/// How many times evidence not declared `renewable` may be reinstated.
/// See spec/caveat-reinstatement-0.1.md.
pub(crate) const MAX_NON_RENEWABLE_REINSTATEMENTS: usize = 16;

/// One reinstated observation: the declared evidence, the new occurrence it
/// created, the reason it came back, and the event that reinstated it. See
/// spec/caveat-reinstatement-0.1.md.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Reinstatement {
    pub evidence: String,
    pub occurrence: String,
    pub because: String,
    pub sequence: u64,
    pub event: String,
    /// The agent the host said sent the event, in a program that declares
    /// agents. See spec/caveat-agents-0.1.md.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
}

/// One change to a decision, in the order it happened. See
/// spec/caveat-decision-journal-0.1.md.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct JournalEntry {
    /// The declared commitment or decision series.
    pub decision: String,
    /// The concrete commitment, `name@N` for a series revision.
    pub commitment: String,
    /// `committed` or `reopened`.
    pub change: String,
    pub sequence: u64,
    pub event: String,
    /// The agent the host said sent the event, in a program that declares
    /// agents. See spec/caveat-agents-0.1.md.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    /// Source-controlled elapsed time at this change. Absent in older saves.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub elapsed: Option<f64>,
    /// The commitment's frozen `using` value, if it had one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<f64>,
    /// For a commitment its grounds' evidence, for a reopening the evidence
    /// that reopened it; either way in the order it was first observed.
    pub because: Vec<String>,
    pub caveats: Vec<String>,
    /// For a commitment made with `permitted by`, its grant.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permitted_by: Option<String>,
    /// For `resolved`, the outcome's value. See spec/caveat-outcomes-0.1.md.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<f64>,
    /// For `resolved`, the retained caveats it says came true.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub materialized: Vec<String>,
}

/// What a host redraws after an event: bindings and what they cite, cues and
/// effects, commitments and their grounds, decision series and live relations.
/// Static declarations and full lineage stay in `ReactiveSnapshot`.
///
/// It borrows from the session: a view is for serializing, and copying the
/// bindings for every event cost more than building the records.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ReactiveView<'a> {
    pub schema: &'static str,
    pub sequence: u64,
    pub last_event: Option<&'a str>,
    pub bindings: &'a BTreeMap<String, BTreeMap<String, BindingValue>>,
    pub binding_explanations: &'a BTreeMap<String, BTreeMap<String, Provenance>>,
    pub cues: &'a [Cue],
    pub effects: &'a [EffectReport],
    pub commitments: Vec<MapCommitment>,
    pub commitment_grounds: &'a BTreeMap<String, Provenance>,
    pub decision_series: &'a BTreeMap<String, DecisionSeries>,
    pub decision_journal: &'a Chunked<JournalEntry>,
    pub relations: Vec<MapRelation>,
}

/// The parts of `ReactiveView` a host can ask for after an event, in the
/// view's own order. `schema`, `sequence` and `last_event` always come.
pub const VIEW_FIELDS: [&str; 9] = [
    "bindings",
    "binding_explanations",
    "cues",
    "effects",
    "commitments",
    "commitment_grounds",
    "decision_series",
    "decision_journal",
    "relations",
];

/// A selection of `VIEW_FIELDS`, one bit each in that order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ViewFields(u16);

impl ViewFields {
    /// Every field: the selection that gives `ReactiveView` itself.
    pub const ALL: Self = Self((1 << VIEW_FIELDS.len()) - 1);

    /// The named fields. A name outside `VIEW_FIELDS`, or a repeated one, is
    /// an error naming it.
    pub fn from_names<'n>(names: impl IntoIterator<Item = &'n str>) -> Result<Self, String> {
        let mut bits = 0u16;
        for name in names {
            let Some(index) = VIEW_FIELDS.iter().position(|field| *field == name) else {
                return Err(format!(
                    "unknown view field `{name}`; the fields are {}",
                    VIEW_FIELDS.join(", ")
                ));
            };
            if bits & (1 << index) != 0 {
                return Err(format!("view field `{name}` is named twice"));
            }
            bits |= 1 << index;
        }
        Ok(Self(bits))
    }

    /// The fields named by a JSON array of strings.
    pub fn from_json(text: &str) -> Result<Self, String> {
        let names: Vec<String> = serde_json::from_str(text)
            .map_err(|_| "view fields must be a JSON array of field names".to_string())?;
        Self::from_names(names.iter().map(String::as_str))
    }

    fn has(self, field: &str) -> bool {
        let index = VIEW_FIELDS
            .iter()
            .position(|name| *name == field)
            .expect("a view field");
        self.0 & (1 << index) != 0
    }
}

/// `ReactiveView` with only the selected fields. Each field it holds is
/// exactly the view's, in the view's order; the others are left out.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ReactiveViewSelection<'a> {
    pub schema: &'static str,
    pub sequence: u64,
    pub last_event: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bindings: Option<&'a BTreeMap<String, BTreeMap<String, BindingValue>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binding_explanations: Option<&'a BTreeMap<String, BTreeMap<String, Provenance>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cues: Option<&'a [Cue]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effects: Option<&'a [EffectReport]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commitments: Option<Vec<MapCommitment>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commitment_grounds: Option<&'a BTreeMap<String, Provenance>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decision_series: Option<&'a BTreeMap<String, DecisionSeries>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decision_journal: Option<&'a Chunked<JournalEntry>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relations: Option<Vec<MapRelation>>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ReactiveSnapshot {
    pub schema: String,
    pub source_id: String,
    /// SHA-256 of the exact source text, in lowercase hex. It identifies the
    /// source; it does not authenticate a save or its history.
    pub source_sha256: String,
    /// Events at or before this sequence ran before this session's lineage
    /// recorded its source digest: their decisions show the source as not
    /// recorded. Zero, and left out, when every event's source is recorded.
    #[serde(skip_serializing_if = "save::is_zero")]
    pub source_unrecorded_through: u64,
    pub sequence: u64,
    /// Seconds counted from the time event's `dt`.
    pub elapsed: f64,
    pub renewals: BTreeMap<String, Renewal>,
    /// First observations in acquisition order, present once a neutral reveal occurs.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub observations: Vec<String>,
    /// Texts received for `id` parameters: the entry at index 0 has handle 1.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub identifiers: Vec<String>,
    /// Withdrawn observations, in the order they were withdrawn.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub withdrawals: Vec<Withdrawal>,
    /// Taken-back qualifications, in the order they were taken back.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub taken_back: Vec<TakeBack>,
    /// Reinstated observations, in the order they were reinstated.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub reinstatements: Vec<Reinstatement>,
    /// What each permitted commitment was permitted by, frozen.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub commitment_permissions: BTreeMap<String, PermissionRecord>,
    /// By commitment, each retained caveat that named a reason, with the
    /// reason's occurrence. See spec/caveat-retention-reasons-0.1.md.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub retention_reasons: BTreeMap<String, BTreeMap<String, String>>,
    pub scheduled_qualifications: Vec<ScheduledQualification>,
    pub last_event: Option<String>,
    /// The agent the host said sent the last event; left out when it named
    /// none. See spec/caveat-agents-0.1.md.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_agent: Option<String>,
    pub values: BTreeMap<String, f64>,
    pub qualified_values: BTreeMap<String, QualifiedValue>,
    /// The states declared `unset` that have no value now, in name order;
    /// left out of `values` and `qualified_values`, and left out itself when
    /// empty. See spec/caveat-unset-states-0.1.md.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unset: Vec<String>,
    pub commitment_bases: BTreeMap<String, CommitmentBasis>,
    pub reading_streams: BTreeMap<String, ReadingStream>,
    pub decision_series: BTreeMap<String, DecisionSeries>,
    /// Irreversible series and the actions each forecloses, in source order.
    /// See spec/caveat-foreclosure-0.1.md.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub irreversible: BTreeMap<String, Vec<String>>,
    /// Reversible series and the actions each forecloses while in force, in
    /// source order. See spec/caveat-foreclosure-0.2.md.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub forecloses: BTreeMap<String, Vec<String>>,
    pub observation_qualifications: BTreeMap<String, Provenance>,
    pub examination_qualifications: BTreeMap<String, Provenance>,
    pub reopening_qualifications: BTreeMap<String, Provenance>,
    pub predicate_qualifications: BTreeMap<String, BTreeMap<String, Provenance>>,
    pub events: Vec<EventSignature>,
    pub bindings: BTreeMap<String, BTreeMap<String, BindingValue>>,
    pub binding_qualifications: BTreeMap<String, BTreeMap<String, Provenance>>,
    /// What each shown binding cites: a subset of its qualifications.
    pub binding_explanations: BTreeMap<String, BTreeMap<String, Provenance>>,
    /// What each state is grounded on: its content, never its control. A
    /// subset of `qualified_values`. See spec/caveat-explanations-0.2.md.
    pub value_grounds: BTreeMap<String, Provenance>,
    /// What each commitment was grounded on: its `using` content and retained
    /// caveats, without its guard or a predecessor's basis.
    pub commitment_grounds: BTreeMap<String, Provenance>,
    pub decision_journal: Vec<JournalEntry>,
    /// Each retired record of a windowed history, with the sequence of the
    /// event that retired it. See spec/caveat-windows-0.1.md.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub retired: BTreeMap<String, u64>,
    /// The histories declared with a window, `journal` for `journal window`;
    /// their `limit` is the window. Absent when none is.
    #[serde(skip_serializing_if = "BTreeSet::is_empty")]
    pub windows: BTreeSet<String>,
    pub cues: Vec<Cue>,
    pub cue_qualifications: Vec<Provenance>,
    pub controls: BTreeMap<String, Control>,
    pub clock: Option<Clock>,
    pub world: MapWorld,
    pub scenes: Vec<String>,
    pub labels: BTreeMap<String, String>,
    pub symbols: Vec<GameSymbol>,
    pub relations: Vec<MapRelation>,
    pub commitments: Vec<MapCommitment>,
    pub budget: Option<MapBudget>,
    pub effects: Vec<EffectReport>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EventSignature {
    pub name: String,
    pub parameters: Vec<Parameter>,
}

/// How a module's `hold`/`release` references bind. The historical choice
/// reproduces a positional linker bug for saves whose host identifies that
/// interpretation; it is never the default for a new session.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ModuleBindings {
    #[default]
    Scoped,
    LegacyHoldCapture,
}

/// An explicit interpretation for a historical save that does not record
/// one. A saved discriminator takes precedence, and a conflicting option is
/// refused rather than silently reinterpreting the saved session.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RestoreOptions {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_module_bindings"
    )]
    pub module_bindings: Option<ModuleBindings>,
}

/// Absence is the default; a present selector must name an interpretation,
/// so `null` is not an alternative spelling of an absent choice.
fn deserialize_module_bindings<'de, D>(deserializer: D) -> Result<Option<ModuleBindings>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = String::deserialize(deserializer)?;
    ModuleBindings::deserialize(serde::de::value::StrDeserializer::<D::Error>::new(&value))
        .map(Some)
}

/// How a save's session reads its routes, recorded only where 1.5.0 read
/// them otherwise: in a program that declares `work skips other routes;`
/// and has a `true` before a term that 1.5.0 took into a route (finding
/// D116, spec/caveat-save-0.1.md "Route reading"). An unmarked save of such
/// a program continues 1.5.0's reading. There is no other value, and no
/// restore option: the marker, or its absence, decides.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RouteReading {
    /// A `true` ends a guard's route, as spec/caveat-routed-work-0.1.md says.
    EndAtTrue,
}

/// As `deserialize_module_bindings`: a present marker must be the string.
fn deserialize_route_reading<'de, D>(deserializer: D) -> Result<Option<RouteReading>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = String::deserialize(deserializer)?;
    RouteReading::deserialize(serde::de::value::StrDeserializer::<D::Error>::new(&value)).map(Some)
}

/// The defaults a session reads its program under: what the program means
/// where it does not say (spec/caveat-defaults-0.1.md). Under Caveat 2's, a
/// rule the payload routes elsewhere costs no work, as under
/// `work skips other routes;` (spec/caveat-routed-work-0.1.md), every
/// irreversible series reads its whole lineage, as one declared `strict`
/// does (spec/caveat-strict-irreversible-0.1.md), and a `min` or `max` the
/// program calls outside a function body rests on the argument it returns,
/// as `lowest` and `highest` do (spec/caveat-choices-0.1.md). Each opt-in
/// keeps loading and then says what is already so.
///
/// A session keeps the defaults it was opened under through every save and
/// restore. A save names them only where they are Caveat 2's and the program
/// can read differently under Caveat 1's, so a save that names none is
/// continued under Caveat 1's: as the 1.x release that wrote it read the
/// program, or as either reads a program both read alike. No restore option
/// chooses: the marker, or its absence, decides.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub enum Defaults {
    /// As every 1.x release reads a program. No save names it.
    #[serde(skip)]
    Caveat1,
    /// As Caveat 2 reads it: `"defaults":"2"` in a save.
    #[serde(rename = "2")]
    Caveat2,
}

impl Defaults {
    /// The defaults a session opened fresh reads its program under in this
    /// release, and the newest a restore continues: a save that names later
    /// ones is refused, since this release does not promise to read a
    /// program as they do.
    pub const FRESH: Self = Self::Caveat2;

    /// The number a host names these defaults by (`OpenOptions`): 1 for
    /// Caveat 1's, 2 for Caveat 2's.
    pub const fn number(self) -> u8 {
        match self {
            Self::Caveat1 => 1,
            Self::Caveat2 => 2,
        }
    }
}

/// Why Caveat 2's defaults can read a program otherwise than Caveat 1's do:
/// what the program leaves unsaid that the two decide differently
/// (spec/caveat-defaults-0.1.md, "Affected programs"). Read from the program
/// when it loads under Caveat 2's defaults, where a session whose program
/// any of them holds for names its defaults in its saves. None is set for a
/// session under Caveat 1's, whose saves name none.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct Affected {
    /// The program does not declare `work skips other routes;`, and some
    /// top-level rule has a route of at least one term.
    pub(crate) routes: bool,
    /// It declares an irreversible series without `strict`.
    pub(crate) irreversible: bool,
    /// It calls `min` or `max` outside a function body.
    pub(crate) choices: bool,
}

impl Affected {
    pub(crate) fn any(self) -> bool {
        self.routes || self.irreversible || self.choices
    }
}

/// As `deserialize_module_bindings`: a present marker must be the string.
fn deserialize_defaults<'de, D>(deserializer: D) -> Result<Option<Defaults>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = String::deserialize(deserializer)?;
    Defaults::deserialize(serde::de::value::StrDeserializer::<D::Error>::new(&value)).map(Some)
}

/// What a host may ask of a session it opens fresh. `defaults` names the
/// defaults the session reads its program under, the number 1 for Caveat 1's
/// or 2 for Caveat 2's (spec/caveat-defaults-0.1.md, "Asking for the
/// defaults"): how a host sends a record of events again as the release that
/// accepted them read the program. A session opened without it has this
/// release's (`Defaults::FRESH`), and one asked for later defaults than
/// those is refused. There is no such choice for a restore: the save's
/// marker, or its absence, decides.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpenOptions {
    #[serde(default, deserialize_with = "deserialize_asked_defaults")]
    pub defaults: Option<Defaults>,
}

/// Absence asks for none; a present choice must be the number 1 or 2, so
/// `null`, a string and any other number are refused.
fn deserialize_asked_defaults<'de, D>(deserializer: D) -> Result<Option<Defaults>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    match u64::deserialize(deserializer)? {
        1 => Ok(Some(Defaults::Caveat1)),
        2 => Ok(Some(Defaults::Caveat2)),
        other => Err(serde::de::Error::custom(format!(
            "defaults must be 1 or 2, not {other}"
        ))),
    }
}

/// What a save says of how its session reads the program: each marker is
/// written only where the readings it chooses between differ for the
/// program, and its absence chooses the earlier one.
#[derive(Debug, Clone, Copy, Default)]
struct SavedReading {
    bindings: Option<ModuleBindings>,
    routes: Option<RouteReading>,
    defaults: Option<Defaults>,
}

#[derive(Debug, Clone)]
pub struct ReactiveSession {
    source_id: Arc<str>,
    source_sha256: Arc<str>,
    source_unrecorded_through: u64,
    /// Written only when corrected and historical linking differ. The raw
    /// source identity stays the same under either interpretation.
    module_bindings: Option<ModuleBindings>,
    /// Written only by a session that reads its routes otherwise than 1.5.0
    /// did: a fresh session of a program that declares `work skips other
    /// routes;` and whose routes the two readings give different terms, or
    /// one restored from its marked save. A session restored from an
    /// unmarked save of such a program reads them as 1.5.0 did and writes
    /// none (finding D116).
    routes: Option<RouteReading>,
    sequence: u64,
    last_event: Option<String>,
    states: States,
    // Copy-on-write: a transaction's copy shares these until an effect
    // changes one (`Arc::make_mut`), so an event pays for what it touches and
    // an untouched structure is recognised by pointer.
    commitment_bases: NamedRecords<CommitmentBasis>,
    /// Whether the source declares a threshold, and the thresholds each
    /// enclosing guard of the effect running now names: what a commit lists
    /// (spec/caveat-thresholds-0.1.md). Empty unless the source has one.
    has_thresholds: bool,
    guard_thresholds: Vec<BTreeMap<String, f64>>,
    /// Persistent ordered map: a sample copies only the leaf holding the
    /// stream it adds to, and no other stream or key text.
    reading_streams: NamedRecords<ReadingStream>,
    decision_series: Records<DecisionSeries>,
    /// Irreversible series and the actions each forecloses, from the source.
    /// See spec/caveat-foreclosure-0.1.md.
    irreversible: Arc<BTreeMap<String, Vec<String>>>,
    /// Reversible series that foreclose actions while in force, and those
    /// actions, from the source. See spec/caveat-foreclosure-0.2.md.
    foreclosures: Arc<BTreeMap<String, Vec<String>>>,
    /// Irreversible series declared `strict`, from the source. See
    /// spec/caveat-strict-irreversible-0.1.md.
    strict_irreversible: Arc<BTreeSet<String>>,
    renewals: Arc<BTreeMap<String, Renewal>>,
    /// Empty retains legacy edge-derived observation ordering. The first neutral
    /// reveal materializes the complete order; all later observations append.
    observations: Observations,
    /// Texts received for `id` parameters, in handle order.
    identifiers: Arc<Identifiers>,
    /// Withdrawn observations, in the order they were withdrawn.
    withdrawals: Sealed<Vec<Withdrawal>>,
    /// Taken-back qualifications, in the order they were taken back.
    taken_back: write::TakeBacks,
    /// Reinstated observations, in the order they were reinstated.
    reinstatements: write::Reinstatements,
    /// Whether this program has any `reinstate` effect, fixed at load.
    has_reinstate: bool,
    /// Declared evidence targeted by any `reinstate` effect, fixed at load.
    reinstatable_evidence: Arc<BTreeSet<String>>,
    /// The caveats some `unqualify` names, fixed at load; empty in a program
    /// that does not take back.
    take_back_caveats: Arc<BTreeSet<String>>,
    /// The caveats a `qualify` effect names: the only relations added while
    /// the session runs, so the only ones a record may lack. See
    /// spec/caveat-caveat-sources-0.1.md.
    late_caveats: Arc<BTreeSet<String>>,
    /// The nodes of `late_caveats`, each with its name, in node order. A
    /// declared caveat's name and node are fixed when the program loads.
    late_caveat_nodes: Arc<Vec<(NodeId, String)>>,
    /// Each permitted commitment's frozen permission record.
    commitment_permissions: Arc<BTreeMap<String, PermissionRecord>>,
    retention_reasons: Arc<BTreeMap<String, BTreeMap<String, String>>>,
    /// Declared reopening triggers, by series in name order, each with the
    /// condition its reopening step runs under. Fixed at load.
    reopening_triggers: Arc<Vec<(String, Vec<ReopeningTrigger>, Expr)>>,
    /// Pre-indexed reopening triggers by stream name, in series name order,
    /// each paired with its pre-built `Effect::Reopen` so `sample` allocates
    /// nothing when checking or firing triggers.
    reopening_triggers_by_stream: Arc<HashMap<String, Vec<(usize, Effect)>>>,
    /// Pre-indexed evidence reopening triggers by claim name, in series name
    /// order, deduplicated per series. See spec/caveat-evidence-triggers-0.1.md.
    reopening_triggers_by_claim: Arc<HashMap<String, Vec<usize>>>,
    /// Qualifications waiting for time to pass, in the order scheduled.
    scheduled: Arc<Vec<ScheduledQualification>>,
    /// Seconds counted from the time event's `dt`.
    elapsed: f64,
    /// The event whose `dt` counts time: the clock's, or else `tick`.
    time_event: Option<Arc<str>>,
    /// The graph as the program declared it: events add nodes after
    /// `last_node` and edges after `edges`.
    loaded: LoadedGraph,
    observation_qualifications: NamedRecords<Provenance>,
    examination_qualifications: NamedRecords<Provenance>,
    reopening_qualifications: NamedRecords<Provenance>,
    predicate_qualifications: Arc<BTreeMap<String, BTreeMap<String, Provenance>>>,
    // Fixed at load and shared by every transaction.
    ranges: Arc<BTreeMap<String, StateRange>>,
    constants: Arc<BTreeMap<String, f64>>,
    events: Arc<BTreeMap<String, Vec<Parameter>>>,
    rules: Arc<Vec<Rule>>,
    /// Each event's rules, as indexes into `rules` in source order.
    rules_by_event: Arc<HashMap<String, Vec<usize>>>,
    /// For each of `rules`, its route (spec/caveat-routed-work-0.1.md):
    /// the terms of its guard's route (`Expr::compile_route_expr`) that
    /// compare one of its event's parameters with a value fixed at load,
    /// compiled so that an event skips the rules its payload routes elsewhere
    /// without evaluating their guards. Read as 1.5.0 read them, past a
    /// `true`, unless `routes` says otherwise: the reading changes a count
    /// only under `work skips other routes;` (finding D116).
    rule_routes: Arc<Vec<Route>>,
    /// `rule_routes` as 1.5.0 read them, where they differ: every session of
    /// such a program holds them, shared with the program cache, and
    /// `continue_route_reading` takes them when the session is a restore. A
    /// session opened fresh never reads them.
    rule_routes_1_5_0: Option<Arc<Vec<Route>>>,
    /// `work skips other routes;`: a rule the payload routes elsewhere counts
    /// no work. See spec/caveat-routed-work-0.1.md. It stays what the source
    /// declares, which is what says which releases could load the program
    /// (`release_bounds`); `skips_other_routes` is what dispatch counts by.
    routed_work: bool,
    /// Whether a rule the payload routes elsewhere counts no work: the
    /// program declares it (`routed_work`), or the session reads the program
    /// under Caveat 2's defaults, where every program counts so.
    skips_other_routes: bool,
    /// The defaults the session reads its program under (`Defaults`): those
    /// it was opened under, or those its save names. Nothing a session shows
    /// names them; they decide only what the program does not say.
    defaults: Defaults,
    /// Why the session's saves name its defaults: they are Caveat 2's, and
    /// the program can read differently under Caveat 1's (`Affected`). The
    /// saves of every other session keep their bytes.
    affected: Affected,
    procedures: Arc<BTreeMap<String, Procedure>>,
    binding_rules: Arc<Vec<Binding>>,
    binding_groups: Arc<Vec<BindingGroup>>,
    /// Load-time numeric id for each declared reading stream and decision
    /// series, used by `Changes` to track history changes by number instead of
    /// allocating history name sets.
    history_slots: Arc<HashMap<String, usize>>,
    /// Whether any binding group reads the graph or a history.
    bindings_read_graph: bool,
    /// Whether any binding group is scoped to specific histories.
    bindings_scoped_to_histories: bool,
    /// For each of `binding_rules`, its index in `binding_groups`.
    binding_group_of: Arc<Vec<usize>>,
    /// Every index of `binding_groups`, in the order of their targets and
    /// properties: the order an evaluation shows them in.
    binding_order: Arc<Vec<usize>>,
    binding_index: Arc<BindingIndex>,
    /// For each of `binding_groups` scoped to histories, what its last
    /// evaluation consulted of the qualification state. Derived: every
    /// evaluation writes it, nothing saves or shows it, and only the debug
    /// check compares it. Like the shown bindings, it moves into a
    /// transaction rather than being copied.
    binding_consults: Vec<Option<Arc<Consulted>>>,
    define_rules: Arc<Vec<(String, Expr)>>,
    bindings: BTreeMap<String, BTreeMap<String, BindingValue>>,
    binding_qualifications: BTreeMap<String, BTreeMap<String, Provenance>>,
    binding_explanations: BTreeMap<String, BTreeMap<String, Provenance>>,
    /// The binding groups re-evaluated by the last accepted event, so the
    /// View 0.1 patch inspects only what could have changed.
    last_binding_groups: Vec<usize>,
    /// Single key touched in `commitment_grounds` or `decision_series` by the
    /// last accepted event, so the View 0.1 patch can check only that key.
    last_grounds_written: Option<String>,
    last_series_written: Option<String>,
    commitment_grounds: Records<Provenance>,
    /// Each commitment's grounds evidence in first-observed order, frozen when
    /// it was made; only where that differs from name order. View 0.2 shows
    /// grounds in this order. See spec/caveat-view-0.2.md.
    evidence_order: Arc<BTreeMap<String, Vec<String>>>,
    journal: Chunked<JournalEntry>,
    /// The histories declared with `window N` instead of `limit N`, and the
    /// journal's window. Fixed at load. See spec/caveat-windows-0.1.md.
    windows: Arc<BTreeSet<String>>,
    journal_window: Option<usize>,
    /// Each retired record, with the sequence of the event that retired it.
    /// A journal entry is named `journal@K`, K counting from 1.
    retired: Arc<BTreeMap<String, u64>>,
    /// Unobserved declared evidence spelled like a journal entry, which a
    /// declaration's `reopen` names and a save lists as retired, with the
    /// sequence the save gives (D105). An older release took the entry's
    /// retirement for the evidence's, so its sessions could cite the
    /// evidence as retired. A session restored from such a save keeps the
    /// evidence retired where a value may cite it, and lists it in `retired`
    /// once the entry has departed too. Only restore fills it.
    retired_causes: Arc<BTreeMap<String, u64>>,
    /// How many of the oldest journal entries have departed: entry `i` held
    /// is `journal@(journal_departed + i + 1)`. See spec/caveat-departure-0.1.md.
    journal_departed: usize,
    /// Departed records the host has not drained, in the order they left. A
    /// handover buffer, not session state: nothing reads it, and a save does
    /// not hold it.
    archive: Vec<ArchiveItem>,
    /// Source-specific reference counts and withdrawal edges, derived from
    /// session state. Shared by transaction clones; never serialized.
    pin_counts: Arc<BTreeMap<String, usize>>,
    withdrawal_reasons: Arc<BTreeMap<String, String>>,
    reinstatement_reasons: Arc<BTreeMap<String, String>>,
    /// New retirements and retired records whose final pin was released.
    departure_candidates: Arc<BTreeSet<String>>,
    /// Decision series a rule or binding reads through
    /// `rests_on_withdrawn(revision(SERIES, INDEX))`. Every revision of these
    /// keeps its grounds pinned, not only the current one. Fixed at load. See
    /// spec/caveat-past-revisions-0.1.md.
    revision_series: Arc<BTreeSet<String>>,
    /// Declared evidence names used in `retaining ... because once E`. A
    /// retired revision holding the current occurrence of such evidence stays
    /// pinned until that evidence renews (spec/caveat-decision-windows-0.1.md).
    once_evidence: Arc<BTreeSet<String>>,
    collector: WithdrawalCollector,
    cue_definitions: Arc<BTreeMap<String, Cue>>,
    cues: Vec<Cue>,
    cue_qualifications: Vec<Provenance>,
    controls: Arc<BTreeMap<String, Control>>,
    clock: Option<Clock>,
    graph: SealedGraph,
    /// The names map, with each named record's name by node.
    symbols: NameTable,
    resources: Option<ResourceLedger>,
    world: Arc<MapWorld>,
    labels: Arc<BTreeMap<String, String>>,
    scenes: Arc<Vec<String>>,
    effects: Vec<EffectReport>,
    /// The events accepted since the program loaded, for a replay save: none
    /// once they outgrow one, or in a session restored from a state save.
    replay: Option<Arc<replay_save::ReplayLog>>,
    /// Each declared agent and the events it `sends`, in source order. Empty
    /// in a program that declares none. See spec/caveat-agents-0.1.md.
    agents: Arc<BTreeMap<String, Vec<String>>>,
    /// Each event some agent `sends`, and every agent that sends it. An event
    /// not listed here may be sent by any agent, or by none.
    senders: Arc<BTreeMap<String, BTreeSet<String>>>,
    /// The agent the host said sent the last accepted event, if it named one.
    last_agent: Option<String>,
    /// Which histories each part of what the session holds can carry
    /// records of, from the program as it loaded: what restore bounds a
    /// saved marker, name or cause by (findings D054 and D061). Computed
    /// once per loaded program, the first time restore needs it, and shared
    /// by every clone (`history_reach_bound`). Debug builds compute it as
    /// the program loads, to check it after every event.
    reach: Arc<OnceLock<reach::HistoryReach>>,
    /// Whether the program of a bundle declares a function `MODULE__only_if`
    /// for one of its modules: a release before rc.12 read that module's
    /// `only_if(…)` as a call of it where the module declares `only_if` as
    /// something other than a function, and this runtime reads the form
    /// there. So `only_if` in such a program does not show that no release
    /// before rc.12 loaded it (`may_load_before_rc12`, finding D083).
    flat_only_if: bool,
    /// The releases that could have loaded this program as it loaded here,
    /// as far as what the session does not keep shows it: the first release
    /// that reads every form its function bodies and state initial values
    /// use, and the last before one that refused a function body this
    /// runtime reads again (`reactive_expr::validate_functions_reading`).
    /// `release_bounds` adds what the session keeps (finding D088).
    loaded_releases: (Release, Release),
    /// Whether anything the session does not keep (state initial values,
    /// uncalled functions, unspecialized procedure templates, nested `for`
    /// blocks, across-members forms or an expansion past the pre-D034 limit)
    /// holds a construct no release before rc.12 loads (finding D089). It
    /// only takes away rc.11's parameter-grounds allowance
    /// (`may_load_before_rc12`); it does not narrow `loaded_releases`, so
    /// every bundle 1.5.0 to 1.7.0 loads still loads, read as they read it.
    loaded_after_rc11: bool,
}

/// How many loaded programs `from_source_cached` keeps.
const LOADED_PROGRAMS: usize = 4;

/// What refuses a save that names defaults this release does not continue
/// (`Defaults::FRESH`). Every 1.x release before the marker was read refuses
/// such a save as one with a field its schema lacks.
const LATER_DEFAULTS: &str = "cannot restore save: its session reads the program under Caveat 2's defaults, which this release does not read; restore it with Caveat 2";

/// What refuses a host that asks to open a session under defaults this
/// release does not open one under (`Defaults::FRESH`), as `LATER_DEFAULTS`
/// refuses a save that names them.
const LATER_DEFAULTS_ASKED: &str = "cannot open a session under Caveat 2's defaults, which this release does not read a program under; open it with Caveat 2";

thread_local! {
    /// Programs this thread loaded recently, by source and interpretation,
    /// least recent first. Historical restoration must not contaminate a
    /// subsequent fresh load of the same source, or its restore bounds.
    static LOADED: std::cell::RefCell<Vec<(String, ModuleBindings, Defaults, ReactiveSession)>> =
        const { std::cell::RefCell::new(Vec::new()) };
}

impl ReactiveSession {
    /// `from_source`, reusing a program this thread loaded recently. Loading
    /// depends only on the source text, and a clone of a freshly loaded
    /// session is that session (its shared parts are copied on write), so a
    /// host that opens or restores one program again pays its load once. The
    /// last few programs that loaded are kept; a source that does not load is
    /// not, and fails the same way each time.
    pub fn from_source_cached(source: &str) -> Result<Self, String> {
        Self::from_source_cached_under(source, Defaults::FRESH)
    }

    /// `from_source_cached`, reading the program under `defaults` rather
    /// than under those of this release (`Defaults::FRESH`). Not a host
    /// interface: it is how the tests and the sweep of both readings open a
    /// session under the defaults this release does not open one under.
    #[doc(hidden)]
    pub fn from_source_cached_under(source: &str, defaults: Defaults) -> Result<Self, String> {
        Self::from_source_cached_reading(source, ModuleBindings::Scoped, defaults)
    }

    /// `from_source_cached`, as a host asks (`OpenOptions`): under the
    /// defaults it names, or under this release's where it names none. A
    /// request for defaults later than this release's is refused before the
    /// source is read, since no program is read under them here.
    pub fn from_source_cached_with_options(
        source: &str,
        options: &OpenOptions,
    ) -> Result<Self, String> {
        Self::from_source_cached_asked(source, options, Defaults::FRESH)
    }

    /// `from_source_cached_with_options` in a release whose fresh sessions
    /// have `fresh` for defaults rather than `Defaults::FRESH`. Not a host
    /// interface (`from_source_cached_under`): it is how the tests open a
    /// session as a later release will.
    #[doc(hidden)]
    pub fn from_source_cached_asked(
        source: &str,
        options: &OpenOptions,
        fresh: Defaults,
    ) -> Result<Self, String> {
        let defaults = options.defaults.unwrap_or(fresh);
        if defaults > fresh {
            return Err(LATER_DEFAULTS_ASKED.into());
        }
        Self::from_source_cached_under(source, defaults)
    }

    fn from_source_cached_reading(
        source: &str,
        module_bindings: ModuleBindings,
        defaults: Defaults,
    ) -> Result<Self, String> {
        let kept = LOADED.with_borrow_mut(|loaded| {
            let index = loaded.iter().position(|(text, bindings, under, _)| {
                text == source && *bindings == module_bindings && *under == defaults
            })?;
            let entry = loaded.remove(index);
            let session = entry.3.clone();
            loaded.push(entry);
            Some(session)
        });
        if let Some(session) = kept {
            return Ok(session);
        }
        let session = Self::from_source_reading(source, module_bindings, defaults)?;
        LOADED.with_borrow_mut(|loaded| {
            if loaded.len() == LOADED_PROGRAMS {
                loaded.remove(0);
            }
            loaded.push((
                source.to_string(),
                module_bindings,
                defaults,
                session.clone(),
            ));
        });
        Ok(session)
    }

    /// Whether the program declares an integer clock.
    pub(crate) fn integer_clock(&self) -> bool {
        self.clock.as_ref().is_some_and(|clock| clock.integer)
    }

    pub fn from_source(source: &str) -> Result<Self, String> {
        Self::from_source_under(source, Defaults::FRESH)
    }

    /// `from_source`, reading the program under `defaults`
    /// (`from_source_cached_under`).
    #[doc(hidden)]
    pub fn from_source_under(source: &str, defaults: Defaults) -> Result<Self, String> {
        Self::from_source_reading(source, ModuleBindings::Scoped, defaults)
    }

    fn from_source_reading(
        source: &str,
        bindings: ModuleBindings,
        defaults: Defaults,
    ) -> Result<Self, String> {
        Self::load_source(source, bindings, defaults)
            .map_err(|error| crate::load_diagnostics::locate(source, error))
    }

    fn load_source(
        source: &str,
        bindings: ModuleBindings,
        defaults: Defaults,
    ) -> Result<Self, String> {
        if source.starts_with(crate::link::BUNDLE_MARKER) {
            return Readings::new(source, defaults).load(bindings);
        }
        let linked = crate::link::link_reading(source, crate::link::Reading::NOW)?;
        Self::load_program(
            source,
            crate::parser::parse(&linked.source)?,
            None,
            linked.first_release,
            defaults,
        )
    }

    /// Choose a program before applying state or replaying events. A save
    /// cannot reveal which of two valid historical programs produced it.
    /// `identity` checks what does not depend on the program, that this is a
    /// save of `source`: a save of another program, or of an edited source,
    /// is refused as such before a saved or requested choice is used, and
    /// before the choice is asked for, since no choice could restore it.
    /// `format` is the releases that wrote the save's format: no other
    /// release can have written the save (finding D095). `saved` holds the
    /// save's markers: its module bindings, its route marker
    /// (`continue_route_reading`) and its defaults, which the session reads
    /// the program under from here on. A save that names none reads it under
    /// Caveat 1's (`Defaults`), and one that names defaults later than
    /// `newest` is refused, once it is known to be a save of this source.
    fn load_for_restore(
        source: &str,
        saved: SavedReading,
        newest: Defaults,
        options: &RestoreOptions,
        format: RangeInclusive<Release>,
        identity: impl FnOnce() -> Result<(), String>,
    ) -> Result<Self, String> {
        let defaults = saved.defaults.unwrap_or(Defaults::Caveat1);
        if defaults > newest {
            identity()?;
            return Err(LATER_DEFAULTS.into());
        }
        let mut session = Self::load_bindings_for_restore(
            source,
            saved.bindings,
            defaults,
            options,
            format,
            identity,
        )?;
        session.continue_route_reading(saved.routes);
        Ok(session)
    }

    /// A save of a program whose routes 1.5.0 read otherwise
    /// (spec/caveat-save-0.1.md "Route reading", finding D116). Every fresh
    /// session of it marks its saves, and no release before 1.5.0 loads
    /// `work skips other routes;`, so an unmarked one was written by 1.5.0,
    /// or by a session that continued one: it goes on with 1.5.0's routes,
    /// counting its events as 1.5.0 counted them, and writes no marker, so
    /// its saves are those 1.5.0 would write. A marked one goes on as a fresh
    /// session reads the program, and keeps the marker only where the
    /// readings differ. The loaded program is a copy, so a restore leaves the
    /// program cache to fresh loads.
    fn continue_route_reading(&mut self, saved: Option<RouteReading>) {
        let routes_1_5_0 = self.rule_routes_1_5_0.take();
        if saved.is_none() {
            if let Some(routes) = routes_1_5_0 {
                self.rule_routes = routes;
                self.routes = None;
            }
        }
    }

    /// The program `load_for_restore` continues, by its module bindings,
    /// read under `defaults`.
    fn load_bindings_for_restore(
        source: &str,
        saved_bindings: Option<ModuleBindings>,
        defaults: Defaults,
        options: &RestoreOptions,
        format: RangeInclusive<Release>,
        identity: impl FnOnce() -> Result<(), String>,
    ) -> Result<Self, String> {
        if let Some(bindings) = saved_bindings.or(options.module_bindings) {
            identity()?;
            if let (Some(saved), Some(requested)) = (saved_bindings, options.module_bindings) {
                if saved != requested {
                    return Err(
                        "cannot restore save: moduleBindings conflicts with saved module_bindings"
                            .into(),
                    );
                }
            }
            return Self::from_source_cached_reading(source, bindings, defaults);
        }
        let scoped = Self::from_source_cached_under(source, defaults);
        if scoped
            .as_ref()
            .is_ok_and(|session| session.module_bindings.is_none())
            || !source.starts_with(crate::link::BUNDLE_MARKER)
        {
            return scoped;
        }
        let readings = Readings::new(source, defaults);
        if !readings.affected {
            return scoped;
        }
        // This runtime marks every save of such a bundle, so an unmarked one
        // was written by a release that loaded it and wrote its format:
        // before 1.2.0 with the module's own `hold`, or from 1.2.0 to 1.4.1
        // with the program's (finding D091). Where releases of both kinds
        // could have written it, and read it differently, the save cannot
        // say which wrote it.
        let legacy = || {
            Self::from_source_cached_reading(source, ModuleBindings::LegacyHoldCapture, defaults)
        };
        let (scoped_writer, legacy_writer) = readings.writers(&format);
        let ambiguous = match (scoped_writer, legacy_writer) {
            (true, false) => return scoped,
            (false, true) => return legacy(),
            (true, true) => Some(readings.scoped_reading()) != readings.legacy_reading(),
            // No release that wrote the save's format loaded it, so no
            // release wrote the save.
            (false, false) => match (scoped, legacy()) {
                (Ok(_), Ok(_)) => Some(readings.scoped_reading()) != readings.legacy_reading(),
                (Ok(session), Err(_)) | (Err(_), Ok(session)) => return Ok(session),
                (Err(error), Err(_)) => return Err(error),
            },
        };
        if !ambiguous {
            return Self::from_source_cached_under(source, defaults);
        }
        identity()?;
        Err(
            "cannot restore save: this source has ambiguous historical module bindings; supply moduleBindings as scoped or legacy-hold-capture"
                .into(),
        )
    }

    fn load_program(
        source: &str,
        program: Program,
        module_bindings: Option<ModuleBindings>,
        expanded_first: Release,
        defaults: Defaults,
    ) -> Result<Self, String> {
        // Draft 0.5: a bundle links to one program, but its identity stays the
        // bundle bytes the author shipped, so saves and byte-pinned receipts
        // keep referring to that. A source without the bundle marker links to
        // itself, so single-file programs are unaffected.
        let mut declarations = Vec::new();
        let mut directives = Vec::new();
        for statement in &program.statements {
            match statement {
                Statement::Reactive(directive) => directives.push(directive.clone()),
                Statement::Origin { .. }
                | Statement::Scene { .. }
                | Statement::Display { .. }
                | Statement::Budget { .. }
                | Statement::Claim { .. }
                | Statement::Evidence { .. }
                | Statement::Caveat { .. }
                | Statement::Relate { .. }
                | Statement::Attention { .. }
                | Statement::Examine { .. }
                | Statement::Commit { .. }
                | Statement::Reopen { .. }
                | Statement::Place { .. }
                | Statement::Entity { .. }
                | Statement::Connect { .. }
                | Statement::StartAt { .. }
                | Statement::Presentation(_) => declarations.push(statement.clone()),
                _ => {
                    return Err(
                        "reactive programs cannot contain sequential choice/action statements"
                            .into(),
                    )
                }
            }
        }
        let mut functions = prelude_functions()?;
        let mut declared = 0;
        for directive in &directives {
            if let Directive::Function(function) = directive {
                declared += 1;
                if declared > reactive_expr::MAX_FUNCTIONS {
                    return Err(format!(
                        "source exceeds function limit {}",
                        reactive_expr::MAX_FUNCTIONS
                    ));
                }
                if functions
                    .insert(function.name.clone(), function.clone())
                    .is_some()
                {
                    return Err(format!(
                        "duplicate reactive function {} (standard library names are reserved)",
                        function.name
                    ));
                }
            }
        }
        let functions_reading = reactive_expr::validate_functions_reading(&functions)?;
        // Under Caveat 2's defaults a call of the standard `min` or `max`
        // that the program writes outside a function body rests on the
        // argument it returns, as `lowest` and `highest` do
        // (spec/caveat-defaults-0.1.md). The registry is marked once it is
        // validated, and a marked call expands as the call does, so the
        // function bodies, what the program says of the releases that read
        // it and every load error stay as under Caveat 1's defaults.
        if defaults >= Defaults::Caveat2 {
            reactive_expr::read_min_and_max_as_choices(&mut functions);
        }
        // A bundle module that declares `only_if` as something other than a
        // function reads `only_if(…)` as the form, where releases before
        // rc.12 flattened the name, calling `MODULE__only_if` (link.rs). Only
        // the bundle's program can declare that function: a module's own
        // names have no `__`, and a module's own `fn only_if` links as its
        // `MODULE__only_if`, under the module's `origin` line. See
        // `flat_only_if`.
        let flat_only_if = {
            let mut parts = BTreeSet::new();
            let mut part = None;
            let mut flattened = Vec::new();
            for statement in &program.statements {
                match statement {
                    Statement::Origin { part: name } => {
                        parts.insert(name.as_str());
                        part = Some(name.as_str());
                    }
                    Statement::Reactive(Directive::Function(function)) => {
                        if let Some(module) = function.name.strip_suffix("__only_if") {
                            flattened.push((module, part));
                        }
                    }
                    _ => {}
                }
            }
            flattened
                .into_iter()
                .any(|(module, part)| parts.contains(module) && part != Some(module))
        };
        let mut defines = BTreeMap::new();
        for directive in &directives {
            let (word, name, expression) = match directive {
                Directive::Define { name, expression } => ("define", name, expression.clone()),
                Directive::Threshold { name, value } => {
                    ("threshold", name, Expr::threshold(name, *value)?)
                }
                _ => continue,
            };
            if functions.contains_key(name) {
                return Err(format!("{word} {name} collides with a function"));
            }
            if defines.insert(name.clone(), expression).is_some() {
                return Err(format!("duplicate {word} {name}"));
            }
        }
        // Every expression of the program is expanded here, and nowhere
        // later, so what the expansion read as a choice is known after it.
        reactive_expr::take_choice_read();
        for directive in &mut directives {
            expand_directive(directive, &functions, &defines)?;
        }
        // Whether some call of `min` or `max` was read as a choice: only
        // under Caveat 2's defaults, and only where the program writes one
        // outside a function body.
        let reads_choices = reactive_expr::take_choice_read();
        let declarations = Program::new(declarations);
        let map = CaveatMap::build(&declarations)?;
        let evaluation = crate::eval::evaluate(&declarations)?;
        let mut constants = BTreeMap::new();
        for position in &map.world.presentation.positions {
            for (axis, coordinate) in ["x", "y", "z"].into_iter().zip(&position.position) {
                constants.insert(format!("{}.{axis}", position.target), coordinate.value());
            }
        }
        let write::Declared {
            graph,
            symbols,
            observations,
            withdrawals,
            taken_back,
            reinstatements,
        } = write::seal_declared(evaluation.graph, evaluation.symbols);
        let mut session = Self {
            source_id: Arc::from(source_identity(source)),
            source_sha256: Arc::from(source_digest(source)),
            source_unrecorded_through: 0,
            module_bindings,
            routes: None,
            sequence: 0,
            last_event: None,
            states: States::default(),
            commitment_bases: NamedRecords::default(),
            has_thresholds: false,
            guard_thresholds: Vec::new(),
            reading_streams: NamedRecords::default(),
            decision_series: Records::default(),
            irreversible: Arc::default(),
            foreclosures: Arc::default(),
            strict_irreversible: Arc::default(),
            renewals: Arc::default(),
            observations,
            identifiers: Arc::default(),
            withdrawals,
            taken_back,
            reinstatements,
            has_reinstate: false,
            reinstatable_evidence: Arc::default(),
            take_back_caveats: Arc::default(),
            late_caveats: Arc::default(),
            late_caveat_nodes: Arc::default(),
            commitment_permissions: Arc::default(),
            retention_reasons: Arc::default(),
            reopening_triggers: Arc::default(),
            reopening_triggers_by_stream: Arc::default(),
            reopening_triggers_by_claim: Arc::default(),
            scheduled: Arc::default(),
            elapsed: 0.0,
            time_event: None,
            loaded: LoadedGraph::default(),
            observation_qualifications: NamedRecords::default(),
            examination_qualifications: NamedRecords::default(),
            reopening_qualifications: NamedRecords::default(),
            predicate_qualifications: Arc::default(),
            ranges: Arc::new(BTreeMap::new()),
            constants: Arc::new(constants),
            events: Arc::new(BTreeMap::new()),
            rules: Arc::new(Vec::new()),
            rules_by_event: Arc::default(),
            rule_routes: Arc::default(),
            rule_routes_1_5_0: None,
            routed_work: false,
            skips_other_routes: false,
            defaults,
            affected: Affected::default(),
            procedures: Arc::new(BTreeMap::new()),
            binding_rules: Arc::new(Vec::new()),
            binding_groups: Arc::new(Vec::new()),
            history_slots: Arc::default(),
            bindings_read_graph: false,
            bindings_scoped_to_histories: false,
            binding_group_of: Arc::new(Vec::new()),
            binding_order: Arc::new(Vec::new()),
            binding_index: Arc::default(),
            binding_consults: Vec::new(),
            define_rules: Arc::new(Vec::new()),
            bindings: BTreeMap::new(),
            binding_qualifications: BTreeMap::new(),
            binding_explanations: BTreeMap::new(),
            last_binding_groups: Vec::new(),
            last_grounds_written: None,
            last_series_written: None,
            commitment_grounds: Records::default(),
            evidence_order: Arc::default(),
            journal: Chunked::default(),
            windows: Arc::default(),
            journal_window: None,
            retired: Arc::default(),
            retired_causes: Arc::default(),
            journal_departed: 0,
            archive: Vec::new(),
            pin_counts: Arc::default(),
            withdrawal_reasons: Arc::default(),
            reinstatement_reasons: Arc::default(),
            departure_candidates: Arc::default(),
            revision_series: Arc::default(),
            once_evidence: Arc::default(),
            collector: WithdrawalCollector::default(),
            cue_definitions: Arc::new(BTreeMap::new()),
            cues: Vec::new(),
            cue_qualifications: Vec::new(),
            controls: Arc::default(),
            clock: None,
            graph,
            symbols,
            resources: evaluation.resources,
            world: Arc::new(map.world),
            labels: Arc::new(evaluation.display.into_iter().collect()),
            scenes: Arc::new(map.scenes),
            effects: Vec::new(),
            replay: Some(Arc::default()),
            agents: Arc::default(),
            senders: Arc::default(),
            last_agent: None,
            reach: Arc::default(),
            flat_only_if,
            loaded_releases: (functions_reading.first, functions_reading.last),
            loaded_after_rc11: functions_reading.first.max(expanded_first) > Release::Before1_1
                || functions_reading.exceeds_pre_d034,
        };
        // Reopening triggers: declared streams and claims, by series in name
        // order, each with its reopening condition.
        let mut reopening_triggers = directives
            .iter()
            .filter_map(|directive| match directive {
                Directive::Decisions { name, triggers, .. } if !triggers.is_empty() => {
                    Some((name.clone(), triggers.clone()))
                }
                _ => None,
            })
            .collect::<Vec<_>>();
        reopening_triggers.sort_by(|left, right| left.0.cmp(&right.0));
        let mut declared_triggers = Vec::new();
        // Caveats state initializers name in `qualified(…, CAVEAT)`, checked
        // against the take-back caveats once procedures are specialized.
        let initializer_extras = std::cell::RefCell::new(BTreeSet::<String>::new());
        for (series, triggers) in reopening_triggers {
            let condition = reactive_expr::parse_unresolved(&format!(
                "committed({series}) and not reopened({series})"
            ))?;
            declared_triggers.push((series, triggers, condition));
        }
        let mut declared_identifiers = false;
        for directive in &directives {
            if let Directive::Identifiers { limit } = directive {
                if declared_identifiers {
                    return Err("identifiers is declared more than once".into());
                }
                if *limit == 0 || *limit > MAX_IDENTIFIER_LIMIT {
                    return Err(format!(
                        "identifiers limit must be in 1..{MAX_IDENTIFIER_LIMIT}"
                    ));
                }
                declared_identifiers = true;
                session.identifiers = Arc::new(Identifiers::declared(*limit));
            }
        }
        let mut history_capacity = 0_usize;
        for directive in &directives {
            let (name, limit, window) = match directive {
                Directive::Readings {
                    name,
                    limit,
                    window,
                    ..
                } => (name, *limit, *window),
                Directive::Decisions {
                    name,
                    limit,
                    window,
                    ..
                } => (name, *limit, *window),
                _ => continue,
            };
            if limit == 0 || limit > MAX_HISTORY_LIMIT {
                let clause = if window { "window" } else { "limit" };
                return Err(format!(
                    "history {name} {clause} must be in 1..{MAX_HISTORY_LIMIT}"
                ));
            }
            if window {
                Arc::make_mut(&mut session.windows).insert(name.clone());
            }
            history_capacity += limit;
            if history_capacity > MAX_DECLARED_HISTORY_CAPACITY {
                return Err(format!(
                    "declared history capacity exceeds {MAX_DECLARED_HISTORY_CAPACITY}"
                ));
            }
            if session.symbols.contains_key(name)
                || session.symbols.keys().any(|symbol| symbol.starts_with(&format!("{name}@")))
                || session.reading_streams.contains_key(name)
                || session.decision_series.contains_key(name)
                || directives.iter().any(|directive| matches!(directive, Directive::State { name: state, .. } if state == name))
            {
                return Err(format!("history {name} conflicts with another declared symbol"));
            }
            match directive {
                Directive::Readings { template, .. } => {
                    session.require_kind(template, "evidence")?;
                    session.reading_streams.insert(
                        name.clone(),
                        ReadingStream {
                            template: template.clone(),
                            limit,
                            current: None,
                            occurrences: Vec::new(),
                            selection_qualifications: Provenance::default(),
                        },
                    );
                }
                Directive::Decisions {
                    irreversible,
                    forecloses,
                    strict,
                    ..
                } => {
                    if *irreversible {
                        Arc::make_mut(&mut session.irreversible)
                            .insert(name.clone(), forecloses.clone());
                    } else if !forecloses.is_empty() {
                        Arc::make_mut(&mut session.foreclosures)
                            .insert(name.clone(), forecloses.clone());
                    }
                    if *strict {
                        Arc::make_mut(&mut session.strict_irreversible).insert(name.clone());
                    }
                    session.decision_series.insert(
                        name.clone(),
                        DecisionSeries {
                            limit,
                            current: None,
                            revisions: Vec::new(),
                            selection_qualifications: Provenance::default(),
                            on_hold: Vec::new(),
                            deferred: Vec::new(),
                        },
                    );
                }
                _ => unreachable!(),
            }
        }
        for directive in &directives {
            match directive {
                Directive::Define { name, expression } => Arc::make_mut(&mut session.define_rules)
                    .push((name.clone(), expression.clone())),
                Directive::Threshold { name, value } => {
                    session.has_thresholds = true;
                    Arc::make_mut(&mut session.define_rules)
                        .push((name.clone(), Expr::threshold(name, *value)?))
                }
                Directive::Procedure(procedure) => {
                    if functions.contains_key(&procedure.name) {
                        return Err(format!(
                            "procedure {} shadows a source function",
                            procedure.name
                        ));
                    }
                    if Arc::make_mut(&mut session.procedures)
                        .insert(procedure.name.clone(), procedure.clone())
                        .is_some()
                    {
                        return Err(format!("duplicate procedure {}", procedure.name));
                    }
                }
                Directive::Function(_)
                | Directive::Readings { .. }
                | Directive::Decisions { .. }
                | Directive::Identifiers { .. } => {}
                Directive::Agent { name, sends } => {
                    if Arc::make_mut(&mut session.agents)
                        .insert(name.clone(), sends.clone())
                        .is_some()
                    {
                        return Err(format!("duplicate agent {name}"));
                    }
                    for event in sends {
                        Arc::make_mut(&mut session.senders)
                            .entry(event.clone())
                            .or_default()
                            .insert(name.clone());
                    }
                }
                Directive::RoutedWork => {
                    if session.routed_work {
                        return Err("work skips other routes is declared more than once".into());
                    }
                    session.routed_work = true;
                }
                Directive::JournalWindow { limit } => {
                    if session.journal_window.is_some() {
                        return Err("duplicate journal window".into());
                    }
                    if *limit == 0 || *limit > MAX_HISTORY_LIMIT {
                        return Err(format!("journal window must be in 1..{MAX_HISTORY_LIMIT}"));
                    }
                    session.journal_window = Some(*limit);
                }
                Directive::Renewable {
                    evidence,
                    limit,
                    window,
                } => {
                    session.require_kind(evidence, "evidence")?;
                    if *window {
                        if *limit == 0 || *limit > MAX_HISTORY_LIMIT {
                            return Err(format!(
                                "renewable {evidence} window must be in 1..{MAX_HISTORY_LIMIT}"
                            ));
                        }
                        Arc::make_mut(&mut session.windows).insert(evidence.clone());
                    } else if *limit == 0 || *limit > MAX_RENEWAL_LIMIT {
                        return Err(format!(
                            "renewable {evidence} limit must be in 1..{MAX_RENEWAL_LIMIT}"
                        ));
                    }
                    let id = session.symbols[evidence];
                    let template_caveats = session
                        .graph
                        .edges
                        .iter()
                        .filter(|edge| edge.to == id && edge.relation == Relation::Qualifies)
                        .filter(|edge| {
                            matches!(
                                session.graph.nodes.get(&edge.from),
                                Some(NodeKind::Caveat { .. })
                            )
                        })
                        .map(|edge| edge.from)
                        .collect();
                    let renewal = Renewal {
                        limit: *limit,
                        occurrences: vec![Name::from(evidence)],
                        template_caveats,
                    };
                    if Arc::make_mut(&mut session.renewals)
                        .insert(evidence.clone(), renewal)
                        .is_some()
                    {
                        return Err(format!("duplicate renewable {evidence}"));
                    }
                }
                Directive::Binding(binding) => {
                    Arc::make_mut(&mut session.binding_rules).push(binding.clone())
                }
                Directive::Cue(cue) => {
                    if Arc::make_mut(&mut session.cue_definitions)
                        .insert(cue.id().into(), cue.clone())
                        .is_some()
                    {
                        return Err(format!("duplicate cue {}", cue.id()));
                    }
                    if let Cue::Ring { target, .. } = cue {
                        if !session
                            .world
                            .entities
                            .iter()
                            .any(|entity| entity.id == *target)
                        {
                            return Err(format!(
                                "ring cue {} references unknown entity {target}",
                                cue.id()
                            ));
                        }
                    }
                }
                Directive::Control { name, control } => {
                    if Arc::make_mut(&mut session.controls)
                        .insert(name.clone(), control.clone())
                        .is_some()
                    {
                        return Err(format!("duplicate control {name}"));
                    }
                }
                Directive::Clock(clock) => {
                    if session.clock.replace(clock.clone()).is_some() {
                        return Err("reactive program can declare only one clock".into());
                    }
                }
                Directive::State {
                    name,
                    initial,
                    min,
                    max,
                    unset,
                } => {
                    if session.states.contains_key(name) {
                        return Err(format!("duplicate reactive state {name}"));
                    }
                    if *unset {
                        session.states.declare(name.clone(), StateCell::unset());
                        Arc::make_mut(&mut session.ranges).insert(
                            name.clone(),
                            StateRange {
                                min: min.value(),
                                max: max.value(),
                                unset: true,
                            },
                        );
                        continue;
                    }
                    let numeric = session
                        .states
                        .names()
                        .chain(session.constants.keys())
                        .cloned()
                        .collect();
                    if initial.validate(&numeric, &|kind, name| match kind {
                        "runtime_clock" => Ok(()),
                        "qualification_evidence" => session.require_kind(name, "evidence"),
                        "qualification_caveat" => {
                            initializer_extras.borrow_mut().insert(name.to_string());
                            session.require_kind(name, "caveat")
                        }
                        "numeric_history" => session.require_history(name),
                        "has_sample" => session.require_readings(name),
                        _ if kind.starts_with(HAS_CAVEAT) => session
                            .state_with_caveat(name, &kind[HAS_CAVEAT.len()..])
                            .map(|_| ()),
                        _ => Err("state initializers cannot query live graph predicates".into()),
                    })? != ValueType::Number
                    {
                        return Err(format!(
                            "state {name} initializer must be numeric; state holds numbers only (use `bind` for text, or `id` parameters with `noting` for identifiers)"
                        ));
                    }
                    let value = initial.evaluate_tracked_with_histories(
                        &|name| {
                            if name == reactive_expr::ELAPSED_READ {
                                return Ok(Some(Tracked::plain(session.elapsed)));
                            }
                            if session.states.get(name).is_some_and(|cell| cell.unset) {
                                return Err(format!(
                                    "state {name} is declared unset, and an initializer runs before any rule sets it"
                                )
                                .into());
                            }
                            Ok(session.states.value(name).cloned().or_else(|| {
                                session.constants.get(name).copied().map(Tracked::plain)
                            }))
                        },
                        &|kind, name| session.predicate_tracked(kind, name),
                        &|evidence, caveats| session.qualify(evidence, caveats),
                        &|name, query| session.history_read(name, query),
                    )?;
                    let Value::Number(number) = value.value else {
                        unreachable!("validated number initializer")
                    };
                    check_range(name, number, min.value(), max.value())?;
                    session.loaded_releases.0 =
                        session.loaded_releases.0.max(initial.first_release());
                    if initial.has_form_after_rc11(!session.flat_only_if) {
                        session.loaded_after_rc11 = true;
                    }
                    let grounds = session
                        .evaluate_grounds(initial, &Parameters::default())?
                        .provenance;
                    session.states.declare(
                        name.clone(),
                        StateCell {
                            value: Tracked::new(number, value.provenance)?,
                            grounds,
                            unset: false,
                        },
                    );
                    Arc::make_mut(&mut session.ranges).insert(
                        name.clone(),
                        StateRange {
                            min: min.value(),
                            max: max.value(),
                            unset: false,
                        },
                    );
                }
                Directive::Event { name, parameters } => {
                    let mut parameters = parameters.clone();
                    for parameter in &mut parameters {
                        if let ParameterDomain::Entity { kind, members } = &mut parameter.domain {
                            *members = session
                                .world
                                .entities
                                .iter()
                                .filter(|entity| entity.kind == *kind)
                                .map(|entity| entity.id.clone())
                                .collect();
                            if members.is_empty() {
                                return Err(format!(
                                    "parameter {} of event {name}: no entity is declared kind {kind}",
                                    parameter.name
                                ));
                            }
                            parameter.max = Number::parse(&members.len().to_string())?;
                        }
                        if let ParameterDomain::Identifier { limit } = &mut parameter.domain {
                            *limit = session.identifiers.limit();
                            if *limit == 0 {
                                return Err(format!(
                                    "parameter {} of event {name} is an identifier: declare identifiers limit N",
                                    parameter.name
                                ));
                            }
                            parameter.max = Number::parse(&limit.to_string())?;
                        }
                        // PARAMETER.MEMBER names each value in source.
                        for (position, member) in parameter.domain.members().iter().enumerate() {
                            let constant = format!("{}.{member}", parameter.name);
                            let value = (position + 1) as f64;
                            if Arc::make_mut(&mut session.constants)
                                .insert(constant.clone(), value)
                                .is_some_and(|previous| previous != value)
                            {
                                return Err(format!("{constant} already names a different value"));
                            }
                        }
                    }
                    let parameters = &parameters;
                    if Arc::make_mut(&mut session.events)
                        .insert(name.clone(), parameters.clone())
                        .is_some()
                    {
                        return Err(format!("duplicate reactive event {name}"));
                    }
                    let mut names = HashSet::default();
                    for parameter in parameters {
                        if !names.insert(&parameter.name) {
                            return Err(format!(
                                "duplicate parameter {} for event {name}",
                                parameter.name
                            ));
                        }
                    }
                    if name == "tick"
                        && (parameters.len() != 1
                            || parameters[0].name != "dt"
                            || parameters[0].min.value() < 0.0
                            || parameters[0].max.value() > 0.1)
                    {
                        return Err(
                            "tick must declare only dt with bounds inside 0..0.1 seconds".into(),
                        );
                    }
                }
                Directive::Rule(rule) => Arc::make_mut(&mut session.rules).push(rule.clone()),
            }
        }
        if session.events.is_empty() {
            return Err("reactive program must declare an event".into());
        }
        for (event, parameters) in session.events.iter() {
            for parameter in parameters {
                if session.states.contains_key(&parameter.name)
                    || session.constants.contains_key(&parameter.name)
                {
                    return Err(format!(
                        "event {event} parameter {} shadows state or a coordinate",
                        parameter.name
                    ));
                }
            }
        }
        for (agent, sends) in session.agents.iter() {
            if let Some(event) = sends
                .iter()
                .find(|event| !session.events.contains_key(*event))
            {
                return Err(format!("agent {agent} sends undeclared event {event}"));
            }
        }
        for (name, control) in session.controls.iter() {
            if !session.events.contains_key(&control.event) {
                return Err(format!(
                    "control {name} references undeclared event {}",
                    control.event
                ));
            }
        }
        if let Some(clock) = &session.clock {
            let parameters = session
                .events
                .get(&clock.event)
                .ok_or_else(|| format!("clock references undeclared event {}", clock.event))?;
            if parameters.len() != 1 || parameters[0].name != "dt" {
                return Err("clock event must declare only a dt parameter".into());
            }
            if clock.step.value() <= 0.0 {
                return Err("clock step must be positive".into());
            }
            check_range(
                "clock step",
                clock.step.value(),
                parameters[0].min.value(),
                parameters[0].max.value(),
            )?;
            if clock.integer {
                if clock.event == "tick" {
                    return Err(
                        "an integer clock cannot be tick, whose dt lies within 0..0.1; declare a clock event of the program's own".into(),
                    );
                }
                for (what, value) in [
                    ("step", clock.step.value()),
                    ("dt min", parameters[0].min.value()),
                    ("dt max", parameters[0].max.value()),
                ] {
                    if value.fract() != 0.0 {
                        return Err(format!(
                            "integer clock {}: {what} must be a whole number, not {value}",
                            clock.event
                        ));
                    }
                }
            }
        }
        session.time_event = session
            .clock
            .as_ref()
            .map(|clock| clock.event.clone())
            .or_else(|| {
                session
                    .events
                    .contains_key("tick")
                    .then(|| "tick".to_string())
            })
            .map(Arc::from);
        session.validate_procedures()?;
        session.specialize_procedures()?;
        session.declare_withdrawal_caveat()?;
        session.declare_take_backs(&initializer_extras.into_inner())?;
        session.declare_reinstatements();
        // A retirement names its history; `journal` names the journal's.
        if session.journal_window.is_some() && session.windows.contains("journal") {
            return Err(
                "a windowed history named journal cannot share a program with journal window"
                    .into(),
            );
        }
        for (series, triggers, _) in &declared_triggers {
            for trigger in triggers {
                match trigger {
                    ReopeningTrigger::Stream { stream, filter, .. } => {
                        session
                            .require_readings(stream)
                            .map_err(|error| format!("decisions {series} reopened by: {error}"))?;
                        if let Some((_, claim)) = filter {
                            session.require_kind(claim, "claim").map_err(|error| {
                                format!("decisions {series} reopened by: {error}")
                            })?;
                        }
                    }
                    ReopeningTrigger::Evidence { claim, .. } => {
                        session
                            .require_kind(claim, "claim")
                            .map_err(|error| format!("decisions {series} reopened by: {error}"))?;
                    }
                }
            }
        }
        let mut triggers_by_stream = HashMap::<String, Vec<(usize, Effect)>>::default();
        let mut triggers_by_claim = HashMap::<String, Vec<usize>>::default();
        for (index, (series, triggers, _)) in declared_triggers.iter().enumerate() {
            let mut seen_streams = HashSet::default();
            let mut seen_claims = HashSet::default();
            for trigger in triggers {
                match trigger {
                    ReopeningTrigger::Stream { stream, .. } => {
                        if seen_streams.insert(stream.as_str()) {
                            triggers_by_stream.entry(stream.clone()).or_default().push((
                                index,
                                Effect::Reopen {
                                    action: series.clone(),
                                    because: EvidenceSelector::Latest(stream.clone()),
                                    form: DecisionChange::Reopen,
                                },
                            ));
                        }
                    }
                    ReopeningTrigger::Evidence { claim, .. } => {
                        if seen_claims.insert(claim.as_str()) {
                            triggers_by_claim
                                .entry(claim.clone())
                                .or_default()
                                .push(index);
                        }
                    }
                }
            }
        }
        session.reopening_triggers = Arc::new(declared_triggers);
        session.reopening_triggers_by_stream = Arc::new(triggers_by_stream);
        session.reopening_triggers_by_claim = Arc::new(triggers_by_claim);
        session.check_foreclosures()?;
        let (binding_types, revision_series, once_evidence) = session.validate_rules()?;
        session.revision_series = Arc::new(revision_series);
        session.once_evidence = Arc::new(once_evidence);
        session.check_observation_order()?;
        session.group_bindings(&binding_types);
        let mut rules_by_event = HashMap::<String, Vec<usize>>::default();
        for (index, rule) in session.rules.iter().enumerate() {
            rules_by_event
                .entry(rule.event.clone())
                .or_default()
                .push(index);
        }
        session.rules_by_event = Arc::new(rules_by_event);
        let mut steps = HashMap::default();
        let caveat_2 = session.defaults >= Defaults::Caveat2;
        session.skips_other_routes = session.routed_work || caveat_2;
        if session.routed_work || !caveat_2 {
            session.compile_released_routes(&mut steps);
        } else {
            // Caveat 2's defaults count every program by its routes. No
            // session counted this one by them before, so there is no
            // earlier reading of its routes to continue: they are read as
            // Routed Work 0.1 reads them, ending at a `true`, and the
            // session's saves name its defaults where a route can change a
            // count, which is where some rule has one.
            let ending: Vec<Route> = session
                .rules
                .iter()
                .map(|rule| session.compile_route(rule, &mut steps, TrueInRoute::Ends))
                .collect();
            session.affected.routes = ending.iter().any(|route| !route.terms.is_empty());
            session.rule_routes = Arc::new(ending);
        }
        // Under Caveat 2's defaults an irreversible series reads its whole
        // lineage whether or not it says `strict`, so a program with one
        // that does not say it can refuse a commit that Caveat 1's accept.
        if caveat_2
            && session
                .irreversible
                .keys()
                .any(|series| !session.strict_irreversible.contains(series))
        {
            session.affected.irreversible = true;
        }
        // Under Caveat 2's defaults a `min` or `max` the program calls
        // outside a function body rests on the argument it returns, where
        // under Caveat 1's it rests on both.
        debug_assert!(caveat_2 || !reads_choices);
        session.affected.choices = reads_choices;
        session.loaded = LoadedGraph {
            last_node: session.graph.nodes.keys().max().unwrap_or(0),
            edges: session.graph.edges.len(),
            states: Arc::clone(&session.states.cells),
        };
        session
            .evaluate_bindings(None)
            .map_err(|error| error.to_string())?;
        session.rebuild_departure_index();
        // Restore computes the bound when it first needs it (findings D054
        // and D061); debug builds compute it here and check it after every
        // event.
        #[cfg(debug_assertions)]
        {
            session.history_reach_bound();
            session.check_history_reach_held(None);
        }
        Ok(session)
    }

    /// The routes of a program as the 1.x releases compile them: read past a
    /// `true`, as 1.5.0 read them, unless the program counts by them. Every
    /// session under Caveat 1's defaults has these, and under Caveat 2's a
    /// program that declares `work skips other routes;`, which both count
    /// alike.
    fn compile_released_routes(&mut self, steps: &mut HashMap<String, usize>) {
        let rule_routes: Vec<Route> = self
            .rules
            .iter()
            .map(|rule| self.compile_route(rule, steps, TrueInRoute::ReadPast))
            .collect();
        // Finding D116: 1.5.0 read a route past a `true`, where Routed Work
        // 0.1 ends it there. Only a program that declares the statement
        // counts by its routes, and only one where the readings give some
        // rule different terms counts differently: its fresh sessions read
        // them as the spec does and mark their saves. Every other program
        // keeps 1.5.0's routes, and its saves their bytes.
        if self.routed_work {
            let ending: Vec<Route> = self
                .rules
                .iter()
                .map(|rule| self.compile_route(rule, steps, TrueInRoute::Ends))
                .collect();
            debug_assert!(ending.iter().zip(&rule_routes).all(|(ends, read_past)| {
                ends.terms.len() <= read_past.terms.len()
                    && ends
                        .terms
                        .iter()
                        .zip(&read_past.terms)
                        .all(|(a, b)| a.0 == b.0 && a.1.to_bits() == b.1.to_bits())
            }));
            if ending
                .iter()
                .zip(&rule_routes)
                .any(|(ends, read_past)| ends.terms.len() != read_past.terms.len())
            {
                self.rule_routes = Arc::new(ending);
                self.rule_routes_1_5_0 = Some(Arc::new(rule_routes));
                self.routes = Some(RouteReading::EndAtTrue);
            } else {
                self.rule_routes = Arc::new(rule_routes);
            }
        } else {
            self.rule_routes = Arc::new(rule_routes);
        }
    }

    /// Replace every call of a procedure with symbol parameters by a call of
    /// its specialization for the names passed, created once per distinct set
    /// of names, and drop the templates. Names come from the declared symbols,
    /// so this ends even for calls that pass names on; a cycle among the
    /// templates was already rejected by `validate_procedures`.
    fn specialize_procedures(&mut self) -> Result<(), String> {
        let (templates, plain): (BTreeMap<_, _>, BTreeMap<_, _>) = self
            .procedures
            .iter()
            .map(|(name, procedure)| (name.clone(), procedure.clone()))
            .partition(|(_, procedure)| !procedure.symbol_parameters.is_empty());
        if templates.is_empty() {
            return Ok(());
        }
        let only_if = !self.flat_only_if;
        for template in templates.values() {
            for step in &template.body {
                if step.condition.has_form_after_rc11(only_if)
                    || reach::effect_after_rc11(&step.effect, only_if)
                {
                    self.loaded_after_rc11 = true;
                }
            }
            let mut names = HashSet::default();
            for parameter in &template.symbol_parameters {
                if !names.insert(&parameter.name) || template.parameters.contains(&parameter.name) {
                    return Err(format!(
                        "duplicate parameter {} for procedure {}",
                        parameter.name, template.name
                    ));
                }
                if self.symbols.contains_key(&parameter.name)
                    || self.reading_streams.contains_key(&parameter.name)
                    || self.decision_series.contains_key(&parameter.name)
                    || self.states.contains_key(&parameter.name)
                    || self.constants.contains_key(&parameter.name)
                {
                    return Err(format!(
                        "procedure {} parameter {} shadows a declared name",
                        template.name, parameter.name
                    ));
                }
            }
        }
        let mut procedures = plain;
        let mut pending = procedures.keys().cloned().collect::<Vec<_>>();
        let mut rules = (*self.rules).clone();
        for rule in &mut rules {
            self.specialize_call(&mut rule.effect, &templates, &mut procedures, &mut pending)?;
        }
        while let Some(name) = pending.pop() {
            let mut body = procedures[&name].body.clone();
            for step in &mut body {
                self.specialize_call(&mut step.effect, &templates, &mut procedures, &mut pending)?;
            }
            procedures.get_mut(&name).expect("pending procedure").body = body;
        }
        self.rules = Arc::new(rules);
        self.procedures = Arc::new(procedures);
        Ok(())
    }

    fn specialize_call(
        &self,
        effect: &mut Effect,
        templates: &BTreeMap<String, Procedure>,
        procedures: &mut BTreeMap<String, Procedure>,
        pending: &mut Vec<String>,
    ) -> Result<(), String> {
        let Effect::Call { name, arguments } = effect else {
            return Ok(());
        };
        let Some(template) = templates.get(name) else {
            return Ok(());
        };
        let expected = template.parameters.len() + template.symbol_parameters.len();
        if arguments.len() != expected {
            return Err(format!(
                "procedure {name} expects {expected} arguments, got {}",
                arguments.len()
            ));
        }
        let mut names = HashMap::default();
        let mut passed = Vec::new();
        for parameter in &template.symbol_parameters {
            let symbol = arguments[parameter.position]
                .as_name()
                .filter(|symbol| match parameter.kind.as_str() {
                    "readings" => self.reading_streams.contains_key(symbol),
                    "decisions" => self.decision_series.contains_key(*symbol),
                    kind => self.require_kind(symbol, kind).is_ok(),
                })
                .ok_or_else(|| {
                    let kind = match parameter.kind.as_str() {
                        "readings" => "reading stream",
                        "decisions" => "decision series",
                        kind => kind,
                    };
                    format!(
                        "procedure {name} parameter {} takes the name of a declared {kind}",
                        parameter.name
                    )
                })?;
            names.insert(parameter.name.clone(), symbol.to_string());
            passed.push(symbol.to_string());
        }
        let specialized = format!("{name}[{}]", passed.join(", "));
        if !procedures.contains_key(&specialized) {
            if procedures.len() >= self.procedures.len() + MAX_SPECIALIZED_PROCEDURES {
                return Err(format!(
                    "procedure specialization exceeds limit {MAX_SPECIALIZED_PROCEDURES}"
                ));
            }
            let body = template
                .body
                .iter()
                .map(|step| GuardedEffect {
                    condition: step.condition.rename_symbols(&names),
                    effect: rename_effect(&step.effect, &names),
                })
                .collect();
            procedures.insert(
                specialized.clone(),
                Procedure {
                    name: specialized.clone(),
                    parameters: template.parameters.clone(),
                    symbol_parameters: Vec::new(),
                    body,
                },
            );
            pending.push(specialized.clone());
        }
        let symbols = template
            .symbol_parameters
            .iter()
            .map(|parameter| parameter.position)
            .collect::<HashSet<_>>();
        *arguments = std::mem::take(arguments)
            .into_iter()
            .enumerate()
            .filter(|(position, _)| !symbols.contains(position))
            .map(|(_, argument)| argument)
            .collect();
        *name = specialized;
        Ok(())
    }

    /// A use of evidence that can only fail is an error when the program
    /// loads, rather than on the first event that reaches it. See
    /// spec/caveat-observation-order-0.1.md.
    fn check_observation_order(&self) -> Result<(), String> {
        let mut by_event = BTreeMap::<&str, Vec<OrderStep>>::new();
        for (index, rule) in self.rules.iter().enumerate() {
            self.flatten_steps(
                format!("rule {}", index + 1),
                Vec::new(),
                &rule.condition,
                &rule.effect,
                by_event.entry(rule.event.as_str()).or_default(),
            );
        }
        let revealed = by_event
            .iter()
            .map(|(event, steps)| {
                let evidence = steps
                    .iter()
                    .filter_map(OrderStep::revealed)
                    .collect::<HashSet<_>>();
                (*event, evidence)
            })
            .collect::<BTreeMap<_, _>>();
        for (event, steps) in &by_event {
            let parameters = self.events[*event]
                .iter()
                .map(|parameter| parameter.name.as_str())
                .collect::<HashSet<_>>();
            // Fixed throughout the rules: parameters, constants, or the clock
            // (which advances before any rule, never between rules).
            let fixed = |conjunct: &Expr| {
                let mut reads = Reads::default();
                conjunct.collect_reads(&mut reads);
                !reads.graph
                    && !reads.anything
                    && reads.names.iter().all(|name| {
                        parameters.contains(name.as_str()) || self.constants.contains_key(name)
                    })
            };
            for (position, step) in steps.iter().enumerate() {
                let uses = step.uses();
                for (evidence, guard, what) in &uses {
                    let revealed_elsewhere = revealed.iter().any(|(other, evidence_set)| {
                        other != event && evidence_set.contains(evidence)
                    });
                    if revealed_elsewhere
                        || self.predicate("observed", evidence).unwrap_or(true)
                        || steps[..position]
                            .iter()
                            .any(|earlier| earlier.reveals(evidence))
                        || step.guard().any(|conjunct| {
                            let mut reads = Reads::default();
                            conjunct.collect_reads(&mut reads);
                            reads.observed.contains(evidence)
                        })
                    {
                        continue;
                    }
                    let later = steps[position + 1..]
                        .iter()
                        .filter(|step| step.reveals(evidence))
                        .collect::<Vec<_>>();
                    let Some(first) = later.first() else {
                        return Err(format!(
                            "event {event}, {}: {what} needs {evidence} observed, but nothing observes it: no rule reveals it and it is not observed when the program loads",
                            step.place
                        ));
                    };
                    let certain = guard.iter().all(|conjunct| fixed(conjunct))
                        && later.iter().all(|reveal| {
                            guard
                                .iter()
                                .all(|conjunct| reveal.guard().any(|other| other == *conjunct))
                        });
                    if certain {
                        return Err(format!(
                            "event {event}, {}: {what} runs before {} reveals {evidence} in the same event, so it can only fail; reveal {evidence} first, or guard the rule with observed({evidence})",
                            step.place, first.place
                        ));
                    }
                }
            }
        }
        Ok(())
    }

    /// One rule, or one step of a procedure it calls with the call's guard
    /// carried along, in the order an event runs them. A call's own step
    /// comes first: its arguments are evaluated before its body runs.
    fn flatten_steps<'a>(
        &'a self,
        place: String,
        inherited: Vec<&'a Expr>,
        condition: &'a Expr,
        effect: &'a Effect,
        steps: &mut Vec<OrderStep<'a>>,
    ) {
        let own = condition.conjuncts();
        let mut guard = inherited.clone();
        guard.extend(own.iter().copied());
        steps.push(OrderStep {
            place: place.clone(),
            inherited,
            own,
            effect,
        });
        if let Effect::Call { name, .. } = effect {
            for (index, step) in self.procedures[name].body.iter().enumerate() {
                self.flatten_steps(
                    format!("{place} (procedure {name}, step {})", index + 1),
                    guard.clone(),
                    &step.condition,
                    &step.effect,
                    steps,
                );
            }
        }
    }

    fn group_bindings(&mut self, types: &BindingTypes) {
        let mut history_slots = HashMap::default();
        for name in self
            .reading_streams
            .keys()
            .chain(self.decision_series.keys().map(String::as_str))
        {
            let slot = history_slots.len();
            history_slots.insert(name.to_owned(), slot);
        }
        let mut groups = Vec::<BindingGroup>::new();
        let mut reads_per_group = Vec::<Reads>::new();
        let mut index_of = HashMap::<(String, String), usize>::default();
        let mut group_of = Vec::with_capacity(self.binding_rules.len());
        for (rule_index, binding) in self.binding_rules.iter().enumerate() {
            let key = (binding.target.clone(), binding.property.clone());
            let group = *index_of.entry(key).or_insert_with(|| {
                groups.push(BindingGroup {
                    target: binding.target.clone(),
                    property: binding.property.clone(),
                    states: SlotBits::default(),
                    graph: false,
                    clock: false,
                    anything: false,
                    histories: None,
                    rules: Vec::new(),
                    order_rank: 0,
                    value_type: types[&(binding.target.clone(), binding.property.clone())],
                });
                reads_per_group.push(Reads::default());
                groups.len() - 1
            });
            groups[group].rules.push(rule_index);
            let reads = &mut reads_per_group[group];
            binding.condition.collect_reads(reads);
            if let BindingExpression::Expression(value) = &binding.value {
                value.collect_reads(reads);
            }
            for citation in binding.because.iter().flatten() {
                citation.collect_reads(reads);
            }
            group_of.push(group);
        }
        let mut bindings_read_graph = false;
        let mut bindings_scoped_to_histories = false;
        let mut index = BindingIndex {
            by_history: vec![Vec::new(); history_slots.len()],
            by_state: vec![Vec::new(); self.states.len()],
            clock_groups: Vec::new(),
            unscoped_graph_groups: Vec::new(),
            anything_groups: Vec::new(),
        };
        for (group_id, (group, reads)) in groups.iter_mut().zip(reads_per_group).enumerate() {
            for name in &reads.names {
                if let Some(slot) = self.states.slot(name) {
                    group.states.insert(slot);
                }
            }
            group.graph = reads.graph;
            group.clock = reads.clock;
            group.anything = reads.anything;
            if reads.graph || reads.anything {
                bindings_read_graph = true;
            }
            let scoped = reads.graph
                && !reads.anything
                && !reads.graph_unnamed
                && reads
                    .graph_names
                    .iter()
                    .all(|name| history_slots.contains_key(name));
            if scoped {
                let mut histories = SlotBits::default();
                for name in &reads.graph_names {
                    histories.insert(history_slots[name]);
                }
                group.histories = Some(histories);
                bindings_scoped_to_histories = true;
            }
            if reads.anything {
                index.anything_groups.push(group_id);
            } else {
                if reads.clock {
                    index.clock_groups.push(group_id);
                }
                if reads.graph {
                    if let Some(histories) = &group.histories {
                        histories.for_each_bit(|slot| index.by_history[slot].push(group_id));
                    } else {
                        index.unscoped_graph_groups.push(group_id);
                    }
                }
                group
                    .states
                    .for_each_bit(|slot| index.by_state[slot].push(group_id));
            }
        }
        let mut order = (0..groups.len()).collect::<Vec<_>>();
        order.sort_by(|&a, &b| {
            (&groups[a].target, &groups[a].property).cmp(&(&groups[b].target, &groups[b].property))
        });
        for (rank, &group) in order.iter().enumerate() {
            groups[group].order_rank = rank;
        }
        self.history_slots = Arc::new(history_slots);
        self.bindings_read_graph = bindings_read_graph;
        self.bindings_scoped_to_histories = bindings_scoped_to_histories;
        self.binding_consults = vec![None; groups.len()];
        self.binding_groups = Arc::new(groups);
        self.binding_group_of = Arc::new(group_of);
        self.binding_order = Arc::new(order);
        self.binding_index = Arc::new(index);
    }

    fn validate_procedures(&self) -> Result<(), String> {
        if self.procedures.len() > MAX_PROCEDURES {
            return Err(format!("source exceeds procedure limit {MAX_PROCEDURES}"));
        }
        let mut declared_steps = 0_usize;
        for procedure in self.procedures.values() {
            if procedure.parameters.len() > MAX_PROCEDURE_PARAMETERS {
                return Err(format!(
                    "procedure {} exceeds parameter limit {MAX_PROCEDURE_PARAMETERS}",
                    procedure.name
                ));
            }
            declared_steps = declared_steps
                .checked_add(procedure.body.len())
                .ok_or("procedure step count overflow")?;
            if declared_steps > MAX_PROCEDURE_STEPS {
                return Err(format!(
                    "source exceeds procedure step limit {MAX_PROCEDURE_STEPS}"
                ));
            }
            let mut names = HashSet::default();
            for parameter in &procedure.parameters {
                if !names.insert(parameter) {
                    return Err(format!(
                        "duplicate parameter {parameter} for procedure {}",
                        procedure.name
                    ));
                }
                if self.states.contains_key(parameter) || self.constants.contains_key(parameter) {
                    return Err(format!(
                        "procedure {} parameter {parameter} shadows state or a coordinate",
                        procedure.name
                    ));
                }
            }
        }
        // Check every definition, even unused ones. Memoized expanded work
        // counts stop acyclic fanout from creating unbounded execution.
        let mut costs = BTreeMap::new();
        let mut active = Vec::new();
        for name in self.procedures.keys() {
            self.procedure_cost(name, &mut costs, &mut active)?;
        }
        Ok(())
    }

    fn procedure_cost(
        &self,
        name: &str,
        costs: &mut BTreeMap<String, (usize, usize)>,
        active: &mut Vec<String>,
    ) -> Result<(usize, usize), String> {
        if active.iter().any(|parent| parent == name) {
            return Err(format!("recursive procedure cycle involving {name}"));
        }
        if active.len() >= MAX_PROCEDURE_DEPTH {
            return Err(format!(
                "procedure exceeds call depth limit {MAX_PROCEDURE_DEPTH}"
            ));
        }
        if let Some(&(cost, depth)) = costs.get(name) {
            if active.len() + depth > MAX_PROCEDURE_DEPTH {
                return Err(format!(
                    "procedure exceeds call depth limit {MAX_PROCEDURE_DEPTH}"
                ));
            }
            return Ok((cost, depth));
        }
        let procedure = self
            .procedures
            .get(name)
            .ok_or_else(|| format!("unknown procedure {name}"))?;
        active.push(name.into());
        let mut cost = 0_usize;
        let mut depth = 1;
        for step in &procedure.body {
            cost += 1;
            if let Effect::Call { name, .. } = &step.effect {
                let (nested_cost, nested_depth) = self.procedure_cost(name, costs, active)?;
                cost += nested_cost;
                depth = depth.max(nested_depth + 1);
            }
            if cost > MAX_EVENT_STEPS {
                return Err(format!(
                    "procedure {} exceeds expanded work limit {MAX_EVENT_STEPS}",
                    procedure.name
                ));
            }
        }
        active.pop();
        costs.insert(name.into(), (cost, depth));
        Ok((cost, depth))
    }

    /// Also returns each bound property's value type, which every one of its
    /// declarations must share, the decision series read through `revision(…)`,
    /// and the evidence names used with `retaining ... because once`.
    fn validate_rules(&self) -> Result<(BindingTypes, BTreeSet<String>, BTreeSet<String>), String> {
        let mut commitments = self
            .symbols
            .iter()
            .filter_map(|(name, id)| {
                matches!(self.graph.nodes.get(id), Some(NodeKind::Commitment { .. }))
                    .then_some(name.to_owned())
            })
            .collect::<HashSet<_>>();
        commitments.extend(self.decision_series.keys().cloned());
        let mut once_evidence = BTreeSet::new();
        for effect in self.rules.iter().map(|rule| &rule.effect).chain(
            self.procedures
                .values()
                .flat_map(|procedure| procedure.body.iter().map(|step| &step.effect)),
        ) {
            if let Effect::Commit {
                action, reasons, ..
            } = effect
            {
                if self.reading_streams.contains_key(action) {
                    return Err(format!(
                        "commitment {action} conflicts with a reading stream"
                    ));
                }
                if self.symbols.get(action).is_some_and(|id| {
                    !matches!(self.graph.nodes.get(id), Some(NodeKind::Commitment { .. }))
                }) {
                    return Err(format!(
                        "reactive commitment {action} conflicts with a declared symbol"
                    ));
                }
                commitments.insert(action.clone());
                for (_, evidence, _, once) in reasons {
                    if *once {
                        once_evidence.insert(evidence.clone());
                    }
                }
            }
        }
        let revision_series = std::cell::RefCell::new(BTreeSet::new());
        let validate_predicate = |kind: &str, symbol: &str| -> Result<(), String> {
            // `rests_on_withdrawn(revision(SERIES, INDEX))`. See
            // spec/caveat-past-revisions-0.1.md.
            if kind == reactive_expr::AT_REVISION {
                if !self.decision_series.contains_key(symbol) {
                    return Err(format!("revision({symbol}, …) names no decision series"));
                }
                revision_series.borrow_mut().insert(symbol.to_string());
                return Ok(());
            }
            // `in_basis(…)`, as `SERIES|R|KIND|NAME`. See
            // spec/caveat-in-basis-0.1.md.
            if kind == reactive_expr::IN_BASIS {
                let mut parts = symbol.splitn(4, '|');
                let (Some(series), Some(revision), Some(kind), Some(name)) =
                    (parts.next(), parts.next(), parts.next(), parts.next())
                else {
                    return Err(format!("in_basis received a malformed target {symbol}"));
                };
                if revision.is_empty() {
                    if !self.decision_series.contains_key(series) && !commitments.contains(series) {
                        return Err(format!("in_basis({series}, …) names no decision"));
                    }
                } else {
                    if !self.decision_series.contains_key(series) {
                        return Err(format!("revision({series}, …) names no decision series"));
                    }
                    revision_series.borrow_mut().insert(series.to_string());
                }
                return match kind {
                    "named" => self.require_kind(name, "evidence"),
                    "latest" => self.require_latest(name),
                    _ => self.require_renewable_occurrence(name),
                };
            }
            if let Some(kind) = kind.strip_prefix(reactive_expr::AT_LATEST) {
                self.require_latest(symbol)?;
                return match kind.strip_prefix(CARRIES) {
                    Some(caveat) => self.require_carried(caveat),
                    None => Err(format!("unknown epistemic predicate {kind}")),
                };
            }
            if let Some(kind) = kind.strip_prefix(reactive_expr::AT_OCCURRENCE) {
                self.require_renewable_occurrence(symbol)?;
                return match kind.strip_prefix(CARRIES) {
                    Some(caveat) => self.require_carried(caveat),
                    None => Ok(()),
                };
            }
            match kind {
                "runtime_clock" => Ok(()),
                "observed" => self.require_kind(symbol, "evidence"),
                "examined" => {
                    self.not_a_take_back_caveat(symbol, "examined")?;
                    self.require_kind(symbol, "caveat")
                }
                "qualification_evidence" => self.require_kind(symbol, "evidence"),
                "qualification_caveat" => {
                    self.not_the_withdrawal_caveat(symbol, "qualified")?;
                    self.not_a_take_back_caveat(symbol, "qualified")?;
                    self.require_kind(symbol, "caveat")
                }
                "numeric_history" => self.require_history(symbol),
                "has_sample" | "withdrawn_latest" => self.require_readings(symbol),
                "withdrawn" => self.require_kind(symbol, "evidence"),
                "rests_on_withdrawn" | "permission_withdrawn" if commitments.contains(symbol) => {
                    Ok(())
                }
                "rests_on_withdrawn" | "permission_withdrawn" => {
                    Err(format!("unknown reactive commitment {symbol}"))
                }
                "committed" | "reopened" if commitments.contains(symbol) => Ok(()),
                "committed" | "reopened" => Err(format!("unknown reactive commitment {symbol}")),
                reactive_expr::IS_SET => self.require_unset_state(symbol),
                reactive_expr::REINSTATED => self.require_kind(symbol, "evidence"),
                reactive_expr::ON_HOLD if self.decision_series.contains_key(symbol) => Ok(()),
                reactive_expr::ON_HOLD => Err(format!(
                    "on_hold names a decision series; {symbol} is not one"
                )),
                reactive_expr::RESOLVED | reactive_expr::OUTCOME | reactive_expr::GROUNDS_OF
                    if self.decision_series.contains_key(symbol) =>
                {
                    Ok(())
                }
                reactive_expr::RESOLVED | reactive_expr::OUTCOME | reactive_expr::GROUNDS_OF => {
                    Err(format!(
                        "{kind} names a decision series; {symbol} is not one"
                    ))
                }
                reactive_expr::AT_REVISION_RESOLVED
                    if self.decision_series.contains_key(symbol) =>
                {
                    Ok(())
                }
                reactive_expr::AT_REVISION_RESOLVED => {
                    Err(format!("revision({symbol}, …) names no decision series"))
                }
                _ if kind.starts_with(CARRIES) => {
                    self.require_kind(symbol, "evidence")?;
                    self.require_carried(&kind[CARRIES.len()..])
                }
                _ if kind.starts_with(HAS_CAVEAT) => self
                    .state_with_caveat(symbol, &kind[HAS_CAVEAT.len()..])
                    .map(|_| ()),
                _ => Err(format!("unknown epistemic predicate {kind}")),
            }
        };
        let mut steps = Vec::new();
        for (index, rule) in self.rules.iter().enumerate() {
            let parameters = self.events.get(&rule.event).ok_or_else(|| {
                format!(
                    "rule {} references undeclared event {}",
                    index + 1,
                    rule.event
                )
            })?;
            steps.push((
                format!("rule {}", index + 1),
                &rule.condition,
                &rule.effect,
                parameters
                    .iter()
                    .map(|parameter| parameter.name.as_str())
                    .collect::<Vec<_>>(),
            ));
        }
        for procedure in self.procedures.values() {
            for (index, step) in procedure.body.iter().enumerate() {
                steps.push((
                    format!("procedure {}, step {}", procedure.name, index + 1),
                    &step.condition,
                    &step.effect,
                    procedure.parameters.iter().map(String::as_str).collect(),
                ));
            }
        }
        // The states and constants are built into the set once; each step's
        // parameters join it while that step is checked. Rebuilding the whole
        // set for every step made loading quadratic in program size.
        let mut numeric: HashSet<String> = self
            .states
            .names()
            .chain(self.constants.keys())
            .cloned()
            .collect();
        for (context, condition, effect, parameters) in steps {
            let added = parameters
                .into_iter()
                .filter(|name| !numeric.contains(*name))
                .map(str::to_owned)
                .collect::<Vec<_>>();
            numeric.extend(added.iter().cloned());
            if condition.validate(&numeric, &validate_predicate)? != ValueType::Bool {
                return Err(format!("{context} condition must be boolean"));
            }
            match effect {
                Effect::Call { name, arguments } => {
                    let procedure = self
                        .procedures
                        .get(name)
                        .ok_or_else(|| format!("unknown procedure {name}"))?;
                    if arguments.len() != procedure.parameters.len() {
                        return Err(format!(
                            "procedure {name} requires {} arguments, got {}",
                            procedure.parameters.len(),
                            arguments.len()
                        ));
                    }
                    for argument in arguments {
                        if argument.validate(&numeric, &validate_predicate)? != ValueType::Number {
                            return Err(format!("procedure {name} requires numeric arguments"));
                        }
                    }
                }
                Effect::Sample {
                    stream,
                    value,
                    stance,
                    note,
                    with,
                } => {
                    self.require_readings(stream)?;
                    if let Some((_, claim)) = stance {
                        self.require_kind(claim, "claim")?;
                    }
                    if value.validate(&numeric, &validate_predicate)? != ValueType::Number {
                        return Err(format!("sample {stream} requires a numeric expression"));
                    }
                    if let Some(note) = note {
                        if note.validate(&numeric, &validate_predicate)? != ValueType::Text {
                            return Err(format!(
                                "sample {stream} noting requires an identifier handle"
                            ));
                        }
                    }
                    if let Some(with) = with {
                        for caveat in &with.caveats {
                            self.require_kind(caveat, "caveat")?;
                            self.not_the_withdrawal_caveat(caveat, "sample with")?;
                            self.not_a_take_back_caveat(caveat, "sample with")?;
                        }
                        if let Some(condition) = &with.condition {
                            if condition.validate(&numeric, &validate_predicate)? != ValueType::Bool
                            {
                                return Err(format!(
                                    "sample {stream} with ... when requires a boolean condition"
                                ));
                            }
                        }
                    }
                }
                Effect::Reject { .. } => {}
                Effect::Qualify {
                    evidence,
                    caveat,
                    after,
                    index,
                    latest,
                } => {
                    if *latest {
                        self.require_latest(evidence)?;
                    } else if index.is_none() {
                        // An index names evidence or a stream: below.
                        self.require_kind(evidence, "evidence")?;
                    }
                    if let Some(index) = index {
                        self.validate_occurrence(evidence, index, &numeric, &validate_predicate)?;
                    }
                    self.require_kind(caveat, "caveat")?;
                    self.not_the_withdrawal_caveat(caveat, "qualify")?;
                    if let Some(after) = after {
                        if self.time_event.is_none() {
                            return Err(format!(
                                "qualify {evidence} with {caveat} after: nothing counts time; declare a tick event or a clock"
                            ));
                        }
                        if after.validate(&numeric, &validate_predicate)? != ValueType::Number {
                            return Err("qualify after requires a number of seconds".into());
                        }
                        if let Some(delay) = after.literal_number() {
                            if self.integer_clock() && !whole_clock_delay(delay) {
                                return Err(format!(
                                    "qualify {evidence} with {caveat} after {delay}: an integer clock waits a whole number of units in 0..{MAX_INTEGER_CLOCK}"
                                ));
                            }
                        }
                    }
                }
                Effect::Unqualify {
                    evidence,
                    caveat,
                    index,
                    latest,
                } => {
                    if *latest {
                        self.require_latest(evidence)?;
                    } else if index.is_none() {
                        // An index names evidence or a stream: below.
                        self.require_kind(evidence, "evidence")?;
                    }
                    self.require_kind(caveat, "caveat")?;
                    if let Some(index) = index {
                        self.validate_occurrence(evidence, index, &numeric, &validate_predicate)?;
                    }
                }
                Effect::Renew { evidence } => {
                    if !self.renewals.contains_key(evidence) {
                        return Err(format!(
                            "renew {evidence}: declare it renewable first (renewable {evidence} limit N;)"
                        ));
                    }
                }
                Effect::Reinstate { evidence, because } => {
                    self.require_kind(evidence, "evidence")?;
                    self.require_kind(because, "evidence")?;
                    if let Some((stream, _)) = self
                        .reading_streams
                        .iter()
                        .find(|(_, stream)| stream.template == *evidence)
                    {
                        return Err(format!(
                            "reinstate {evidence} because {because}: {evidence} is the template of reading stream {stream}"
                        ));
                    }
                }
                Effect::Withdraw { target, because } => {
                    match target {
                        EvidenceSelector::Named(evidence) => {
                            self.require_kind(evidence, "evidence")?
                        }
                        EvidenceSelector::Latest(stream) => self.require_readings(stream)?,
                        EvidenceSelector::Occurrence { evidence, index } => self
                            .validate_occurrence(evidence, index, &numeric, &validate_predicate)?,
                        EvidenceSelector::Every(name) => {
                            if !self.reading_streams.contains_key(name) {
                                self.require_kind(name, "evidence").map_err(|_| {
                                    format!(
                                        "withdraw every {name}: name a reading stream or evidence"
                                    )
                                })?
                            }
                        }
                        EvidenceSelector::Caveated { .. } => {
                            return Err("withdraw names evidence or latest(STREAM)".into())
                        }
                    }
                    self.require_kind(because, "evidence")?;
                }
                Effect::Emit { name } => {
                    if !self.cue_definitions.contains_key(name) {
                        return Err(format!("emit references undeclared cue {name}"));
                    }
                }
                Effect::Unset { name } => self.require_unset_state(name)?,
                Effect::Set {
                    name,
                    value,
                    because,
                } => {
                    if !self.states.contains_key(name) {
                        return Err(format!("set references undeclared state {name}"));
                    }
                    if value.validate(&numeric, &validate_predicate)? != ValueType::Number {
                        return Err(format!("state {name} requires a numeric expression"));
                    }
                    for citation in because.iter().flatten() {
                        self.validate_citation(citation, &numeric, &validate_predicate)
                            .map_err(|error| format!("set {name} because: {error}"))?;
                    }
                }
                Effect::Observe { evidence } => {
                    self.require_kind(evidence, "evidence")?;
                }
                Effect::Reveal {
                    evidence, claim, ..
                } => {
                    self.require_kind(evidence, "evidence")?;
                    self.require_kind(claim, "claim")?;
                }
                Effect::Examine { caveat, .. } => {
                    self.require_kind(caveat, "caveat")?;
                    self.not_the_withdrawal_caveat(caveat, "examine")?;
                    self.not_a_take_back_caveat(caveat, "examine")?;
                    if self.resources.is_none() {
                        return Err("reactive examination requires an attention budget".into());
                    }
                }
                Effect::Commit {
                    using,
                    citing,
                    permission,
                    retaining,
                    reasons,
                    ..
                } => {
                    for (_, evidence, reading, _) in reasons {
                        self.require_kind(evidence, "evidence").map_err(|_| {
                            format!("retaining … because names evidence, not {evidence}")
                        })?;
                        reading.validate(&numeric, &validate_predicate)?;
                    }
                    if let Some(value) = using {
                        if value.validate(&numeric, &validate_predicate)? != ValueType::Number {
                            return Err("commit using requires a numeric expression".into());
                        }
                    }
                    for citation in citing {
                        citation
                            .validate(&numeric, &validate_predicate)
                            .map_err(|error| {
                                self.bare_evidence_citation(&error).unwrap_or(error)
                            })?;
                    }
                    if let Some(clause) = permission {
                        match &clause.grant {
                            EvidenceSelector::Named(grant) => {
                                self.require_kind(grant, "evidence")?
                            }
                            EvidenceSelector::Latest(stream) => self.require_readings(stream)?,
                            EvidenceSelector::Caveated { .. }
                            | EvidenceSelector::Occurrence { .. }
                            | EvidenceSelector::Every(_) => {
                                return Err("permitted by names evidence or latest(STREAM)".into())
                            }
                        }
                        if let Some(scope) = &clause.scope {
                            if !matches!(clause.grant, EvidenceSelector::Latest(_)) {
                                return Err("permitted by … for X needs a grant from latest(STREAM), which has a value".into());
                            }
                            if scope.validate(&numeric, &validate_predicate)? != ValueType::Number {
                                return Err(
                                    "permitted by … for requires a numeric expression".into()
                                );
                            }
                        }
                    }
                    let mut retained = HashSet::default();
                    for caveat in retaining {
                        self.require_kind(caveat, "caveat")?;
                        self.not_the_withdrawal_caveat(caveat, "retaining")?;
                        self.not_a_take_back_caveat(caveat, "retaining")?;
                        if !retained.insert(caveat) {
                            return Err(format!("duplicate retained caveat {caveat}"));
                        }
                    }
                }
                Effect::Reopen {
                    action,
                    because,
                    form,
                } => {
                    if !commitments.contains(action) {
                        return Err(format!("unknown reactive commitment {action}"));
                    }
                    // A hold is of a series' current revision, and is kept
                    // with the series (spec/caveat-holds-0.1.md).
                    if *form != DecisionChange::Reopen && !self.decision_series.contains_key(action)
                    {
                        return Err(format!(
                            "{} names a decision series; {action} is not one",
                            form.verb()
                        ));
                    }
                    match because {
                        EvidenceSelector::Named(name) => self.require_kind(name, "evidence")?,
                        EvidenceSelector::Latest(stream) => self.require_readings(stream)?,
                        EvidenceSelector::Caveated { state, caveat } => {
                            self.state_with_caveat(state, caveat)?;
                        }
                        EvidenceSelector::Occurrence { evidence, index } => self
                            .validate_occurrence(evidence, index, &numeric, &validate_predicate)?,
                        EvidenceSelector::Every(_) => unreachable!("only withdraw parses every"),
                    }
                }
                // An outcome is of a revision of a series
                // (spec/caveat-outcomes-0.1.md).
                Effect::Resolve(resolution) => {
                    let action = &resolution.action;
                    if !self.decision_series.contains_key(action) {
                        return Err(format!(
                            "resolve names a decision series; {action} is not one"
                        ));
                    }
                    if let Some(index) = &resolution.revision {
                        if index.validate(&numeric, &validate_predicate)? != ValueType::Number {
                            return Err(format!("revision({action}, …) requires a numeric index"));
                        }
                    }
                    if resolution.value.validate(&numeric, &validate_predicate)?
                        != ValueType::Number
                    {
                        return Err(format!("resolve {action} requires a numeric value"));
                    }
                    match &resolution.because {
                        EvidenceSelector::Named(name) => self.require_kind(name, "evidence")?,
                        EvidenceSelector::Latest(stream) => self.require_readings(stream)?,
                        EvidenceSelector::Caveated { state, caveat } => {
                            self.state_with_caveat(state, caveat)?;
                        }
                        EvidenceSelector::Occurrence { evidence, index } => self
                            .validate_occurrence(evidence, index, &numeric, &validate_predicate)?,
                        EvidenceSelector::Every(_) => unreachable!("only withdraw parses every"),
                    }
                    for caveat in &resolution.materialized {
                        if self.require_kind(caveat, "caveat").is_err() {
                            return Err(format!("unknown caveat {caveat}"));
                        }
                    }
                }
            }
            for name in &added {
                numeric.remove(name);
            }
        }
        for (name, expression) in self.define_rules.iter() {
            let define = match expression.as_threshold() {
                Some(_) => "threshold",
                None => "define",
            };
            if self.states.contains_key(name) || self.constants.contains_key(name) {
                return Err(format!("{define} {name} collides with a state"));
            }
            if self.reading_streams.contains_key(name) || self.decision_series.contains_key(name) {
                return Err(format!("{define} {name} collides with a history"));
            }
            if self
                .events
                .values()
                .flatten()
                .any(|parameter| parameter.name == *name)
            {
                return Err(format!("{define} {name} collides with an event parameter"));
            }
            // On its own a define may name any event parameter; each place it
            // is used is validated again with that place's parameters.
            let names = self
                .states
                .names()
                .chain(self.constants.keys())
                .chain(
                    self.events
                        .values()
                        .flatten()
                        .map(|parameter| &parameter.name),
                )
                .cloned()
                .collect();
            expression
                .validate(&names, &validate_predicate)
                .map_err(|error| format!("define {name}: {error}"))?;
        }
        let mut types = BTreeMap::new();
        for binding in self.binding_rules.iter() {
            if binding.condition.validate(&numeric, &validate_predicate)? != ValueType::Bool {
                return Err(format!(
                    "binding {}.{} condition must be boolean",
                    binding.target, binding.property
                ));
            }
            let kind = match &binding.value {
                BindingExpression::Text(_) => "text",
                BindingExpression::Expression(value) => {
                    match value.validate(&numeric, &validate_predicate)? {
                        ValueType::Number => "number",
                        ValueType::Bool => "boolean",
                        ValueType::Text => "text",
                    }
                }
            };
            if let Some(previous) = types.insert((&binding.target, &binding.property), kind) {
                if previous != kind {
                    return Err(format!(
                        "binding {}.{} changes type from {previous} to {kind}",
                        binding.target, binding.property
                    ));
                }
            }
            // A citation may be of any type; only its provenance is used.
            for citation in binding.because.iter().flatten() {
                self.validate_citation(citation, &numeric, &validate_predicate)
                    .map_err(|error| {
                        format!(
                            "binding {}.{} because: {error}",
                            binding.target, binding.property
                        )
                    })?;
            }
        }
        let types = types
            .into_iter()
            .map(|((target, property), kind)| ((target.clone(), property.clone()), kind))
            .collect();
        Ok((types, revision_series.into_inner(), once_evidence))
    }

    /// Show every bound property: the last matching declaration's value, its
    /// lineage (that value's and every declaration's guard) and what it cites.
    ///
    /// With `changes`, a property whose declarations read nothing the event
    /// changed keeps what it showed, because evaluating it again would give
    /// the same result: expressions are deterministic in what they read. Only
    /// the rest are evaluated, so an event costs what it touches rather than
    /// the size of the program. Debug builds check this against a full
    /// evaluation after every event.
    ///
    /// Everything is computed before anything is written, and properties are
    /// evaluated in declaration order and explained in name order, so an error
    /// is the same one a full evaluation reports.
    fn evaluate_bindings(&mut self, changes: Option<&Changes>) -> Result<(), DispatchFailure> {
        if self.binding_groups.is_empty() {
            return Ok(());
        }
        let groups = Arc::clone(&self.binding_groups);
        // The stale groups in group order: nothing is allocated when an event
        // touches none of them.
        let mut stale = Vec::new();
        let mut stale_rules = 0usize;
        match changes {
            None => {
                stale.extend(0..groups.len());
                stale_rules = self.binding_rules.len();
            }
            Some(changes)
                if !changes.graph
                    || (changes.histories.is_some() && changes.requalified.is_empty()) =>
            {
                let index = &self.binding_index;
                stale.extend_from_slice(&index.anything_groups);
                if changes.clock {
                    stale.extend_from_slice(&index.clock_groups);
                }
                if changes.graph {
                    stale.extend_from_slice(&index.unscoped_graph_groups);
                    if let Some(changed) = &changes.histories {
                        changed.for_each_bit(|slot| {
                            if let Some(list) = index.by_history.get(slot) {
                                stale.extend_from_slice(list);
                            }
                        });
                    }
                }
                changes.states.for_each_bit(|slot| {
                    if let Some(list) = index.by_state.get(slot) {
                        stale.extend_from_slice(list);
                    }
                });
                if stale.len() > 1 {
                    stale.sort_unstable();
                    stale.dedup();
                }
                for &group in &stale {
                    stale_rules += groups[group].rules.len();
                }
            }
            Some(changes) => {
                for (group, read) in groups.iter().enumerate() {
                    let consulted = self.binding_consults.get(group).and_then(Option::as_deref);
                    if changes.touch(read, consulted) {
                        stale.push(group);
                        stale_rules += read.rules.len();
                    }
                }
            }
        }
        if stale.is_empty() {
            self.last_binding_groups.clear();
            return Ok(());
        }
        let rules = Arc::clone(&self.binding_rules);
        // Each stale group scoped to histories notes what it consults in a
        // record of its own, kept so that a later change to anything else
        // leaves the group as it is.
        let mut records = 0;
        let slots = stale
            .iter()
            .map(|&group| {
                groups[group].histories.is_some().then(|| {
                    records += 1;
                    records - 1
                })
            })
            .collect::<Vec<_>>();
        if records > 0 {
            CONSULTING.with_borrow_mut(|kept| {
                if kept.len() < records {
                    kept.resize_with(records, Consulted::default);
                }
                kept[..records].iter_mut().for_each(Consulted::clear);
            });
        }
        let parameters = Parameters::default();
        // By each stale group's place.
        let mut guards = vec![None::<Provenance>; stale.len()];
        // The declaration that supplied each shown value: the last one to match.
        let mut winners = vec![None::<(usize, Tracked<BindingValue>)>; stale.len()];
        let mut eval_rule = |index: usize, at: usize| -> Result<(), DispatchFailure> {
            let binding = &rules[index];
            let context = || format!("binding {}.{}", binding.target, binding.property);
            let condition =
                consulting(slots[at], || self.evaluate(&binding.condition, &parameters))
                    .map_err(|error| error.context(context()))?;
            let slot = &mut guards[at];
            match slot {
                Some(guard) if !guard.holds_nothing() => guard.merge(&condition.provenance)?,
                _ => *slot = Some(union_with_nothing(condition.provenance)?),
            }
            if condition.value != Value::Bool(true) {
                return Ok(());
            }
            let value = match &binding.value {
                BindingExpression::Text(value) => Tracked::plain(BindingValue::Text(value.clone())),
                BindingExpression::Expression(expression) => {
                    let value = consulting(slots[at], || self.evaluate(expression, &parameters))
                        .map_err(|error| error.context(context()))?;
                    let primitive = match value.value {
                        Value::Number(value) => BindingValue::Number(value),
                        Value::Bool(value) => BindingValue::Bool(value),
                        Value::Text(value) => BindingValue::Text(value),
                    };
                    Tracked::new(primitive, value.provenance)?
                }
            };
            winners[at] = Some((index, value));
            Ok(())
        };
        if stale.len() == 1 {
            for &index in &groups[stale[0]].rules {
                eval_rule(index, 0)?;
            }
        } else if stale_rules <= rules.len() / 2 {
            let mut work = Vec::with_capacity(stale_rules);
            for (at, &group) in stale.iter().enumerate() {
                for &index in &groups[group].rules {
                    work.push((index, at));
                }
            }
            work.sort_unstable_by_key(|&(index, _)| index);
            for (index, at) in work {
                eval_rule(index, at)?;
            }
        } else {
            let mut place = vec![None; groups.len()];
            for (at, &group) in stale.iter().enumerate() {
                place[group] = Some(at);
            }
            for index in 0..rules.len() {
                let Some(at) = place[self.binding_group_of[index]] else {
                    continue;
                };
                eval_rule(index, at)?;
            }
        }
        let mut shown = Vec::with_capacity(stale.len());
        let mut finish_group = |group: usize, at: usize| -> Result<(), DispatchFailure> {
            let (target, property) = (&groups[group].target, &groups[group].property);
            let guard = guards[at].take().unwrap_or_default();
            let Some((index, value)) = winners[at].take() else {
                shown.push((group, None, guard));
                return Ok(());
            };
            let lineage = if value.provenance.holds_nothing() {
                union_with_nothing(guard)?
            } else {
                let mut lineage = value.provenance;
                lineage.merge(&guard)?;
                lineage
            };
            let explanation = match &rules[index].because {
                None => lineage.clone(),
                Some(citations) => consulting(slots[at], || {
                    self.grounded_citation(
                        &format!("binding {target}.{property}"),
                        citations,
                        &lineage,
                        &parameters,
                    )
                })?,
            };
            shown.push((group, Some((value.value, explanation)), lineage));
            Ok(())
        };
        if stale.len() == 1 {
            finish_group(stale[0], 0)?;
        } else if stale.len() <= groups.len() / 2 {
            let mut ordered = stale
                .iter()
                .enumerate()
                .map(|(at, &group)| (groups[group].order_rank, group, at))
                .collect::<Vec<_>>();
            ordered.sort_unstable_by_key(|&(rank, _, _)| rank);
            for (_, group, at) in ordered {
                finish_group(group, at)?;
            }
        } else {
            let mut place = vec![None; groups.len()];
            for (at, &group) in stale.iter().enumerate() {
                place[group] = Some(at);
            }
            let order = Arc::clone(&self.binding_order);
            for &group in order.iter() {
                let Some(at) = place[group] else {
                    continue;
                };
                finish_group(group, at)?;
            }
        }
        for (group, value, lineage) in shown {
            let (target, property) = (&groups[group].target, &groups[group].property);
            set_shown(&mut self.binding_qualifications, target, property, lineage);
            match value {
                Some((value, explanation)) => {
                    set_shown(&mut self.bindings, target, property, value);
                    set_shown(
                        &mut self.binding_explanations,
                        target,
                        property,
                        explanation,
                    );
                }
                None => {
                    remove_shown(&mut self.bindings, target, property);
                    remove_shown(&mut self.binding_explanations, target, property);
                }
            }
        }
        if records > 0 {
            // A host that kept a session whose event panicked may have lost
            // the records with the shown bindings. A group without one is
            // evaluated again after any change a read of a history reaches.
            if self.binding_consults.len() < groups.len() {
                self.binding_consults.resize(groups.len(), None);
            }
            CONSULTING.with_borrow_mut(|kept| {
                for (&group, slot) in stale.iter().zip(slots) {
                    let Some(slot) = slot else {
                        continue;
                    };
                    let record = &mut kept[slot];
                    record.settle();
                    // The record it replaces keeps its room for the next
                    // evaluation.
                    match self.binding_consults[group].as_mut().and_then(Arc::get_mut) {
                        Some(last) => std::mem::swap(last, record),
                        None => {
                            self.binding_consults[group] = Some(Arc::new(std::mem::take(record)));
                        }
                    }
                }
            });
        }
        self.last_binding_groups = stale;
        Ok(())
    }

    /// Debug builds: an incremental evaluation must show exactly what a full
    /// one shows, or fail with the same error.
    #[cfg(debug_assertions)]
    fn check_incremental_bindings(&self, incremental: &Result<(), DispatchFailure>) {
        let mut full = self.clone();
        let result = full.evaluate_bindings(None);
        assert_eq!(
            incremental, &result,
            "incremental and full binding evaluation disagree on the outcome"
        );
        if result.is_ok() {
            // As JSON text: `==` would take -0.0 and 0.0 for the same value.
            let text = |bindings| serde_json::to_string(bindings).expect("finite bindings");
            assert_eq!(
                text(&self.bindings),
                text(&full.bindings),
                "incremental bindings differ"
            );
            assert_eq!(
                self.binding_qualifications, full.binding_qualifications,
                "incremental binding lineage differs"
            );
            assert_eq!(
                self.binding_explanations, full.binding_explanations,
                "incremental binding explanations differ"
            );
            assert_eq!(
                self.binding_consults, full.binding_consults,
                "a binding kept a record of what it consulted that the event changed"
            );
        }
    }

    /// `commit … citing E` with E bare evidence: evidence is not an
    /// expression, and the citing profile's way to cite it is
    /// `qualified(1, E)`. Only the message changes.
    fn bare_evidence_citation(&self, error: &str) -> Option<String> {
        let name = error.strip_prefix("unknown numeric identifier ")?;
        let is_evidence = self
            .symbols
            .get(name)
            .and_then(|id| self.graph.nodes.get(id))
            .is_some_and(|node| matches!(node, NodeKind::Evidence { .. }));
        is_evidence.then(|| {
            format!(
                "commit citing {name}: {name} is declared evidence, which is not an expression; cite it as qualified(1, {name})"
            )
        })
    }

    /// Citations are expressions, not claim/evidence/history names. Keep the
    /// expression validator's checks, but explain a failed numeric lookup in
    /// the citation's context. Other expression errors retain their diagnostic.
    fn validate_citation(
        &self,
        citation: &Expr,
        numeric: &HashSet<String>,
        predicate: &impl Fn(&str, &str) -> Result<(), String>,
    ) -> Result<(), String> {
        citation.validate(numeric, predicate).map(|_| ()).map_err(|error| {
            let Some(name) = error.strip_prefix("unknown numeric identifier ") else {
                return error;
            };
            let kind = if self.reading_streams.contains_key(name) {
                Some("reading stream")
            } else if self.decision_series.contains_key(name) {
                Some("decision series")
            } else if self.events.contains_key(name) {
                Some("event")
            } else if self.procedures.contains_key(name) {
                Some("procedure")
            } else {
                self.symbols.get(name).and_then(|id| self.graph.nodes.get(id)).map(|node| {
                    match node {
                        NodeKind::Claim { .. } => "claim",
                        NodeKind::Evidence { .. } => "evidence",
                        NodeKind::Caveat { .. } => "caveat",
                        NodeKind::Context { .. } => "context",
                        NodeKind::Commitment { .. } => "commitment",
                        NodeKind::Observation { .. } => "observation",
                    }
                })
            };
            match kind {
                Some(kind) => format!(
                    "{name} is a declared {kind}, not a value citation; cite a state, a history read such as latest(STREAM), or an evidence-bearing expression that the value or its conditions actually read"
                ),
                None => format!("unknown citation identifier {name}"),
            }
        })
    }

    /// Evaluate `because` citations and check that they cite only what the
    /// binding or state actually depended on. An explanation may leave
    /// dependencies out; it may never introduce one. Citations are read for
    /// their grounds, so citing a state cites what it is grounded on rather
    /// than every guard that ever touched it.
    ///
    /// Whether a citation holds depends on the session, not only on the text:
    /// a late caveat can make a declaration win for the first time on a clock
    /// tick, a renewal moves what an evidence name means, and a cited state
    /// can change apart from the value. So a citation that does not hold
    /// refuses the event it is reached on, classified, and the session goes
    /// on; the event is rolled back as for any failure.
    fn grounded_citation(
        &self,
        subject: &str,
        citations: &[Expr],
        lineage: &Provenance,
        parameters: &Parameters<'_>,
    ) -> Result<Provenance, DispatchFailure> {
        let mut cited = Provenance::default();
        for citation in citations {
            let value = self
                .evaluate_grounds(citation, parameters)
                .map_err(|error| error.context(format!("{subject} because")))?;
            cited.merge(&value.provenance)?;
        }
        let ungrounded = cited
            .evidence
            .difference(&lineage.evidence)
            .map(|name| format!("evidence {name}"))
            .chain(
                cited
                    .caveats
                    .difference(&lineage.caveats)
                    .map(|name| format!("caveat {name}")),
            )
            .collect::<Vec<_>>();
        if !ungrounded.is_empty() {
            return Err(DispatchFailure::rejected(
                RejectionOrigin::Evaluation,
                RejectionCode::UngroundedCitation,
                format!(
                    "{subject} cites {} that its value and conditions never read",
                    ungrounded.join(", ")
                ),
            ));
        }
        Ok(cited)
    }

    fn state_with_caveat(&self, name: &str, caveat: &str) -> Result<&StateCell, String> {
        let state = self
            .states
            .get(name)
            .ok_or_else(|| format!("unknown reactive state {name}"))?;
        self.require_kind(caveat, "caveat")?;
        Ok(state)
    }

    /// `occurrence(EVIDENCE, INDEX)` names renewable evidence, and
    /// `reading(STREAM, INDEX)` a reading stream: see
    /// spec/caveat-earlier-occurrence-0.1.md and
    /// spec/caveat-reading-index-0.1.md.
    fn require_renewable_occurrence(&self, evidence: &str) -> Result<(), String> {
        if self.renewals.contains_key(evidence)
            || self.reading_streams.contains_key(evidence)
            || self.reinstatable_evidence.contains(evidence)
        {
            Ok(())
        } else {
            Err(format!(
                "occurrence({evidence}, …) names renewable evidence; declare renewable {evidence} limit N"
            ))
        }
    }

    /// `occurrence(EVIDENCE, INDEX)` in an effect: renewable evidence and a
    /// numeric index.
    fn validate_occurrence(
        &self,
        evidence: &str,
        index: &Expr,
        numeric: &HashSet<String>,
        predicate: &impl Fn(&str, &str) -> Result<(), String>,
    ) -> Result<(), String> {
        self.require_renewable_occurrence(evidence)?;
        if index.validate(numeric, predicate)? != ValueType::Number {
            return Err(format!(
                "occurrence({evidence}, …) requires a numeric index"
            ));
        }
        Ok(())
    }

    /// `latest(NAME)` in `qualify` or `unqualify`: a reading stream or
    /// declared evidence. See spec/caveat-latest-0.1.md.
    fn require_latest(&self, name: &str) -> Result<(), String> {
        if self.reading_streams.contains_key(name) || self.require_kind(name, "evidence").is_ok() {
            Ok(())
        } else {
            Err(format!(
                "latest({name}) must name a reading stream or declared evidence"
            ))
        }
    }

    /// What `latest(NAME)` names now: a reading stream's current reading,
    /// none before its first sample, or the evidence's current occurrence.
    pub(super) fn latest_target(&self, name: &str) -> Option<String> {
        match self.reading_streams.get(name) {
            Some(stream) => stream.current.clone(),
            None => Some(self.occurrence(name).to_string()),
        }
    }

    /// A state declared `unset`, as `unset` and `is_set` name. See
    /// spec/caveat-unset-states-0.1.md.
    fn require_unset_state(&self, name: &str) -> Result<(), String> {
        match self.ranges.get(name) {
            Some(range) if range.unset => Ok(()),
            Some(_) => Err(format!(
                "{name} always has a value; declare it `state {name} unset;` to use unset/is_set"
            )),
            None => Err(format!("unset/is_set references undeclared state {name}")),
        }
    }

    fn require_kind(&self, name: &str, kind: &str) -> Result<(), String> {
        let node = self
            .symbols
            .get(name)
            .and_then(|id| self.graph.nodes.get(id));
        if matches!(
            (kind, node),
            ("evidence", Some(NodeKind::Evidence { .. }))
                | ("caveat", Some(NodeKind::Caveat { .. }))
                | ("claim", Some(NodeKind::Claim { .. }))
        ) {
            Ok(())
        } else {
            Err(format!("{name} must name a declared {kind}"))
        }
    }

    fn require_readings(&self, name: &str) -> Result<(), String> {
        if self.reading_streams.contains_key(name) {
            Ok(())
        } else {
            Err(format!("{name} must name a declared reading stream"))
        }
    }

    fn require_history(&self, name: &str) -> Result<(), String> {
        if self.reading_streams.contains_key(name) || self.decision_series.contains_key(name) {
            Ok(())
        } else {
            Err(format!(
                "{name} must name a declared reading or decision history"
            ))
        }
    }

    /// An index past the history's records, `latest` of a history with none
    /// yet, or a decision read with no numeric `using` value is a classified
    /// expression failure; see
    /// spec/caveat-dispatch-0.1.md.
    fn history_read(&self, name: &str, query: HistoryRead) -> Result<Tracked<f64>, EvalError> {
        if let HistoryRead::Outcome(index) = query {
            return self.outcome_read(name, index);
        }
        if query == HistoryRead::Grounds {
            return self.grounds_read(name);
        }
        if query == HistoryRead::Latest {
            if let Some(stream) = self.reading_streams.get(name) {
                if stream.occurrences.is_empty() {
                    return Err(EvalError::new(
                        EvalFailure::HistoryIndex,
                        format!("reading stream {name} has no reached sample"),
                    ));
                }
            } else if let Some(series) = self.decision_series.get(name) {
                let Some(current) = &series.current else {
                    return Err(EvalError::new(
                        EvalFailure::HistoryIndex,
                        format!("decision series {name} has no commitment"),
                    ));
                };
                if self.commitment_bases[current].value.is_none() {
                    return Err(EvalError::new(
                        EvalFailure::HistoryIndex,
                        format!("current decision {current} has no numeric using value"),
                    ));
                }
            }
            return self.latest(name);
        }
        // Counting records is a qualified observation of membership. Include
        // every reached record's basis and guards for leaving history unchanged.
        // Indexed reads retain the selected record plus current selection guards.
        if let Some(stream) = self.reading_streams.get(name) {
            let mut provenance = Provenance::default();
            self.inherit(&mut provenance, &stream.selection_qualifications)?;
            let live = &stream.occurrences[self.live_start(&stream.occurrences, |r| &r.id)..];
            let value = match query {
                HistoryRead::Count => {
                    provenance.merge_each(live.iter().map(|record| &record.provenance))?;
                    live.len() as f64
                }
                HistoryRead::At(index) => {
                    let record = live.get(index).ok_or_else(|| {
                        EvalError::new(
                            EvalFailure::HistoryIndex,
                            format!("history index {index} is out of range for {name}"),
                        )
                    })?;
                    provenance.merge(&record.provenance)?;
                    record.value
                }
                HistoryRead::Latest | HistoryRead::Outcome(_) | HistoryRead::Grounds => {
                    unreachable!()
                }
            };
            return Tracked::new(value, self.with_current_withdrawals(provenance)?);
        }
        if let Some(series) = self.decision_series.get(name) {
            let mut provenance = Provenance::default();
            self.inherit(&mut provenance, &series.selection_qualifications)?;
            let live = &series.revisions[self.live_start(&series.revisions, |r| &r.id)..];
            let value = match query {
                HistoryRead::Count => {
                    provenance.merge_each(
                        live.iter()
                            .map(|revision| &self.commitment_bases[&revision.id].provenance),
                    )?;
                    live.len() as f64
                }
                HistoryRead::At(index) => {
                    let revision = live.get(index).ok_or_else(|| {
                        EvalError::new(
                            EvalFailure::HistoryIndex,
                            format!("history index {index} is out of range for {name}"),
                        )
                    })?;
                    let basis = &self.commitment_bases[&revision.id];
                    provenance.merge(&basis.provenance)?;
                    basis.value.ok_or_else(|| {
                        EvalError::new(
                            EvalFailure::HistoryIndex,
                            format!("decision {} has no numeric using value", revision.id),
                        )
                    })?
                }
                HistoryRead::Latest | HistoryRead::Outcome(_) | HistoryRead::Grounds => {
                    unreachable!()
                }
            };
            return Tracked::new(value, self.with_current_withdrawals(provenance)?);
        }
        Err(format!("unknown history {name}").into())
    }

    /// `grounds_of(SERIES)`: the current revision's frozen `using` value, as
    /// `latest(SERIES)` reads it, on the revision's frozen grounds instead of
    /// its whole basis: what the commit rested on, without the predecessor's
    /// basis, the reopening's witness and the guards. The series' current
    /// head-selection dependencies and current withdrawals apply as for
    /// `latest`. See spec/caveat-grounds-of-0.1.md.
    fn grounds_read(&self, name: &str) -> Result<Tracked<f64>, EvalError> {
        let series = self
            .decision_series
            .get(name)
            .ok_or_else(|| format!("grounds_of names a decision series; {name} is not one"))?;
        let Some(current) = &series.current else {
            return Err(EvalError::new(
                EvalFailure::HistoryIndex,
                format!("decision series {name} has no commitment"),
            ));
        };
        let value = self.commitment_bases[current].value.ok_or_else(|| {
            EvalError::new(
                EvalFailure::HistoryIndex,
                format!("current decision {current} has no numeric using value"),
            )
        })?;
        let mut provenance = self.commitment_grounds[current].clone();
        self.inherit(&mut provenance, &series.selection_qualifications)?;
        Tracked::new(value, self.with_current_withdrawals(provenance)?)
    }

    /// The outcome of a series' current revision, or of revision K. A
    /// revision with none refuses the event as `evaluation/expression`, as
    /// `history_at` past a history's records does. See
    /// spec/caveat-outcomes-0.1.md.
    fn outcome_read(&self, name: &str, index: Option<usize>) -> Result<Tracked<f64>, EvalError> {
        let series = &self.decision_series[name];
        let (label, revision) = match index {
            None => (
                name.to_string(),
                series
                    .current
                    .as_ref()
                    .and_then(|current| series.revisions.iter().find(|held| held.id == *current)),
            ),
            Some(k) => (
                format!("revision({name}, {k})"),
                series
                    .revisions
                    .binary_search_by_key(&(k as u64), |held| held.ordinal)
                    .ok()
                    .map(|position| &series.revisions[position])
                    .filter(|held| !self.is_retired(&held.id)),
            ),
        };
        let Some(revision) = revision else {
            return Err(EvalError::new(
                EvalFailure::HistoryIndex,
                format!("outcome({label}): {name} has no such revision"),
            ));
        };
        let Some(outcome) = &revision.outcome else {
            return Err(EvalError::new(
                EvalFailure::HistoryIndex,
                format!("outcome({label}): {} has no outcome", revision.id),
            ));
        };
        Tracked::new(outcome.value, self.outcome_lineage(outcome)?)
    }

    /// An outcome's frozen lineage, with the caveats its evidence carries
    /// now, so that a later qualification or withdrawal reaches it.
    fn outcome_lineage(&self, outcome: &Outcome) -> Result<Provenance, EvalError> {
        let mut lineage = outcome.lineage.clone();
        for evidence in &outcome.because {
            lineage.merge(&self.qualify_core(evidence, &[])?)?;
        }
        self.with_current_withdrawals(lineage)
    }

    /// `resolved(SERIES)`, or `resolved` of a revision `SERIES@K`: true, on
    /// the outcome's lineage, when the revision has an outcome. See
    /// spec/caveat-outcomes-0.1.md.
    fn resolved_predicate(&self, name: &str) -> Result<Tracked<bool>, EvalError> {
        let (series, revision) = match self.decision_series.get(name) {
            Some(series) => (series, series.current.clone()),
            None => {
                let (series, _) = name
                    .rsplit_once('@')
                    .ok_or_else(|| format!("resolved received a malformed target {name}"))?;
                (&self.decision_series[series], Some(name.to_string()))
            }
        };
        let outcome = revision
            .and_then(|id| series.revisions.iter().find(|held| held.id == id))
            .filter(|held| !self.is_retired(&held.id))
            .and_then(|held| held.outcome.as_ref());
        match outcome {
            Some(outcome) => Tracked::new(true, self.outcome_lineage(outcome)?),
            None => {
                let mut provenance = Provenance::default();
                self.inherit(&mut provenance, &series.selection_qualifications)?;
                Tracked::new(false, provenance)
            }
        }
    }

    fn latest(&self, name: &str) -> Result<Tracked<f64>, EvalError> {
        if let Some(stream) = self.reading_streams.get(name) {
            let reading = stream
                .occurrences
                .last()
                .ok_or_else(|| format!("reading stream {name} has no reached sample"))?;
            return Tracked::new(
                reading.value,
                self.with_current_withdrawals({
                    let mut provenance = reading.provenance.clone();
                    self.inherit(&mut provenance, &stream.selection_qualifications)?;
                    provenance
                })?,
            );
        }
        if let Some(series) = self.decision_series.get(name) {
            let current = series
                .current
                .as_ref()
                .ok_or_else(|| format!("decision series {name} has no commitment"))?;
            let basis = &self.commitment_bases[current];
            let value = basis
                .value
                .ok_or_else(|| format!("current decision {current} has no numeric using value"))?;
            return Tracked::new(
                value,
                self.with_current_withdrawals({
                    let mut provenance = basis.provenance.clone();
                    self.inherit(&mut provenance, &series.selection_qualifications)?;
                    provenance
                })?,
            );
        }
        Err(format!("unknown history {name}").into())
    }

    /// A rule's route (spec/caveat-routed-work-0.1.md): the leading terms of
    /// its guard's route whose name is a parameter of the rule's event,
    /// which no state shadows, compared with a number or a constant, which no
    /// state or parameter of the event shadows. The route ends at the first
    /// other term, and at a `true` unless `true_in_route` is 1.5.0's reading.
    /// Every name here reads a plain value, so a term the payload makes false
    /// makes the guard false with no dependency.
    fn compile_route(
        &self,
        rule: &Rule,
        steps: &mut HashMap<String, usize>,
        true_in_route: TrueInRoute,
    ) -> Route {
        let steps = 1 + self.skipped_steps(&rule.effect, steps);
        let Some(parameters) = self.events.get(&rule.event) else {
            return Route {
                terms: Vec::new(),
                steps,
                body: RouteBody::Expr {
                    expr: rule.condition.clone(),
                    stripped_nodes: 0,
                },
            };
        };
        let place_of = |name: &str| {
            parameters
                .iter()
                .position(|parameter| parameter.name == name)
        };
        let accept = |name: &str, value: &reactive_expr::RouteValue| {
            if self.states.contains_key(name) {
                return None;
            }
            let place = place_of(name)?;
            let value = match value {
                reactive_expr::RouteValue::Number(value) => *value,
                reactive_expr::RouteValue::Name(constant) => {
                    if self.states.contains_key(constant) || place_of(constant).is_some() {
                        return None;
                    }
                    *self.constants.get(constant)?
                }
            };
            Some((place, value))
        };
        let (terms, remainder, stripped_nodes) =
            rule.condition.compile_route_expr(&accept, true_in_route);
        let body = match remainder {
            None => RouteBody::AlwaysTrue,
            Some(expr) => RouteBody::Expr {
                expr,
                stripped_nodes,
            },
        };
        Route { terms, steps, body }
    }

    /// The steps `retain_skipped_effect` spends below a skipped effect: none,
    /// or through a call one for each step of its procedure and the steps
    /// below that step. Load has refused cycles and procedures past the work
    /// limit (`procedure_cost`), so this ends and stays small.
    fn skipped_steps(&self, effect: &Effect, steps: &mut HashMap<String, usize>) -> usize {
        let Effect::Call { name, .. } = effect else {
            return 0;
        };
        if let Some(&known) = steps.get(name) {
            return known;
        }
        let total = self.procedures[name]
            .body
            .iter()
            .map(|step| 1 + self.skipped_steps(&step.effect, steps))
            .sum();
        steps.insert(name.clone(), total);
        total
    }

    /// The payload's value for each of `event`'s declared parameters, in the
    /// order they are declared: the places a compiled route reads.
    fn declared_values(&self, event: &str, payload: &BTreeMap<String, f64>) -> Vec<Option<f64>> {
        self.events
            .get(event)
            .into_iter()
            .flatten()
            .map(|parameter| payload.get(&parameter.name).copied())
            .collect()
    }

    /// Debug builds: counting a routed-elsewhere rule's steps at once leaves
    /// the budget as skipping it step by step does. While the withdrawal
    /// collector is inactive, the step-by-step skip of a guard that rests on
    /// nothing changes nothing but the budget: an active collector would read
    /// the effect, and a write here would be kept in this build and left out in
    /// release.
    #[cfg(debug_assertions)]
    fn check_counted_skip(&mut self, effect: &Effect, budget: &ExecutionBudget, remaining: usize) {
        let mut general = ExecutionBudget {
            remaining: budget.remaining,
            depth: budget.depth,
        };
        let collector = self.collector.clone();
        // Held, so that a write below copies what it writes and shows as a
        // new pointer: everything a skipped effect can write.
        let held = (
            Arc::clone(&self.predicate_qualifications),
            Arc::clone(&self.reading_streams),
            Arc::clone(&self.decision_series),
            Arc::clone(&self.states.cells),
        );
        let result = if self.skips_other_routes {
            self.retain_routed_elsewhere(effect, &mut general)
        } else {
            general.spend().and_then(|()| {
                self.retain_skipped_effect(effect, &Provenance::default(), &mut general)
            })
        };
        assert!(
            result.is_ok(),
            "a skip counted at once fails step by step: {result:?}"
        );
        assert_eq!(
            (general.remaining, general.depth),
            (remaining, budget.depth),
            "a skip counted at once counts differently"
        );
        assert!(
            self.collector == collector,
            "a skip counted at once leaves out what the collector reads"
        );
        assert!(
            Arc::ptr_eq(&held.0, &self.predicate_qualifications)
                && Arc::ptr_eq(&held.1, &self.reading_streams)
                && Arc::ptr_eq(&held.2, &self.decision_series)
                && Arc::ptr_eq(&held.3, &self.states.cells),
            "a skip counted at once leaves out what skipping step by step writes"
        );
    }

    /// What `retain_skipped_effect` does for a guard that rests on nothing,
    /// without counting work: under `work skips other routes;`, a rule the
    /// payload routes elsewhere costs no step (spec/caveat-routed-work-0.1.md). Only an active withdrawal collector
    /// reads a skipped effect, and through a call, each step of its
    /// procedure; otherwise nothing is kept. A program whose calls nest too
    /// deeply does not load, so the depth guard can only hold here.
    fn retain_routed_elsewhere(
        &mut self,
        effect: &Effect,
        budget: &mut ExecutionBudget,
    ) -> Result<(), DispatchFailure> {
        if !self.collector.is_active() {
            return Ok(());
        }
        self.collector_effect(effect);
        if let Effect::Call { name, .. } = effect {
            budget.enter()?;
            let procedures = Arc::clone(&self.procedures);
            for step in &procedures[name].body {
                self.retain_routed_elsewhere(&step.effect, budget)?;
            }
            budget.depth -= 1;
        }
        Ok(())
    }

    fn retain_skipped_effect(
        &mut self,
        effect: &Effect,
        guard: &Provenance,
        budget: &mut ExecutionBudget,
    ) -> Result<(), DispatchFailure> {
        self.collector_effect(effect);
        if let Effect::Call { name, .. } = effect {
            budget.enter()?;
            let procedures = Arc::clone(&self.procedures);
            for step in &procedures[name].body {
                budget.spend()?;
                self.retain_skipped_effect(&step.effect, guard, budget)?;
            }
            budget.depth -= 1;
            return Ok(());
        }
        if guard.is_empty() {
            return Ok(());
        }
        // `withdraw every` could have withdrawn each occurrence it lists.
        if let Effect::Withdraw {
            target: EvidenceSelector::Every(name),
            ..
        } = effect
        {
            let mut guard = guard.clone();
            self.freeze_observation(&mut guard);
            for occurrence in self.every_occurrence(name)? {
                self.merge_predicate_record(WITHDRAWN, occurrence, &guard)?;
            }
            return Ok(());
        }
        let target = match effect {
            Effect::Set { name, .. } => {
                let slot = self.states.slot(name).expect("validated state");
                let cell = self.states.get(name).expect("validated state");
                // A state with no value carries no lineage: it stays as the
                // program loaded it (spec/caveat-unset-states-0.1.md).
                if cell.unset {
                    return Ok(());
                }
                // A guard already in the lineage changes nothing; writing it
                // anyway would copy the shared cell. The whole guard counts:
                // its markers, inherited names and kept caveats, and its
                // reads of names the lineage holds only as inherited (D048).
                // The first test is `merged`'s answer when none of those is
                // there, without copying the lineage to find it.
                let current = &cell.value.provenance;
                if guard.departed.is_empty()
                    && guard.inherited.is_empty()
                    && guard.kept.is_empty()
                    && current.inherited.is_empty()
                    && guard.evidence.is_subset(&current.evidence)
                    && guard.caveats.is_subset(&current.caveats)
                {
                    return Ok(());
                }
                if let Some(merged) = current.merged(guard)? {
                    self.states.cell_mut(slot).value.provenance = merged;
                }
                return Ok(());
            }
            // A guard the selection already holds writes nothing, so the
            // shared map is not copied.
            Effect::Sample { stream, .. } => {
                let guard = self.frozen(guard).into_owned();
                let merged = self.reading_streams[stream]
                    .selection_qualifications
                    .merged(&guard)?;
                if let Some(merged) = merged {
                    Self::stream_mut(&mut self.reading_streams, stream).selection_qualifications =
                        merged;
                }
                return Ok(());
            }
            Effect::Commit { action, .. } if self.decision_series.contains_key(action) => {
                let guard = self.frozen(guard).into_owned();
                let merged = self.decision_series[action]
                    .selection_qualifications
                    .merged(&guard)?;
                if let Some(merged) = merged {
                    self.decision_series
                        .get_mut(action)
                        .unwrap()
                        .selection_qualifications = merged;
                }
                return Ok(());
            }
            Effect::Reveal { evidence, .. }
            | Effect::Observe { evidence }
            | Effect::Renew { evidence } => {
                Some(("observed", self.occurrence(evidence).to_string()))
            }
            Effect::Withdraw { target, .. } => self
                .withdrawal_target(target)
                .map(|occurrence| (WITHDRAWN, occurrence)),
            Effect::Reinstate { evidence, .. } => Some((
                reactive_expr::REINSTATED,
                self.occurrence(evidence).to_string(),
            )),
            Effect::Examine { caveat, .. } => Some(("examined", caveat.clone())),
            Effect::Commit { action, .. } => Some(("committed", action.clone())),
            Effect::Reopen { action, .. } => {
                let current = self
                    .decision_series
                    .get(action)
                    .and_then(|series| series.current.as_ref())
                    .unwrap_or(action);
                Some(("reopened", current.clone()))
            }
            _ => None,
        };
        if let Some((kind, name)) = target {
            let mut guard = guard.clone();
            self.freeze_observation(&mut guard);
            self.merge_predicate_record(kind, name, &guard)?;
        }
        Ok(())
    }

    /// Adds `guard` to the record of what the predicate `kind` over `name`
    /// rests on. A record that already holds all of it is left as it is, so
    /// the shared map is not copied to write the same record back.
    fn merge_predicate_record(
        &mut self,
        kind: &str,
        name: String,
        guard: &Provenance,
    ) -> Result<(), EvalError> {
        let record = self
            .predicate_qualifications
            .get(kind)
            .and_then(|targets| targets.get(&name));
        let Some(record) = record else {
            return Arc::make_mut(&mut self.predicate_qualifications)
                .entry(kind.into())
                .or_default()
                .entry(name)
                .or_default()
                .merge(guard);
        };
        if let Some(merged) = record.merged(guard)? {
            *Arc::make_mut(&mut self.predicate_qualifications)
                .get_mut(kind)
                .and_then(|targets| targets.get_mut(&name))
                .expect("found above") = merged;
        }
        Ok(())
    }

    /// Adds `guard` to `records`' record for `name`, as `merge_predicate_record`
    /// does for a predicate's.
    fn merge_record(
        records: &mut NamedRecords<Provenance>,
        name: &str,
        guard: &Provenance,
    ) -> Result<(), EvalError> {
        let Some(record) = records.get(name) else {
            // The record is there, empty, before the merge that may fail.
            records.insert(name.to_string(), Provenance::default());
            return records.get_mut(name).expect("just added").merge(guard);
        };
        if let Some(merged) = record.merged(guard)? {
            let replaced = records.replace(name, merged);
            assert!(replaced, "found above");
        }
        Ok(())
    }

    /// The stream `name`, to write: copies only the path to this stream in
    /// the persistent map and the stream itself if another session shares it.
    fn stream_mut<'a>(
        streams: &'a mut NamedRecords<ReadingStream>,
        name: &str,
    ) -> &'a mut ReadingStream {
        streams.get_mut(name).expect("validated stream")
    }

    /// Writes each of `merged` over its record in `records`, copying a
    /// shared map only when there is something to write, and no record that
    /// is written over.
    fn replace_records(records: &mut NamedRecords<Provenance>, merged: Vec<(String, Provenance)>) {
        for (name, lineage) in merged {
            let replaced = records.replace(&name, lineage);
            assert!(replaced, "listed above");
        }
    }

    pub fn dispatch_json(
        &mut self,
        event: &str,
        payload_json: &str,
    ) -> Result<ReactiveSnapshot, String> {
        let (payload, new_identifiers) = self
            .resolve_payload(event, payload_json)
            .map_err(|error| error.to_string())?;
        self.apply_classified(event, &payload, new_identifiers, None)
            .map_err(|error| error.to_string())?;
        Ok(self.snapshot())
    }

    /// Dispatch through the same transaction as the legacy API, preserving
    /// classified refusals as values. Unclassified errors are fatal: callers
    /// must discard the session on Err or an escaped panic/trap.
    pub fn dispatch_outcome_json(
        &mut self,
        event: &str,
        payload_json: &str,
    ) -> Result<DispatchOutcome, DispatchFatal> {
        self.dispatch_outcome_as_json(event, payload_json, None)
    }

    /// `dispatch_outcome_json` for an event the host says `agent` sent. See
    /// spec/caveat-agents-0.1.md. `None` is `dispatch_outcome_json`.
    pub fn dispatch_outcome_as_json(
        &mut self,
        event: &str,
        payload_json: &str,
        agent: Option<&str>,
    ) -> Result<DispatchOutcome, DispatchFatal> {
        match self.dispatch_classified(event, payload_json, agent) {
            Ok(()) => Ok(DispatchOutcome::accepted(self.snapshot())),
            Err(failure) => failure.outcome(),
        }
    }

    /// `dispatch_outcome_json` with the view after an accepted event in place
    /// of the snapshot, which is not built. The same transaction; a refusal
    /// or fatal error is exactly the one `dispatch_outcome_json` returns.
    pub fn dispatch_view_outcome_json(
        &mut self,
        event: &str,
        payload_json: &str,
    ) -> Result<DispatchViewOutcome<'_>, DispatchFatal> {
        self.dispatch_view_outcome_as_json(event, payload_json, None)
    }

    /// `dispatch_view_outcome_json` for an event the host says `agent` sent.
    pub fn dispatch_view_outcome_as_json(
        &mut self,
        event: &str,
        payload_json: &str,
        agent: Option<&str>,
    ) -> Result<DispatchViewOutcome<'_>, DispatchFatal> {
        match self.dispatch_classified(event, payload_json, agent) {
            Ok(()) => Ok(DispatchViewOutcome::accepted(self.view())),
            Err(failure) => failure.view_outcome(),
        }
    }

    /// `dispatch_view_outcome_json` with only the selected view fields. The
    /// same transaction and the same refusals; the records a field needs are
    /// built only when it is selected.
    pub fn dispatch_view_fields_outcome_json(
        &mut self,
        event: &str,
        payload_json: &str,
        fields: ViewFields,
    ) -> Result<DispatchViewOutcome<'_, ReactiveViewSelection<'_>>, DispatchFatal> {
        self.dispatch_view_fields_outcome_as_json(event, payload_json, fields, None)
    }

    /// `dispatch_view_fields_outcome_json` for an event the host says `agent` sent.
    pub fn dispatch_view_fields_outcome_as_json(
        &mut self,
        event: &str,
        payload_json: &str,
        fields: ViewFields,
        agent: Option<&str>,
    ) -> Result<DispatchViewOutcome<'_, ReactiveViewSelection<'_>>, DispatchFatal> {
        match self.dispatch_classified(event, payload_json, agent) {
            Ok(()) => Ok(DispatchViewOutcome::accepted(self.view_fields(fields))),
            Err(failure) => failure.view_outcome(),
        }
    }

    /// The transaction both outcome entry points run: resolve the payload,
    /// then apply the event. A failure leaves the session as it was.
    fn dispatch_classified(
        &mut self,
        event: &str,
        payload_json: &str,
        agent: Option<&str>,
    ) -> Result<(), DispatchFailure> {
        if let Some((values, len)) = self.try_resolve_payload_slots(event, payload_json) {
            return self.apply_classified_slots(event, &values[..len], agent);
        }
        let (payload, new_identifiers) = self.resolve_payload(event, payload_json)?;
        self.apply_classified(event, &payload, new_identifiers, agent)
    }

    /// Fast single-pass payload parser for declared events with at most 8
    /// non-identifier parameters: writes values straight into declared-order
    /// slots with zero `BTreeMap` or parameter-name allocations. Returns `None`
    /// on any error, unknown/missing/duplicate parameter, or identifier
    /// parameter so the general path reports the exact canonical diagnostic.
    fn try_resolve_payload_slots(
        &self,
        event: &str,
        payload_json: &str,
    ) -> Option<([f64; 8], usize)> {
        let signature = self.events.get(event)?;
        if signature.len() > 8
            || signature
                .iter()
                .any(|p| matches!(p.domain, ParameterDomain::Identifier { .. }))
        {
            return None;
        }
        let mut slots = [0.0f64; 8];
        let mut present = 0u8;
        let mut deserializer = serde_json::Deserializer::from_str(payload_json);
        let seed = SlotPayloadSeed {
            signature,
            slots: &mut slots,
            present: &mut present,
        };
        use serde::de::DeserializeSeed;
        seed.deserialize(&mut deserializer).ok()?;
        deserializer.end().ok()?;
        let expected_mask = if signature.len() == 8 {
            u8::MAX
        } else {
            (1u8 << signature.len()) - 1
        };
        (present == expected_mask).then_some((slots, signature.len()))
    }

    /// Positional-slot variant of `apply_classified`, skipping `BTreeMap`
    /// lookups and key validation already proven by `try_resolve_payload_slots`.
    fn apply_classified_slots(
        &mut self,
        event: &str,
        values: &[f64],
        agent: Option<&str>,
    ) -> Result<(), DispatchFailure> {
        #[cfg(all(feature = "event-phase-profile", not(target_arch = "wasm32")))]
        let mut profile = event_profile::Scope::enter(EventPhase::TransactionPreparation);
        self.check_agent(event, agent)?;
        let events = Arc::clone(&self.events);
        let signature = &events[event];
        for (parameter, &value) in signature.iter().zip(values) {
            check_range(
                &parameter.name,
                value,
                parameter.min.value(),
                parameter.max.value(),
            )
            .map_err(|message| {
                DispatchFailure::rejected(
                    RejectionOrigin::Input,
                    RejectionCode::BoundExceeded,
                    message,
                )
            })?;
            if !parameter.domain.is_numeric() && value.fract() != 0.0 {
                return Err(DispatchFailure::rejected(
                    RejectionOrigin::Input,
                    RejectionCode::PayloadInvalid,
                    format!(
                        "event {event} parameter {} takes a whole number from 1 to {} or a member's name, not {value}",
                        parameter.name,
                        parameter.max.value()
                    ),
                ));
            }
        }
        if self.integer_clock() && self.time_event.as_deref() == Some(event) {
            let dt = signature
                .iter()
                .position(|p| p.name == "dt")
                .map_or(0.0, |i| values[i]);
            if dt.fract() != 0.0 {
                return Err(DispatchFailure::rejected(
                    RejectionOrigin::Input,
                    RejectionCode::PayloadInvalid,
                    format!(
                        "event {event} parameter dt takes a whole number of clock units, not {dt}"
                    ),
                ));
            }
        }
        let shown = self.take_shown();
        let last_binding_groups = std::mem::take(&mut self.last_binding_groups);
        let last_grounds_written = self.last_grounds_written.take();
        let last_series_written = self.last_series_written.take();
        let prev_effects = std::mem::take(&mut self.effects);
        let prev_cues = std::mem::take(&mut self.cues);
        let prev_cue_qualifications = std::mem::take(&mut self.cue_qualifications);
        let prev_last_event = self.last_event.take();
        let prev_last_agent = self.last_agent.take();
        let archive = std::mem::take(&mut self.archive);
        let collector_active = self.collector.is_active();
        let mut next = if collector_active {
            let mut collector = std::mem::take(&mut self.collector);
            collector.begin();
            let mut next = self.clone();
            next.collector = collector;
            next
        } else {
            self.clone()
        };
        self.archive = archive;
        next.put_shown(shown);
        next.last_agent = agent.map(str::to_string);
        match next.run_event_with(
            self,
            event,
            Parameters::Slots { signature, values },
            Some(values),
            None,
        ) {
            Ok(()) => {
                #[cfg(all(feature = "event-phase-profile", not(target_arch = "wasm32")))]
                profile.switch(EventPhase::CommitCleanup);
                if collector_active {
                    next.collector.commit();
                }
                let mut archive = std::mem::take(&mut self.archive);
                archive.append(&mut next.archive);
                *self = next;
                self.archive = archive;
                if agent.is_some() {
                    self.replay = None;
                } else {
                    self.record_replay_slots(event, values);
                }
                Ok(())
            }
            Err(error) => {
                #[cfg(all(feature = "event-phase-profile", not(target_arch = "wasm32")))]
                profile.switch(EventPhase::RollbackCleanup);
                self.put_shown(next.take_shown());
                self.last_binding_groups = last_binding_groups;
                self.last_grounds_written = last_grounds_written;
                self.last_series_written = last_series_written;
                self.effects = prev_effects;
                self.cues = prev_cues;
                self.cue_qualifications = prev_cue_qualifications;
                self.last_event = prev_last_event;
                self.last_agent = prev_last_agent;
                if collector_active {
                    std::mem::swap(&mut self.collector, &mut next.collector);
                    self.collector.rollback();
                }
                Err(error)
            }
        }
    }

    /// Parse a JSON payload and turn each typed parameter's name into its
    /// position. Numeric parameters take numbers; typed parameters take the
    /// name of an entity or member, or its position as a number; identifier
    /// parameters take text only, and become handles. Bounds and the exact
    /// parameter set are checked by `apply` as for any payload.
    ///
    /// Also returns the identifiers the session does not hold yet, in the
    /// order the event declares its parameters. Their handles follow the
    /// session's; `apply_classified` adds them inside the event's transaction.
    fn resolve_payload(
        &self,
        event: &str,
        payload_json: &str,
    ) -> Result<(BTreeMap<String, f64>, Vec<String>), DispatchFailure> {
        let signature = self.events.get(event).map(Vec::as_slice);
        let payload_invalid = |message: String| {
            DispatchFailure::rejected(
                RejectionOrigin::Input,
                RejectionCode::PayloadInvalid,
                message,
            )
        };
        let mut resolved = BTreeMap::new();
        let mut texts = BTreeMap::new();
        let mut first_domain_error: Option<(String, String)> = None;
        let mut deserializer = serde_json::Deserializer::from_str(payload_json);
        let seed = PayloadSeed {
            event,
            signature,
            resolved: &mut resolved,
            texts: &mut texts,
            first_domain_error: &mut first_domain_error,
        };
        use serde::de::DeserializeSeed;
        seed.deserialize(&mut deserializer)
            .map_err(|error| payload_invalid(format!("invalid event payload: {error}")))?;
        deserializer
            .end()
            .map_err(|error| payload_invalid(format!("invalid event payload: {error}")))?;
        if let Some((_, message)) = first_domain_error {
            return Err(payload_invalid(message));
        }
        let mut new_identifiers: Vec<String> = Vec::new();
        if !texts.is_empty() {
            for parameter in signature.into_iter().flatten() {
                let Some(text) = texts.remove(&parameter.name) else {
                    continue;
                };
                let handle = match self.identifiers.handle(&text) {
                    Some(handle) => handle,
                    None => match new_identifiers.iter().position(|new| *new == text) {
                        Some(index) => self.identifiers.len() + index + 1,
                        None => {
                            new_identifiers.push(text);
                            self.identifiers.len() + new_identifiers.len()
                        }
                    },
                };
                resolved.insert(parameter.name.clone(), handle as f64);
            }
        }
        Ok((resolved, new_identifiers))
    }

    /// Run one event as a transaction. Any failure leaves the session as it was.
    /// An identifier parameter takes the handle of an identifier the session
    /// already holds: numbers cannot name a new one.
    pub fn apply(&mut self, event: &str, parameters: &BTreeMap<String, f64>) -> Result<(), String> {
        #[cfg(all(feature = "event-phase-profile", not(target_arch = "wasm32")))]
        let _profile = event_profile::Scope::enter(EventPhase::ApplyWrapper);
        self.apply_classified(event, parameters, Vec::new(), None)
            .map_err(|error| error.to_string())
    }

    /// `new_identifiers` are texts the session does not hold, whose handles
    /// follow its own; the event adds them only if it succeeds.
    fn apply_classified(
        &mut self,
        event: &str,
        parameters: &BTreeMap<String, f64>,
        new_identifiers: Vec<String>,
        agent: Option<&str>,
    ) -> Result<(), DispatchFailure> {
        // Declared before staged state: its guard outlives implicit rollback
        // destruction, while successful assignment drops the old state in place.
        #[cfg(all(feature = "event-phase-profile", not(target_arch = "wasm32")))]
        let mut profile = event_profile::Scope::enter(EventPhase::TransactionPreparation);
        let signature = self.events.get(event).ok_or_else(|| {
            DispatchFailure::rejected(
                RejectionOrigin::Input,
                RejectionCode::UnknownEvent,
                format!(
                    "undeclared event {event}{}",
                    crate::load_diagnostics::suggestion(
                        event,
                        self.events.keys().map(String::as_str)
                    )
                ),
            )
        })?;
        self.check_agent(event, agent)?;
        if signature.len() != parameters.len()
            || parameters
                .keys()
                .any(|name| !signature.iter().any(|parameter| &parameter.name == name))
        {
            return Err(DispatchFailure::rejected(
                RejectionOrigin::Input,
                RejectionCode::PayloadInvalid,
                format!(
                    "event {event} requires exactly its declared parameters{}",
                    parameter_difference(signature, parameters)
                ),
            ));
        }
        let handles = self.identifiers.len() + new_identifiers.len();
        for parameter in signature {
            let value = parameters
                .get(&parameter.name)
                .ok_or_else(|| format!("missing event parameter {}", parameter.name))?;
            if let ParameterDomain::Identifier { .. } = parameter.domain {
                if value.fract() != 0.0 || *value < 1.0 || *value > handles as f64 {
                    return Err(DispatchFailure::rejected(
                        RejectionOrigin::Input,
                        RejectionCode::PayloadInvalid,
                        format!(
                            "event {event} parameter {} is not the handle of an identifier",
                            parameter.name
                        ),
                    ));
                }
                continue;
            }
            check_range(
                &parameter.name,
                *value,
                parameter.min.value(),
                parameter.max.value(),
            )
            .map_err(|message| {
                DispatchFailure::rejected(
                    RejectionOrigin::Input,
                    RejectionCode::BoundExceeded,
                    message,
                )
            })?;
            // A typed parameter's number is a member's position, so it must be
            // whole: a fraction inside the range names no member. The range
            // check above runs first, so an isolated out-of-range value keeps
            // its code. Exact, on the parsed number; no rounding.
            if !parameter.domain.is_numeric() && value.fract() != 0.0 {
                return Err(DispatchFailure::rejected(
                    RejectionOrigin::Input,
                    RejectionCode::PayloadInvalid,
                    format!(
                        "event {event} parameter {} takes a whole number from 1 to {} or a member's name, not {value}",
                        parameter.name,
                        parameter.max.value()
                    ),
                ));
            }
        }
        // An integer clock's dt counts whole units: a fraction inside the
        // range is malformed input. The range check above runs first, so an
        // out-of-range value keeps its code.
        if self.integer_clock() && self.time_event.as_deref() == Some(event) {
            let dt = parameters.get("dt").copied().unwrap_or(0.0);
            if dt.fract() != 0.0 {
                return Err(DispatchFailure::rejected(
                    RejectionOrigin::Input,
                    RejectionCode::PayloadInvalid,
                    format!(
                        "event {event} parameter dt takes a whole number of clock units, not {dt}"
                    ),
                ));
            }
        }
        // The shown bindings move into the transaction rather than being
        // copied: rules never read them, and evaluation writes them only after
        // it has succeeded, so a failed event hands them back untouched. A
        // windowed program's withdrawal collector moves in the same way, below.
        // Neither comes back if the event unwinds instead of failing: this
        // session is then left without its shown bindings and with an empty
        // collector, so a host must discard it, as after any panic.
        if !self.identifiers.has_room_for(&new_identifiers) {
            return Err(DispatchFailure::rejected(
                RejectionOrigin::Limit,
                RejectionCode::IdentifierLimit,
                format!(
                    "event {event} would hold more identifiers than the limit {} or 1 MiB of text",
                    self.identifiers.limit()
                ),
            ));
        }
        let shown = self.take_shown();
        let last_binding_groups = std::mem::take(&mut self.last_binding_groups);
        let last_grounds_written = self.last_grounds_written.take();
        let last_series_written = self.last_series_written.take();
        // Transient per-event outputs are replaced by `run_event` on every
        // accepted event; moving them out avoids cloning and immediately
        // dropping them inside the transaction, while rollback restores them.
        let prev_effects = std::mem::take(&mut self.effects);
        let prev_cues = std::mem::take(&mut self.cues);
        let prev_cue_qualifications = std::mem::take(&mut self.cue_qualifications);
        let prev_last_event = self.last_event.take();
        let prev_last_agent = self.last_agent.take();
        // The archive stays out of the transaction's copy: the event appends
        // to an empty one, kept only if it succeeds.
        let archive = std::mem::take(&mut self.archive);
        // An active withdrawal collector moves into the transaction rather than
        // being copied: it writes its indexes in place and logs what undoes
        // each write, so a refused event hands back exactly what it held. This
        // session keeps an empty collector meanwhile; if `run_event` unwinds,
        // that is all it keeps (see the shown bindings above). While inactive
        // the copy shares the empty indexes; if `next` activates lazily it
        // installs fresh indexes, so a refusal simply drops `next`.
        let collector_active = self.collector.is_active();
        let mut next = if collector_active {
            let mut collector = std::mem::take(&mut self.collector);
            collector.begin();
            let mut next = self.clone();
            next.collector = collector;
            next
        } else {
            self.clone()
        };
        self.archive = archive;
        next.put_shown(shown);
        if !new_identifiers.is_empty() {
            let identifiers = Arc::make_mut(&mut next.identifiers);
            for text in new_identifiers {
                identifiers.push(text);
            }
        }
        next.last_agent = agent.map(str::to_string);
        match next.run_event_with(
            self,
            event,
            Parameters::Payload(parameters),
            None,
            Some(parameters),
        ) {
            Ok(()) => {
                #[cfg(all(feature = "event-phase-profile", not(target_arch = "wasm32")))]
                profile.switch(EventPhase::CommitCleanup);
                if collector_active {
                    next.collector.commit();
                }
                let mut archive = std::mem::take(&mut self.archive);
                archive.append(&mut next.archive);
                *self = next;
                self.archive = archive;
                if agent.is_some() {
                    // A replay save names no agent: spec/caveat-agents-0.1.md.
                    self.replay = None;
                } else {
                    self.record_replay(event, parameters);
                }
                Ok(())
            }
            Err(error) => {
                #[cfg(all(feature = "event-phase-profile", not(target_arch = "wasm32")))]
                profile.switch(EventPhase::RollbackCleanup);
                self.put_shown(next.take_shown());
                self.last_binding_groups = last_binding_groups;
                self.last_grounds_written = last_grounds_written;
                self.last_series_written = last_series_written;
                self.effects = prev_effects;
                self.cues = prev_cues;
                self.cue_qualifications = prev_cue_qualifications;
                self.last_event = prev_last_event;
                self.last_agent = prev_last_agent;
                if collector_active {
                    std::mem::swap(&mut self.collector, &mut next.collector);
                    self.collector.rollback();
                }
                Err(error)
            }
        }
    }

    /// Whether the host may say `agent` sent `event`: an agent must be one
    /// the program declares, and an event some agent `sends` takes only those
    /// agents. See spec/caveat-agents-0.1.md.
    fn check_agent(&self, event: &str, agent: Option<&str>) -> Result<(), DispatchFailure> {
        let wrong = |message: String| {
            DispatchFailure::rejected(RejectionOrigin::Input, RejectionCode::WrongAgent, message)
        };
        if let Some(agent) = agent {
            if !self.agents.contains_key(agent) {
                return Err(wrong(if self.agents.is_empty() {
                    format!(
                        "this program declares no agents, so it cannot take an event from {agent}"
                    )
                } else {
                    format!("undeclared agent {agent}")
                }));
            }
        }
        if let Some(senders) = self.senders.get(event) {
            let listed = senders
                .iter()
                .map(String::as_str)
                .collect::<Vec<_>>()
                .join(", ");
            match agent {
                None => {
                    return Err(wrong(format!(
                        "event {event} is sent only by {listed}; say which agent sent it"
                    )))
                }
                Some(agent) if !senders.contains(agent) => {
                    return Err(wrong(format!(
                        "event {event} is sent only by {listed}, not {agent}"
                    )))
                }
                Some(_) => {}
            }
        }
        Ok(())
    }

    /// The body of `apply`, run on the transaction's copy: `old` is the
    /// session as it was before the event.
    #[cfg(test)]
    fn run_event(
        &mut self,
        old: &Self,
        event: &str,
        payload: &BTreeMap<String, f64>,
    ) -> Result<(), DispatchFailure> {
        self.run_event_with(
            old,
            event,
            Parameters::Payload(payload),
            None,
            Some(payload),
        )
    }

    fn run_event_with(
        &mut self,
        old: &Self,
        event: &str,
        parameters: Parameters<'_>,
        declared_slots: Option<&[f64]>,
        payload_map: Option<&BTreeMap<String, f64>>,
    ) -> Result<(), DispatchFailure> {
        #[cfg(all(feature = "event-phase-profile", not(target_arch = "wasm32")))]
        let mut profile = event_profile::Scope::enter(EventPhase::Evaluation);
        // What the event reads again before it writes is read once.
        let _reads = reads::Scope::open(self);
        self.collector_begin();
        let has_bindings = !self.binding_groups.is_empty();
        // Before anything the event writes: a clock event's due
        // qualifications below write observation and examination records.
        // Only `Changes`'s graph check reads the write logs, so a program with
        // no bindings (or none that read the graph) skips opening them.
        if self.bindings_read_graph {
            self.begin_write_log();
        } else {
            self.commitment_grounds.begin_touched();
            self.decision_series.begin_touched();
        }
        self.effects.clear();
        self.cues.clear();
        self.cue_qualifications.clear();
        self.sequence = self
            .sequence
            .checked_add(1)
            .ok_or("reactive event sequence exhausted")?;
        self.last_event = Some(event.into());
        if self.time_event.as_deref() == Some(event) {
            let dt = match (&parameters, payload_map) {
                (Parameters::Slots { signature, values }, _) => signature
                    .iter()
                    .position(|p| p.name == "dt")
                    .map_or(0.0, |i| values[i]),
                (_, Some(payload)) => payload.get("dt").copied().unwrap_or(0.0),
                _ => 0.0,
            };
            self.elapsed += dt;
            // Unreachable through declared bounds and restore; refused anyway.
            if !self.elapsed.is_finite() {
                return Err(DispatchFailure::rejected(
                    RejectionOrigin::Evaluation,
                    RejectionCode::BoundExceeded,
                    "elapsed time must remain a finite number",
                ));
            }
            if self.integer_clock() && !whole_clock_reading(self.elapsed) {
                return Err(DispatchFailure::rejected(
                    RejectionOrigin::Evaluation,
                    RejectionCode::BoundExceeded,
                    format!(
                        "an integer clock must stay within -{MAX_INTEGER_CLOCK}..{MAX_INTEGER_CLOCK}"
                    ),
                ));
            }
            self.apply_due_qualifications()?;
        }
        let mut budget = ExecutionBudget {
            remaining: MAX_EVENT_STEPS,
            depth: 0,
        };
        let rules = Arc::clone(&self.rules);
        let indexes = Arc::clone(&self.rules_by_event);
        let routes = Arc::clone(&self.rule_routes);
        let windowed = self.windowed();
        let collector_active = self.collector.is_active();
        // The payload's value for each of the event's declared parameters, by
        // its place, read once for every route when not already supplied as
        // positional slots.
        let mut declared_inline = [None; 8];
        let mut declared_len = 0usize;
        let mut declared_heap: Option<Vec<Option<f64>>> = None;
        let mut declared_ready = false;
        // A rule inherits no lineage.
        let nothing = Provenance::default();
        for &index in indexes.get(event).into_iter().flatten() {
            let rule = &rules[index];
            let route = &routes[index];
            if !route.terms.is_empty() {
                let elsewhere = if let Some(slots) = declared_slots {
                    route
                        .terms
                        .iter()
                        .any(|&(place, want)| slots.get(place).is_some_and(|&v| v != want))
                } else {
                    if !declared_ready {
                        declared_ready = true;
                        if let (Some(signature), Some(payload)) =
                            (self.events.get(event), payload_map)
                        {
                            if signature.len() <= declared_inline.len() {
                                declared_len = signature.len();
                                for (slot, parameter) in
                                    declared_inline[..declared_len].iter_mut().zip(signature)
                                {
                                    *slot = payload.get(&parameter.name).copied();
                                }
                            } else {
                                declared_heap = Some(self.declared_values(event, payload));
                            }
                        }
                    }
                    let declared_slice = declared_heap
                        .as_deref()
                        .unwrap_or(&declared_inline[..declared_len]);
                    routed_elsewhere(&route.terms, declared_slice)
                };
                if elsewhere {
                    #[cfg(debug_assertions)]
                    {
                        let guard = self.evaluate(&rule.condition, &parameters);
                        assert!(
                            matches!(&guard, Ok(guard) if guard.value == Value::Bool(false) && guard.provenance.is_empty()),
                            "routed-elsewhere rule {index} evaluated to {guard:?}"
                        );
                    }
                    // While the withdrawal collector is inactive, the skip
                    // below only counts work, so the rule's steps are counted
                    // at once when the budget holds them all. Otherwise the
                    // rule is skipped step by step, and the work limit refuses
                    // it where it always did.
                    if !collector_active {
                        let steps = if self.skips_other_routes {
                            0
                        } else {
                            route.steps
                        };
                        if let Some(remaining) = budget.remaining.checked_sub(steps) {
                            #[cfg(debug_assertions)]
                            self.check_counted_skip(&rule.effect, &budget, remaining);
                            budget.remaining = remaining;
                            continue;
                        }
                    }
                    // What `execute_guarded_effect` does with a guard that is
                    // false and rests on nothing: the parameters are plain. With
                    // `work skips other routes;`, or under Caveat 2's defaults,
                    // it counts no work (spec/caveat-routed-work-0.1.md).
                    let result = if self.skips_other_routes {
                        self.retain_routed_elsewhere(&rule.effect, &mut budget)
                    } else {
                        budget.spend().and_then(|()| {
                            self.retain_skipped_effect(&rule.effect, &nothing, &mut budget)
                        })
                    };
                    result.map_err(|error| {
                        error.context(format!("event {event}, rule {}", index + 1))
                    })?;
                    continue;
                }
            }
            let result = match &route.body {
                RouteBody::AlwaysTrue => {
                    #[cfg(debug_assertions)]
                    {
                        let guard = self.evaluate(&rule.condition, &parameters);
                        assert!(
                            matches!(&guard, Ok(guard) if guard.value == Value::Bool(true) && guard.provenance.is_empty()),
                            "routed-true rule {index} evaluated to {guard:?}"
                        );
                    }
                    budget.spend().and_then(|()| {
                        self.apply_effect(&rule.effect, &parameters, &nothing, &mut budget)
                    })
                }
                RouteBody::Expr {
                    expr,
                    stripped_nodes,
                } => self.execute_guarded_effect_charged(
                    expr,
                    *stripped_nodes,
                    &rule.effect,
                    &parameters,
                    &nothing,
                    &mut budget,
                ),
            };
            result.map_err(|error| error.context(format!("event {event}, rule {}", index + 1)))?;
        }
        // Retired records nothing pins any more leave, before the bindings
        // read what cites them.
        self.depart_unpinned()?;
        // Binding failures roll back the same numeric/graph/cue transaction.
        #[cfg(all(feature = "event-phase-profile", not(target_arch = "wasm32")))]
        profile.switch(EventPhase::BindingEvaluation);
        if has_bindings {
            let changes = Changes::between(old, self);
            self.last_grounds_written = self.commitment_grounds.take_touched_one();
            self.last_series_written = self.decision_series.take_touched_one();
            self.end_write_log();
            let result = self.evaluate_bindings(Some(&changes));
            #[cfg(debug_assertions)]
            self.check_incremental_bindings(&result);
            result?;
        } else {
            self.last_grounds_written = self.commitment_grounds.take_touched_one();
            self.last_series_written = self.decision_series.take_touched_one();
            #[cfg(debug_assertions)]
            {
                old.symbols.check();
                self.symbols.check();
                old.graph.check();
                self.graph.check();
                old.check_observations();
                self.check_observations();
                self.check_incremental_bindings(&Ok(()));
            }
        }
        #[cfg(all(feature = "event-phase-profile", not(target_arch = "wasm32")))]
        profile.switch(EventPhase::FinalSettlement);
        self.settle_archive_provenance(Some(old), true);
        if windowed {
            self.last_grounds_written = None;
            self.last_series_written = None;
        }
        #[cfg(debug_assertions)]
        self.check_history_reach_held(Some(old));
        Ok(())
    }

    fn take_shown(&mut self) -> Shown {
        (
            std::mem::take(&mut self.bindings),
            std::mem::take(&mut self.binding_qualifications),
            std::mem::take(&mut self.binding_explanations),
            std::mem::take(&mut self.binding_consults),
        )
    }

    fn put_shown(&mut self, (bindings, qualifications, explanations, consults): Shown) {
        self.bindings = bindings;
        self.binding_qualifications = qualifications;
        self.binding_explanations = explanations;
        self.binding_consults = consults;
    }

    /// Dispatch and return the full snapshot.
    pub fn dispatch(
        &mut self,
        event: &str,
        parameters: &BTreeMap<String, f64>,
    ) -> Result<ReactiveSnapshot, String> {
        self.apply(event, parameters)?;
        Ok(self.snapshot())
    }

    /// Dispatch and return the per-event view: what a host redraws after an
    /// event, without the static world, symbols and full lineage.
    pub fn dispatch_view_json(
        &mut self,
        event: &str,
        payload_json: &str,
    ) -> Result<ReactiveView<'_>, String> {
        let (payload, new_identifiers) = self
            .resolve_payload(event, payload_json)
            .map_err(|error| error.to_string())?;
        self.apply_classified(event, &payload, new_identifiers, None)
            .map_err(|error| error.to_string())?;
        Ok(self.view())
    }

    pub fn view(&self) -> ReactiveView<'_> {
        ReactiveView {
            schema: REACTIVE_VIEW_SCHEMA,
            sequence: self.sequence,
            last_event: self.last_event.as_deref(),
            bindings: &self.bindings,
            binding_explanations: &self.binding_explanations,
            cues: &self.cues,
            effects: &self.effects,
            commitments: self.commitment_records(|id| self.symbols.name_of(*id)),
            commitment_grounds: &self.commitment_grounds,
            decision_series: &self.decision_series,
            decision_journal: &self.journal,
            relations: self.relation_records(),
        }
    }

    /// The view with only the selected fields.
    pub fn view_fields(&self, fields: ViewFields) -> ReactiveViewSelection<'_> {
        let pick = |field: &str| fields.has(field);
        ReactiveViewSelection {
            schema: REACTIVE_VIEW_SCHEMA,
            sequence: self.sequence,
            last_event: self.last_event.as_deref(),
            bindings: pick("bindings").then_some(&self.bindings),
            binding_explanations: pick("binding_explanations")
                .then_some(&self.binding_explanations),
            cues: pick("cues").then_some(self.cues.as_slice()),
            effects: pick("effects").then_some(self.effects.as_slice()),
            commitments: pick("commitments")
                .then(|| self.commitment_records(|id| self.symbols.name_of(*id))),
            commitment_grounds: pick("commitment_grounds").then_some(&self.commitment_grounds),
            decision_series: pick("decision_series").then_some(&self.decision_series),
            decision_journal: pick("decision_journal").then_some(&self.journal),
            relations: pick("relations").then(|| self.relation_records()),
        }
    }

    /// One commitment record by node id, reading its own relation lists in
    /// graph order without scanning the whole graph.
    fn commitment_record<'n>(
        &self,
        id: NodeId,
        name_of: &impl Fn(&NodeId) -> Option<&'n str>,
    ) -> Option<MapCommitment> {
        let Some(NodeKind::Commitment { open, .. }) = self.graph.nodes.get(&id) else {
            return None;
        };
        let action = name_of(&id)?.to_owned();
        let retained = self
            .graph
            .basis(id)
            .iter()
            .filter(|link| link.relation == Relation::Retains)
            .map(|link| link.other)
            .collect::<Vec<_>>();
        let named = |node: &NodeId| name_of(node).expect("a named node").to_string();
        let reopened_by = self
            .graph
            .reopeners(id)
            .iter()
            .map(|link| named(&link.other))
            .collect();
        Some(MapCommitment {
            action,
            open: *open,
            retained_authorship: crate::map::retained_authorship_of(
                &self.graph,
                id,
                &retained,
                |node| name_of(&node).map(str::to_string),
            ),
            retained: retained.iter().map(named).collect(),
            reopened_by,
        })
    }

    /// The commitments by name, each with what it retains and what reopened
    /// it in edge order. `name_of` names a node; a retained caveat or a
    /// reopening cause it cannot name is a broken graph.
    fn commitment_records<'n>(
        &self,
        name_of: impl Fn(&NodeId) -> Option<&'n str>,
    ) -> Vec<MapCommitment> {
        let mut commitments = self
            .symbols
            .iter()
            .filter_map(|(name, id)| match self.graph.nodes.get(id) {
                Some(NodeKind::Commitment { .. }) => Some((name, *id)),
                _ => None,
            })
            .collect::<Vec<_>>();
        if commitments.is_empty() {
            return Vec::new();
        }
        commitments.sort_by_key(|(name, _)| *name);
        commitments
            .into_iter()
            .filter_map(|(_, id)| self.commitment_record(id, &name_of))
            .collect()
    }

    fn relation_records(&self) -> Vec<MapRelation> {
        self.graph
            .edges
            .iter()
            .map(|edge| MapRelation {
                from: self
                    .symbols
                    .name_of(edge.from)
                    .expect("a named node")
                    .into(),
                to: self.symbols.name_of(edge.to).expect("a named node").into(),
                relation: relation_name(edge.relation).into(),
                origin: "live".into(),
            })
            .collect()
    }

    fn execute_guarded_effect(
        &mut self,
        condition: &Expr,
        effect: &Effect,
        parameters: &Parameters<'_>,
        inherited: &Provenance,
        budget: &mut ExecutionBudget,
    ) -> Result<(), DispatchFailure> {
        self.execute_guarded_effect_charged(condition, 0, effect, parameters, inherited, budget)
    }

    fn execute_guarded_effect_charged(
        &mut self,
        condition: &Expr,
        stripped_nodes: usize,
        effect: &Effect,
        parameters: &Parameters<'_>,
        inherited: &Provenance,
        budget: &mut ExecutionBudget,
    ) -> Result<(), DispatchFailure> {
        budget.spend()?;
        let named = self.has_thresholds.then(|| {
            let mut named = BTreeMap::new();
            condition.collect_thresholds(&mut named);
            named
        });
        let Tracked { value, provenance } =
            self.evaluate_charged(condition, parameters, stripped_nodes)?;
        let guard = if inherited.holds_nothing() {
            union_with_nothing(provenance)?
        } else {
            inherited.union(&provenance)?
        };
        if value == Value::Bool(true) {
            let Some(named) = named else {
                return self.apply_effect(effect, parameters, &guard, budget);
            };
            self.guard_thresholds.push(named);
            let applied = self.apply_effect(effect, parameters, &guard, budget);
            self.guard_thresholds.pop();
            applied
        } else {
            self.retain_skipped_effect(effect, &guard, budget)
        }
    }

    fn evaluate(
        &self,
        expression: &Expr,
        parameters: &Parameters<'_>,
    ) -> Result<Tracked<Value>, EvalError> {
        self.evaluate_charged(expression, parameters, 0)
    }

    fn evaluate_charged(
        &self,
        expression: &Expr,
        parameters: &Parameters<'_>,
        stripped_nodes: usize,
    ) -> Result<Tracked<Value>, EvalError> {
        let host = SessionEval {
            session: self,
            parameters,
            grounds: false,
        };
        expression.evaluate_with_host(&host, false, stripped_nodes)
    }

    /// `id_text(handle)`: the text of an identifier the session holds.
    fn identifier_text(&self, handle: f64) -> Result<String, String> {
        self.identifiers
            .text(handle)
            .map(str::to_owned)
            .ok_or_else(|| format!("id_text: {handle} is not the handle of an identifier"))
    }

    /// Evaluate an expression for its grounds: the same value, with each read
    /// supplying content only. States give their grounds, `qualified` and
    /// `observed` give the evidence and the caveats that qualify it, and
    /// commitment predicates give the commitment's grounds. Guard, selection
    /// and absence dependencies stay in lineage. Every read here is a subset
    /// of the corresponding lineage read, so grounds are a subset of lineage.
    fn evaluate_grounds(
        &self,
        expression: &Expr,
        parameters: &Parameters<'_>,
    ) -> Result<Tracked<Value>, EvalError> {
        let host = SessionEval {
            session: self,
            parameters,
            grounds: true,
        };
        expression.evaluate_with_host(&host, true, 0)
    }

    /// Evaluate an expression once to get its value, its lineage, and its
    /// grounds together. Debug builds cross-check against separate `evaluate`
    /// and `evaluate_grounds` passes.
    fn evaluate_both(
        &self,
        expression: &Expr,
        parameters: &Parameters<'_>,
    ) -> Result<(Value, Provenance, Provenance), EvalError> {
        let host = SessionEvalDual {
            session: self,
            parameters,
        };
        let dual = expression.evaluate_both_with_host(&host);
        #[cfg(debug_assertions)]
        {
            let lin = self.evaluate(expression, parameters);
            let gnd = lin
                .as_ref()
                .ok()
                .map(|_| self.evaluate_grounds(expression, parameters));
            match (&dual, &lin, &gnd) {
                (Ok((val, l, g)), Ok(el), Some(Ok(eg))) => {
                    assert_eq!(val, &el.value, "dual value differs from evaluate");
                    assert_eq!(val, &eg.value, "dual value differs from evaluate_grounds");
                    assert_eq!(l, &el.provenance, "dual lineage differs from evaluate");
                    assert_eq!(
                        g, &eg.provenance,
                        "dual grounds differs from evaluate_grounds"
                    );
                }
                (Err(e1), Err(e2), _) => {
                    assert_eq!(e1, e2, "dual error differs from evaluate");
                }
                (Err(e1), Ok(_), Some(Err(e2))) => {
                    assert_eq!(e1, e2, "dual error differs from evaluate_grounds");
                }
                _ => panic!(
                    "dual evaluation disagreed on Ok/Err: dual={dual:?}, lin={lin:?}, gnd={gnd:?}"
                ),
            }
        }
        dual
    }

    fn predicate_grounds(&self, kind: &str, name: &str) -> Result<Tracked<bool>, EvalError> {
        if kind == reactive_expr::IS_SET {
            let cell = self.states.get(name).expect("validated unset state");
            return Tracked::new(!cell.unset, cell.grounds.clone());
        }
        if kind == reactive_expr::RESOLVED {
            return self.resolved_predicate(name);
        }
        if kind == reactive_expr::REINSTATED {
            return self.reinstatement_predicate(name, true);
        }
        if let Some(result) = self.withdrawal_predicate(kind, name, true)? {
            return Ok(result);
        }
        if let Some(caveat) = kind.strip_prefix(HAS_CAVEAT) {
            let state = self.state_with_caveat(name, caveat)?;
            return Tracked::new(
                state.grounds.caveats.contains(caveat),
                state.grounds.clone(),
            );
        }
        if matches!(kind, "committed" | "reopened") {
            if let Some(series) = self.decision_series.get(name) {
                return match &series.current {
                    Some(current) => self.predicate_grounds(kind, current),
                    None => Ok(Tracked::plain(false)),
                };
            }
        }
        // On hold, it rests on what the holds cited (spec/caveat-holds-0.1.md).
        if kind == reactive_expr::ON_HOLD {
            let series = &self.decision_series[name];
            let mut grounds = Provenance::default();
            for reason in &series.on_hold {
                grounds.merge(&self.qualify_core(reason, &[])?)?;
            }
            return Tracked::new(!series.on_hold.is_empty(), grounds);
        }
        if let Some(caveat) = kind.strip_prefix(CARRIES) {
            return self.carries_predicate(kind, caveat, name, true);
        }
        let value = match kind {
            "has_sample" => return self.predicate_tracked(kind, name),
            _ => self.predicate(kind, name)?,
        };
        let provenance = match kind {
            "observed" if value => self.qualify_core(name, &[])?,
            "examined" => {
                let id = self.symbols[name];
                Provenance::from_shared(
                    [],
                    std::iter::once(self.record_name(id, name))
                        .chain(self.incoming_caveats([id], 1)),
                )?
            }
            "committed" | "reopened" if value => {
                let mut grounds = self
                    .commitment_grounds
                    .get(name)
                    .cloned()
                    .unwrap_or_default();
                if kind == "reopened" {
                    for link in self.graph.reopeners(self.symbols[name]) {
                        let cause = self
                            .symbols
                            .name_of(link.other)
                            .expect("a reopening's cause is named");
                        self.require_reopening_cause(cause)?;
                        grounds.merge(&self.qualify_core(cause, &[])?)?;
                    }
                }
                grounds
            }
            _ => Provenance::default(),
        };
        Tracked::new(value, provenance)
    }

    fn predicate(&self, kind: &str, name: &str) -> Result<bool, EvalError> {
        if kind == reactive_expr::IS_SET {
            return Ok(self.states.get(name).is_some_and(|cell| !cell.unset));
        }
        let Some(id) = self.symbols.get(name) else {
            return if matches!(kind, "committed" | "reopened") {
                Ok(false)
            } else {
                Err(format!("unknown graph symbol {name}").into())
            };
        };
        Ok(match kind {
            // Retired evidence has left the live graph (spec/caveat-windows-0.1.md).
            "observed" => {
                matches!(self.graph.nodes.get(id), Some(NodeKind::Evidence { .. }))
                    && !self.is_retired(name)
                    && (self.observations.holds(*id) || !self.graph.stance(*id).is_empty())
            }
            "examined" => matches!(
                self.graph.nodes.get(id),
                Some(NodeKind::Caveat {
                    attention: Attention::Examined,
                    ..
                })
            ),
            "committed" => matches!(self.graph.nodes.get(id), Some(NodeKind::Commitment { .. })),
            "reopened" => matches!(
                self.graph.nodes.get(id),
                Some(NodeKind::Commitment { open: true, .. })
            ),
            reactive_expr::REINSTATED => self.reinstatements.reason_of(name).is_some(),
            _ if kind.starts_with(CARRIES) => {
                self.predicate("observed", name)?
                    && self.carried(
                        &self.qualify_core(name, &[])?.caveats,
                        &kind[CARRIES.len()..],
                    )
            }
            _ => return Err(format!("unknown graph predicate {kind}").into()),
        })
    }

    /// The caveat a `carries` predicate asks about must be declared, unless
    /// `carries_any(…)` asked it (spec/caveat-carries-any-0.1.md).
    fn require_carried(&self, caveat: &str) -> Result<(), String> {
        match caveat.strip_prefix(reactive_expr::ANY_CAVEAT) {
            Some(level) => any_caveat_level(level).map(|_| ()),
            None => self.require_kind(caveat, "caveat"),
        }
    }

    /// Whether `caveats` hold the caveat a `carries` predicate asks about:
    /// that caveat, or for `carries_any(…)` any caveat at all, or any of
    /// consequence at least its level.
    fn carried(&self, caveats: &NameSet, caveat: &str) -> bool {
        let Some(level) = caveat.strip_prefix(reactive_expr::ANY_CAVEAT) else {
            return caveats.contains(caveat);
        };
        let Ok(level) = any_caveat_level(level) else {
            return false;
        };
        caveats.iter().any(|name| {
            level.is_none_or(|level| {
                matches!(
                    self.symbols.get(name.as_str()).and_then(|id| self.graph.nodes.get(id)),
                    Some(NodeKind::Caveat { consequence, .. }) if *consequence >= level
                )
            })
        })
    }

    /// `carries(EVIDENCE, CAVEAT)` asked of `name`, with its lineage, or with
    /// its grounds when `grounds` is set. It looks once at whether the
    /// evidence is observed and searches once for what qualifies it; the
    /// general path did each twice, for the value and again for what it rests
    /// on, with the same result, the same error and the same notes of what it
    /// consulted. Debug builds compare the two, each noting apart, and keep
    /// only the notes of the read once, as a release build does.
    fn carries_predicate(
        &self,
        kind: &str,
        caveat: &str,
        name: &str,
        grounds: bool,
    ) -> Result<Tracked<bool>, EvalError> {
        #[cfg(debug_assertions)]
        {
            let (read, notes) = noted_apart(|| self.carries_once(kind, caveat, name, grounds));
            let (general, general_notes) = noted_apart(|| self.carries_twice(kind, name, grounds));
            assert_eq!(
                read, general,
                "carries({name}, {caveat}) read once differs from the general path"
            );
            assert_eq!(
                notes, general_notes,
                "carries({name}, {caveat}) read once notes what it consulted differently"
            );
            consult(|record| record.absorb(&notes));
            read
        }
        #[cfg(not(debug_assertions))]
        self.carries_once(kind, caveat, name, grounds)
    }

    fn carries_once(
        &self,
        kind: &str,
        caveat: &str,
        name: &str,
        grounds: bool,
    ) -> Result<Tracked<bool>, EvalError> {
        // As `predicate` reads the value: an unknown name is refused, and a
        // search past the provenance limit is refused as one (D037).
        let Some(&id) = self.symbols.get(name) else {
            return Err(format!("unknown graph symbol {name}").into());
        };
        let observed = matches!(self.graph.nodes.get(&id), Some(NodeKind::Evidence { .. }))
            && !self.is_retired(name)
            && (self.observations.holds(id) || !self.graph.stance(id).is_empty());
        let core = if observed {
            // Observed evidence is declared evidence that is not retired, so
            // the search needs none of `qualify_core`'s checks.
            Some(self.qualify_checked_id(id, name, &[])?)
        } else {
            None
        };
        let value = core
            .as_ref()
            .is_some_and(|core| self.carried(&core.caveats, caveat));
        let mut provenance = core.unwrap_or_default();
        if grounds {
            return Tracked::new(value, provenance);
        }
        // The lineage `observed(name)` gives: what qualifies the evidence,
        // what its observation was recorded with, and its dependency, which
        // `qualify` and the predicate each add (joining departed archive
        // traces identically to `carries_twice`). Then the dependency of this
        // predicate.
        if observed {
            self.merge_observation_lineage(name, &mut provenance)?;
        }
        if let Some(dependency) = self.predicate_dependency("observed", name) {
            provenance.merge(dependency)?;
        }
        if let Some(dependency) = self.predicate_dependency(kind, name) {
            provenance.merge(dependency)?;
        }
        Tracked::new(value, provenance)
    }

    /// Debug builds: `carries` read as the general path reads it.
    #[cfg(debug_assertions)]
    fn carries_twice(
        &self,
        kind: &str,
        name: &str,
        grounds: bool,
    ) -> Result<Tracked<bool>, EvalError> {
        let value = self.predicate(kind, name)?;
        if grounds {
            let provenance = if self.predicate("observed", name)? {
                self.qualify_core(name, &[])?
            } else {
                Provenance::default()
            };
            return Tracked::new(value, provenance);
        }
        let mut provenance = self.predicate_tracked("observed", name)?.provenance;
        if let Some(dependency) = self.predicate_dependency(kind, name) {
            provenance.merge(dependency)?;
        }
        Tracked::new(value, provenance)
    }

    fn incoming_caveats(
        &self,
        roots: impl IntoIterator<Item = NodeId>,
        before: usize,
    ) -> Vec<Name> {
        self.caveats_reaching(roots, true, before)
    }

    /// Caveats reaching `roots` through `qualifies` relations. With
    /// `honor_take_back` false, a taken-back relation still counts: what a
    /// recorded entry could have carried when it was made. `before` is how
    /// many names the caller passes to `Provenance::from_names` ahead of
    /// these.
    fn caveats_reaching(
        &self,
        roots: impl IntoIterator<Item = NodeId>,
        honor_take_back: bool,
        before: usize,
    ) -> Vec<Name> {
        // Only `qualifies` relations lead anywhere. What this answer rests
        // on: the relations into each node it visits.
        if !self.graph.qualifies_any() {
            consult(|record| record.reached.extend(roots));
            return Vec::new();
        }
        let mut frontier = roots.into_iter().collect::<Vec<_>>();
        // Common case: none of the roots has any incoming `qualifies` edge, so
        // skip allocating visited/caveats sets altogether.
        if frontier
            .iter()
            .all(|&id| self.graph.qualifiers(id).is_empty())
        {
            consult(|record| record.reached.extend(frontier.iter().copied()));
            return Vec::new();
        }
        let mut visited = HashSet::default();
        let mut caveats = HashSet::default();
        let marks = honor_take_back && !self.taken_back.is_empty();
        let mut passed = HashMap::default();
        while let Some(id) = frontier.pop() {
            if !visited.insert(id) {
                continue;
            }
            let qualifiers = self.graph.qualifiers(id);
            if qualifiers.is_empty() {
                continue;
            }
            if marks {
                passed.clear();
            }
            for link in qualifiers {
                // A taken-back relation no longer qualifies what it names.
                let count = if marks {
                    self.take_backs_naming(link.other, id)
                } else {
                    0
                };
                if count > 0 {
                    let seen = passed.entry(link.other).or_insert(0);
                    if *seen < count {
                        *seen += 1;
                        continue;
                    }
                }
                if matches!(
                    self.graph.nodes.get(&link.other),
                    Some(NodeKind::Caveat { .. })
                ) {
                    caveats.insert(link.other);
                    frontier.push(link.other);
                }
            }
        }
        consult(|record| record.reached.extend(visited.iter().copied()));
        if caveats.is_empty() {
            return Vec::new();
        }
        // Their order can decide which limit `from_names` reports only when
        // they and the names ahead of them pass the identifier limit. Short
        // of it, none of them is the name past it, and the bytes they add up
        // to do not depend on their order: node order. Past it, name order,
        // the order a lineage keeps its names in, so the limit a refusal
        // names is the same in every process and after a restore; the symbol
        // table's own order is the hash seed's.
        // Each is the names index's own copy of the name, found by node.
        let past = before.saturating_add(caveats.len()) > reactive_expr::MAX_PROVENANCE_IDENTIFIERS;
        let mut caveats = caveats.into_iter().collect::<Vec<_>>();
        caveats.sort_unstable();
        let mut names = caveats
            .into_iter()
            .filter_map(|id| self.symbols.shared_name_of(id))
            .collect::<Vec<_>>();
        if past {
            names.sort_unstable();
        }
        names
    }

    /// Start explicit ordering only when an edge cannot represent observation.
    fn record_observation(&mut self, evidence: NodeId, neutral: bool) {
        if self.observations.is_empty() && neutral {
            let mut observed = Vec::new();
            let mut seen = HashSet::default();
            for edge in &self.graph.edges {
                if matches!(edge.relation, Relation::Supports | Relation::Opposes)
                    && matches!(
                        self.graph.nodes.get(&edge.from),
                        Some(NodeKind::Evidence { .. })
                    )
                    && seen.insert(edge.from)
                {
                    debug_assert!(
                        self.symbols.name_of(edge.from).is_some(),
                        "observed evidence is named"
                    );
                    observed.push(edge.from);
                }
            }
            self.set_observations(observed);
        }
        if (neutral || !self.observations.is_empty()) && !self.observations.holds(evidence) {
            self.push_observation(evidence);
        }
    }

    /// Evidence names in first-observation order. Legacy sessions derive that
    /// order from their edges; neutral observations require an explicit ledger.
    fn in_observation_order<S: AsRef<str>>(
        &self,
        evidence: impl Iterator<Item = S>,
    ) -> Vec<String> {
        let ranks = self.observation_ranks();
        let mut named = evidence
            .map(|name| (ranks.rank(name.as_ref()), name.as_ref().to_string()))
            .collect::<Vec<_>>();
        named.sort();
        named.into_iter().map(|(_, name)| name).collect()
    }

    /// Where each name was first observed: its place in the observation
    /// ledger, or, for a session without one, the place of its first
    /// `supports` or `opposes` edge. Each name's rank is looked up where it
    /// is kept: nothing is built to read them.
    pub(crate) fn observation_ranks(&self) -> ObservationRanks<'_> {
        ObservationRanks {
            symbols: &self.symbols,
            ledger: (!self.observations.is_empty()).then_some(&self.observations),
            graph: &self.graph,
        }
    }

    fn qualify(&self, evidence: &str, extras: &[String]) -> Result<Provenance, EvalError> {
        let mut provenance = self.qualify_core(evidence, extras)?;
        self.merge_observation_lineage(evidence, &mut provenance)?;
        Ok(provenance)
    }

    /// Observation and skipped-`observed` lineage of `evidence`, and of its
    /// reinstatement reason chain when `evidence` was created by `reinstate`.
    fn merge_observation_lineage(
        &self,
        evidence: &str,
        provenance: &mut Provenance,
    ) -> Result<(), EvalError> {
        if let Some(observation) = self.observation_qualifications.get(evidence) {
            provenance.merge(observation)?;
        }
        if let Some(dependency) = self.predicate_dependency("observed", evidence) {
            provenance.merge(dependency)?;
        }
        if let Some(reason) = self.reinstatements.reason_of(evidence) {
            self.merge_observation_lineage(reason, provenance)?;
        }
        Ok(())
    }

    /// `qualified(VALUE, EVIDENCE)` in an expression: unobserved evidence is a
    /// classified failure; see spec/caveat-dispatch-0.1.md. `core` gives
    /// grounds rather than lineage.
    fn qualify_read(
        &self,
        evidence: &str,
        extras: &[String],
        core: bool,
    ) -> Result<Provenance, EvalError> {
        self.require_kind(evidence, "evidence")?;
        if !self.predicate("observed", evidence)? {
            return Err(EvalError::new(
                EvalFailure::UnobservedEvidence,
                format!("cannot qualify a value with unobserved evidence {evidence}"),
            ));
        }
        Ok(if core {
            self.qualify_core(evidence, extras)?
        } else {
            self.qualify(evidence, extras)?
        })
    }

    /// The evidence, the caveats that qualify it and the claims it bears on,
    /// and any explicit extras: what a qualified value is *about*, without the
    /// guard that revealed the evidence.
    fn qualify_core(&self, evidence: &str, extras: &[String]) -> Result<Provenance, EvalError> {
        self.require_qualifiable(evidence, extras)?;
        self.qualify_checked(evidence, extras)
    }

    /// What `qualify_core` requires: `evidence` names evidence that is
    /// observed or retired, and each extra names a caveat.
    fn require_qualifiable(&self, evidence: &str, extras: &[String]) -> Result<(), EvalError> {
        self.require_kind(evidence, "evidence")?;
        // Retired evidence was observed when it was cited; what cites it
        // still carries it.
        if !self.is_retired(evidence)
            && !self.predicate("observed", evidence)?
            && !self.retired_cause(evidence)
        {
            return Err(
                format!("cannot qualify a value with unobserved evidence {evidence}").into(),
            );
        }
        for caveat in extras {
            self.require_kind(caveat, "caveat")?;
        }
        Ok(())
    }

    /// What reading `reopened(…)` requires of a cause that reopened the
    /// commitment: evidence that is observed or retired. Only a declaration
    /// reopens with evidence not yet observed, and reading that reopening,
    /// for its value or for its grounds, refuses the event as reading
    /// `qualified(…)` of the evidence would (D045).
    fn require_reopening_cause(&self, cause: &str) -> Result<(), EvalError> {
        if !self.is_retired(cause)
            && !self.predicate("observed", cause)?
            && !self.retired_cause(cause)
        {
            return Err(EvalError::new(
                EvalFailure::UnobservedEvidence,
                format!("cannot qualify a value with unobserved evidence {cause}"),
            ));
        }
        Ok(())
    }

    /// `qualify_core` once `require_qualifiable` has passed.
    fn qualify_checked(&self, evidence: &str, extras: &[String]) -> Result<Provenance, EvalError> {
        let id = self.symbols[evidence];
        self.qualify_checked_id(id, evidence, extras)
    }

    fn qualify_checked_id(
        &self,
        id: NodeId,
        evidence: &str,
        extras: &[String],
    ) -> Result<Provenance, EvalError> {
        // What qualifies evidence alone is read once until something is
        // written.
        if extras.is_empty() {
            return reads::qualified(self, id, || self.qualify_checked_once(id, evidence, extras));
        }
        self.qualify_checked_once(id, evidence, extras)
    }

    /// `qualify_checked` of `evidence`, node `id`, read now.
    fn qualify_checked_once(
        &self,
        id: NodeId,
        evidence: &str,
        extras: &[String],
    ) -> Result<Provenance, EvalError> {
        // Common fast path: no explicit extras, not a reinstated occurrence,
        // and no caveats on any claims the evidence bears on. Handles both 0
        // live caveats and 1 direct live caveat (with no meta-caveats) with
        // zero Vec/HashSet/String allocations.
        let reinstated_reason = self.reinstatements.reason_of(evidence);
        if extras.is_empty() && reinstated_reason.is_none() {
            let ev_name = || self.record_name(id, evidence);
            if !self.graph.qualifies_any() {
                consult(|record| {
                    record.reached.push(id);
                    for link in self.graph.stance(id) {
                        if matches!(
                            self.graph.nodes.get(&link.other),
                            Some(NodeKind::Claim { .. })
                        ) {
                            record.reached.push(link.other);
                        }
                    }
                });
                return Provenance::from_single_evidence(ev_name());
            }
            let claims_clean = self.graph.stance(id).iter().all(|link| {
                !matches!(
                    self.graph.nodes.get(&link.other),
                    Some(NodeKind::Claim { .. })
                ) || self.graph.qualifiers(link.other).is_empty()
            });
            if claims_clean {
                let qualifiers = self.graph.qualifiers(id);
                if qualifiers.is_empty() {
                    consult(|record| {
                        record.reached.push(id);
                        for link in self.graph.stance(id) {
                            if matches!(
                                self.graph.nodes.get(&link.other),
                                Some(NodeKind::Claim { .. })
                            ) {
                                record.reached.push(link.other);
                            }
                        }
                    });
                    return Provenance::from_single_evidence(ev_name());
                }
                // Check if all qualifiers resolve to 0 or 1 unique live leaf caveat.
                let marks = !self.taken_back.is_empty();
                let mut single_caveat: Option<NodeId> = None;
                let mut fast_ok = true;
                if !marks {
                    for link in qualifiers {
                        if matches!(
                            self.graph.nodes.get(&link.other),
                            Some(NodeKind::Caveat { .. })
                        ) {
                            if !self.graph.qualifiers(link.other).is_empty() {
                                fast_ok = false;
                                break;
                            }
                            match single_caveat {
                                None => single_caveat = Some(link.other),
                                Some(prev) if prev == link.other => {}
                                Some(_) => {
                                    fast_ok = false;
                                    break;
                                }
                            }
                        }
                    }
                } else if qualifiers.len() <= 4 {
                    // Small-list check honoring take-backs without allocating a HashMap.
                    let mut counts: [(NodeId, usize); 4] = [(0, 0); 4];
                    let mut seen_len = 0usize;
                    for link in qualifiers {
                        let tb = self.take_backs_naming(link.other, id);
                        if tb > 0 {
                            let pos = counts[..seen_len]
                                .iter()
                                .position(|&(k, _)| k == link.other);
                            let used = match pos {
                                Some(p) => {
                                    let u = counts[p].1;
                                    counts[p].1 += 1;
                                    u
                                }
                                None => {
                                    counts[seen_len] = (link.other, 1);
                                    seen_len += 1;
                                    0
                                }
                            };
                            if used < tb {
                                continue;
                            }
                        }
                        if matches!(
                            self.graph.nodes.get(&link.other),
                            Some(NodeKind::Caveat { .. })
                        ) {
                            if !self.graph.qualifiers(link.other).is_empty() {
                                fast_ok = false;
                                break;
                            }
                            match single_caveat {
                                None => single_caveat = Some(link.other),
                                Some(prev) if prev == link.other => {}
                                Some(_) => {
                                    fast_ok = false;
                                    break;
                                }
                            }
                        }
                    }
                } else {
                    fast_ok = false;
                }
                if fast_ok {
                    consult(|record| {
                        record.reached.push(id);
                        for link in self.graph.stance(id) {
                            if matches!(
                                self.graph.nodes.get(&link.other),
                                Some(NodeKind::Claim { .. })
                            ) {
                                record.reached.push(link.other);
                            }
                        }
                        if let Some(c_id) = single_caveat {
                            record.reached.push(c_id);
                        }
                    });
                    return match single_caveat {
                        None => Provenance::from_single_evidence(ev_name()),
                        Some(c_id) => {
                            let cav_name = self
                                .symbols
                                .shared_name_of(c_id)
                                .expect("a caveat node is named");
                            Provenance::from_evidence_and_caveat(ev_name(), cav_name)
                        }
                    };
                }
            }
        }
        // The evidence's name goes ahead of the caveats; the extras follow.
        // Each is the names index's own copy, found by node: the roots list
        // the evidence first, then each extra.
        let roots = self.qualify_roots(id, extras);
        let name = self.record_name(roots[0], evidence);
        let extras = extras
            .iter()
            .zip(&roots[1..])
            .map(|(caveat, &id)| self.record_name(id, caveat))
            .collect::<Vec<_>>();
        let caveats = self
            .caveats_reaching(roots, true, 1)
            .into_iter()
            .chain(extras);
        let mut provenance = Provenance::from_shared([name], caveats)?;
        if let Some(reason) = reinstated_reason {
            provenance.merge(&self.qualify_checked(reason, &[])?)?;
        }
        Ok(provenance)
    }

    /// The name of `id`'s record, `name`, as the names index holds it, so a
    /// lineage shares that copy; a new copy only for a record the index
    /// does not name so.
    fn record_name(&self, id: NodeId, name: &str) -> Name {
        match self.symbols.shared_name_of(id) {
            Some(held) => {
                debug_assert_eq!(held, name, "the names index names node {id}");
                held
            }
            None => name.into(),
        }
    }

    /// Where the caveats of `evidence` are found: the evidence itself, each
    /// extra caveat, and each claim the evidence supports or opposes.
    fn qualify_roots(&self, id: NodeId, extras: &[String]) -> Vec<NodeId> {
        let mut roots = vec![id];
        roots.extend(extras.iter().map(|caveat| self.symbols[caveat]));
        roots.extend(
            self.graph
                .stance(id)
                .iter()
                .filter(|link| {
                    matches!(
                        self.graph.nodes.get(&link.other),
                        Some(NodeKind::Claim { .. })
                    )
                })
                .map(|link| link.other),
        );
        roots
    }

    fn predicate_tracked(&self, kind: &str, name: &str) -> Result<Tracked<bool>, EvalError> {
        if kind == reactive_expr::IS_SET {
            let cell = self.states.get(name).expect("validated unset state");
            return Tracked::new(!cell.unset, cell.value.provenance.clone());
        }
        if kind == reactive_expr::RESOLVED {
            return self.resolved_predicate(name);
        }
        if kind == reactive_expr::REINSTATED {
            return self.reinstatement_predicate(name, false);
        }
        if let Some(mut result) = self.withdrawal_predicate(kind, name, false)? {
            if let Some(dependency) = self.predicate_dependency(WITHDRAWN, name) {
                result.provenance.merge(dependency)?;
            }
            return Ok(result);
        }
        if let Some(caveat) = kind.strip_prefix(HAS_CAVEAT) {
            let state = self.state_with_caveat(name, caveat)?;
            return Tracked::new(
                state.grounds.caveats.contains(caveat),
                state.value.provenance.clone(),
            );
        }
        if kind == "has_sample" {
            self.require_readings(name)?;
            let stream = &self.reading_streams[name];
            let provenance = if stream.current.is_some() {
                self.latest(name)?.provenance
            } else {
                let mut provenance = Provenance::default();
                self.inherit(&mut provenance, &stream.selection_qualifications)?;
                provenance
            };
            return Tracked::new(stream.current.is_some(), provenance);
        }
        // Whether a series is on hold reads what its reopening reads: the
        // holds, the deferred reopenings and the guards of skipped ones
        // (spec/caveat-holds-0.1.md).
        if kind == reactive_expr::ON_HOLD {
            let value = !self.decision_series[name].on_hold.is_empty();
            let provenance = self.predicate_tracked("reopened", name)?.provenance;
            return Tracked::new(value, provenance);
        }
        if matches!(kind, "committed" | "reopened") {
            if let Some(series) = self.decision_series.get(name) {
                let mut result = if let Some(current) = &series.current {
                    self.predicate_tracked(kind, current)?
                } else {
                    Tracked::plain(false)
                };
                self.inherit(&mut result.provenance, &series.selection_qualifications)?;
                if let Some(dependency) = self.predicate_dependency(kind, name) {
                    result.provenance.merge(dependency)?;
                }
                return Ok(result);
            }
        }
        if let Some(caveat) = kind.strip_prefix(CARRIES) {
            return self.carries_predicate(kind, caveat, name, false);
        }
        let value = self.predicate(kind, name)?;
        let mut provenance = match kind {
            "observed" if value => self.qualify(name, &[])?,
            "examined" => {
                let id = self.symbols[name];
                let mut provenance = Provenance::from_shared(
                    [],
                    std::iter::once(self.record_name(id, name))
                        .chain(self.incoming_caveats([id], 1)),
                )?;
                if let Some(examination) = self.examination_qualifications.get(name) {
                    provenance.merge(examination)?;
                }
                provenance
            }
            "committed" | "reopened"
                if self.symbols.get(name).is_some_and(|id| {
                    matches!(self.graph.nodes.get(id), Some(NodeKind::Commitment { .. }))
                }) =>
            {
                let id = self.symbols[name];
                let mut provenance = self
                    .commitment_bases
                    .get(name)
                    .map(|basis| basis.provenance.clone())
                    .unwrap_or_default();
                if let Some(reopening) = self.reopening_qualifications.get(name) {
                    self.inherit(&mut provenance, reopening)?;
                }
                let name_of = |id: NodeId| {
                    self.symbols
                        .name_of(id)
                        .expect("a commitment relates named records")
                };
                let shared_name_of = |id: NodeId| {
                    self.symbols
                        .shared_name_of(id)
                        .expect("a commitment relates named records")
                };
                // What it retains and relies on, and what reopened it, in
                // graph order.
                let reopeners = if kind == "reopened" {
                    self.graph.reopeners(id)
                } else {
                    &[]
                };
                for link in relations::in_graph_order(self.graph.basis(id), reopeners) {
                    if link.relation == Relation::Retains {
                        provenance.merge_name(shared_name_of(link.other), false)?;
                    } else if link.relation == Relation::ReliesOn {
                        // Commitment basis is historical. Do not re-query its
                        // original value or replace its frozen qualifications.
                        provenance.merge_name(shared_name_of(link.other), true)?;
                    } else {
                        let cause = name_of(link.other);
                        self.require_reopening_cause(cause)?;
                        provenance.merge(&self.qualify(cause, &[])?)?;
                    }
                }
                // The basis is frozen, but the evidence it lists is read as it
                // stands now: a late caveat or a withdrawal of it reaches a
                // value read through this predicate, as through `latest`.
                // See spec/caveat-withdrawal-0.1.md, step 2.
                self.with_current_withdrawals(provenance)?
            }
            _ => Provenance::default(),
        };
        if let Some(dependency) = self.predicate_dependency(kind, name) {
            provenance.merge(dependency)?;
        }
        if kind == "reopened" {
            // Whether a future action can be reopened also depends on the
            // earlier decision that left its commitment absent.
            if let Some(dependency) = self.predicate_dependency("committed", name) {
                provenance.merge(dependency)?;
            }
        }
        Tracked::new(value, provenance)
    }

    /// The predicate dependency recorded for `kind` of `name`, noted as
    /// consulted whether there is one or not.
    fn predicate_dependency(&self, kind: &str, name: &str) -> Option<&Provenance> {
        consult(|record| record.predicates.push(consulted_key(kind, name)));
        if self.predicate_qualifications.is_empty() {
            return None;
        }
        self.predicate_qualifications
            .get(kind)
            .and_then(|targets| targets.get(name))
    }

    fn clear_predicate_dependency(&mut self, kind: &str, name: &str) {
        // Checked first: most calls have nothing to clear, and a write would
        // copy the shared map.
        if !self
            .predicate_qualifications
            .get(kind)
            .is_some_and(|targets| targets.contains_key(name))
        {
            return;
        }
        self.collector_dirty(|_| CollectorOwner::Record(name.into()));
        let dependencies = Arc::make_mut(&mut self.predicate_qualifications);
        let targets = dependencies.get_mut(kind).expect("checked above");
        targets.remove(name);
        if targets.is_empty() {
            dependencies.remove(kind);
        }
    }

    fn apply_effect(
        &mut self,
        effect: &Effect,
        parameters: &Parameters<'_>,
        guard: &Provenance,
        budget: &mut ExecutionBudget,
    ) -> Result<(), DispatchFailure> {
        self.collector_effect(effect);
        match effect {
            Effect::Call { name, arguments } => {
                let procedures = Arc::clone(&self.procedures);
                let procedure = &procedures[name];
                let mut lineage = BTreeMap::new();
                let mut grounds = BTreeMap::new();
                let mut inherited = guard.clone();
                // Freeze all arguments before the first body effect, including
                // unused arguments. Their qualifications cannot be laundered
                // by selecting a constant result or skipping a nested effect.
                // Each argument is also evaluated for its grounds, which
                // leave out the guards behind its reads (F268).
                for (parameter, argument) in procedure.parameters.iter().zip(arguments) {
                    let value = self.evaluate(argument, parameters)?;
                    let Value::Number(number) = value.value else {
                        return Err(format!("procedure {name} requires numeric arguments").into());
                    };
                    let read = self.evaluate_grounds(argument, parameters)?.provenance;
                    inherited.merge(&value.provenance)?;
                    lineage.insert(parameter.clone(), Tracked::new(number, value.provenance)?);
                    grounds.insert(parameter.clone(), Tracked::new(number, read)?);
                }
                let locals = Parameters::Arguments { lineage, grounds };
                budget.enter()?;
                for (index, step) in procedure.body.iter().enumerate() {
                    self.execute_guarded_effect(
                        &step.condition,
                        &step.effect,
                        &locals,
                        &inherited,
                        budget,
                    )
                    .map_err(|error| {
                        error.context(format!("procedure {name}, step {}", index + 1))
                    })?;
                }
                budget.depth -= 1;
            }
            Effect::Sample {
                stream,
                value,
                stance,
                note,
                with,
            } => {
                self.history_room(stream)?;
                // The previous reading's value, before taking this one can
                // retire it: spec/caveat-changed-triggers-0.1.md.
                let previous = {
                    let readings = &self.reading_streams[stream];
                    readings.current.as_ref().and_then(|current| {
                        readings
                            .occurrences
                            .iter()
                            .find(|occurrence| occurrence.id == *current)
                            .map(|occurrence| occurrence.value)
                    })
                };
                self.retire_oldest(stream);
                let ordinal = self.next_stream_ordinal(stream);
                let readings = &self.reading_streams[stream];
                let name = format!("{stream}@{ordinal}");
                if self.symbols.contains_key(&name) {
                    return Err(format!("generated reading identity {name} already exists").into());
                }
                let template = self.symbols[&readings.template];
                let value = self.evaluate(value, parameters)?;
                let Value::Number(number) = value.value else {
                    return Err("sample requires a numeric value".into());
                };
                // The note is text only: it joins neither the reading's
                // lineage nor its grounds.
                let note = match note {
                    Some(note) => match self.evaluate(note, parameters)?.value {
                        Value::Text(text) => Some(text),
                        _ => return Err("sample noting requires an identifier handle".into()),
                    },
                    None => None,
                };
                // `with ... when`: the condition is part of what the reading
                // rests on whichever way it falls, as a guard is
                // (spec/caveat-reading-caveats-0.1.md).
                let mut own: &[String] = with.as_deref().map_or(&[], |with| &with.caveats);
                let condition = match with.as_deref().and_then(|with| with.condition.as_ref()) {
                    Some(condition) => {
                        let condition = self.evaluate(condition, parameters)?;
                        let Value::Bool(applies) = condition.value else {
                            return Err("sample with ... when requires a boolean condition".into());
                        };
                        if !applies {
                            own = &[];
                        }
                        Some(condition.provenance)
                    }
                    None => None,
                };
                let (reading_description, source) = match &self.graph.nodes[&template] {
                    NodeKind::Evidence {
                        description,
                        source,
                    } => (
                        format!("{description} ({stream} reading {ordinal})"),
                        source.clone(),
                    ),
                    _ => unreachable!("validated evidence template"),
                };
                // A withdrawn template's `withdrawn` is about its own
                // observation. A reading is a new one, which only a withdrawal
                // of it can withdraw: see spec/caveat-withdrawal-0.1.md.
                let withdrawn = self
                    .withdrawal_of(&readings.template)
                    .map(|_| self.symbols[WITHDRAWN]);
                // A reading from renewable evidence also inherits what
                // qualifies the occurrence current now (D024): a doubt raised
                // about this occurrence reaches what is read from it. A
                // stream's template cannot be unqualified, so every such
                // qualification is live. Caveats about an earlier occurrence
                // are not taken away: spec/caveat-renewal-0.1.md.
                let current = self.symbols[self.occurrence(&readings.template)];
                let caveats_of = |id: NodeId| {
                    self.graph
                        .qualifiers(id)
                        .iter()
                        .filter(|link| {
                            matches!(
                                self.graph.nodes.get(&link.other),
                                Some(NodeKind::Caveat { .. })
                            )
                        })
                        .map(|link| link.other)
                };
                let mut inherited = caveats_of(template)
                    .filter(|caveat| Some(*caveat) != withdrawn)
                    .collect::<Vec<_>>();
                if current != template {
                    let live = caveats_of(current)
                        .filter(|caveat| {
                            Some(caveat) != self.symbols.get(WITHDRAWN)
                                && !inherited.contains(caveat)
                        })
                        .collect::<BTreeSet<_>>();
                    inherited.extend(live);
                }
                for caveat in own {
                    let caveat = self.symbols[caveat];
                    if !inherited.contains(&caveat) {
                        inherited.push(caveat);
                    }
                }
                let id = self.add_named(
                    name.clone(),
                    NodeKind::Evidence {
                        description: reading_description,
                        source,
                    },
                );
                self.record_observation(id, stance.is_none());
                if let Some((relation, claim)) = stance {
                    self.relate(id, *relation, self.symbols[claim]);
                }
                for caveat in inherited {
                    self.relate(caveat, Relation::Qualifies, id);
                }
                let mut observation = value.provenance.union(guard)?;
                if let Some(condition) = &condition {
                    observation = observation.union(condition)?;
                }
                self.freeze_observation(&mut observation);
                let mut provenance = self.qualify_checked_id(id, &name, &[])?;
                if !observation.holds_nothing() {
                    provenance.merge(&observation)?;
                }
                if let Some(dependency) = self.predicate_dependency("observed", &name) {
                    provenance.merge(dependency)?;
                }
                self.observation_qualifications
                    .insert(name.clone(), observation);
                self.freeze(&mut provenance);
                let readings = Self::stream_mut(&mut self.reading_streams, stream);
                readings.current = Some(name.clone());
                readings.selection_qualifications = Provenance::default();
                readings.occurrences.push(Arc::new(ReadingOccurrence {
                    id: name.clone(),
                    ordinal,
                    sequence: self.sequence,
                    event: self
                        .last_event
                        .clone()
                        .expect("sampling occurs during dispatch"),
                    agent: self.last_agent.clone(),
                    value: number,
                    provenance,
                    relation: stance
                        .as_ref()
                        .map(|(relation, _)| relation_name(*relation).into()),
                    claim: stance.as_ref().map(|(_, claim)| claim.clone()),
                    note: note.clone(),
                }));
                self.effects.push(EffectReport::Sample {
                    stream: stream.clone(),
                    id: name,
                    value: number,
                    relation: stance
                        .as_ref()
                        .map(|(relation, _)| relation_name(*relation).into()),
                    target: stance.as_ref().map(|(_, claim)| claim.clone()),
                    note,
                });
                let changed = previous.is_none_or(|previous| previous != number);
                self.run_reopening_triggers(
                    stream,
                    stance.as_ref(),
                    changed,
                    parameters,
                    guard,
                    budget,
                )?;
            }
            Effect::Reject { message } => return Err(DispatchFailure::policy(message)),
            Effect::Qualify {
                evidence,
                caveat,
                after,
                index,
                latest,
            } => {
                let (occurrence, guard) = match index {
                    Some(index) => {
                        let (occurrence, lineage) =
                            self.resolve_occurrence(evidence, index, parameters)?;
                        (occurrence, guard.union(&lineage)?)
                    }
                    None if *latest => match self.latest_target(evidence) {
                        Some(occurrence) => (occurrence, guard.clone()),
                        None => {
                            return Err(DispatchFailure::rejected(
                                RejectionOrigin::Evaluation,
                                RejectionCode::UnobservedEvidence,
                                format!(
                                    "cannot qualify latest({evidence}): its stream has no reading"
                                ),
                            ))
                        }
                    },
                    None => (self.occurrence(evidence).to_string(), guard.clone()),
                };
                let guard = &guard;
                if !self.predicate("observed", &occurrence)? {
                    return Err(DispatchFailure::rejected(
                        RejectionOrigin::Evaluation,
                        RejectionCode::UnobservedEvidence,
                        format!("cannot qualify unobserved evidence {occurrence}"),
                    ));
                }
                match after {
                    None => self.apply_qualification(&occurrence, caveat, guard)?,
                    Some(expression) => {
                        let delay = self.evaluate(expression, parameters)?;
                        let Value::Number(after) = delay.value else {
                            return Err("qualify after requires a number of seconds".into());
                        };
                        if self.integer_clock() && !whole_clock_delay(after) {
                            return Err(EvalError::new(
                                EvalFailure::Domain,
                                format!(
                                    "qualify {occurrence} with {caveat} after: an integer clock waits a whole number of units in 0..{MAX_INTEGER_CLOCK}, not {after}"
                                ),
                            )
                            .into());
                        }
                        // A computed delay depends on what the session has
                        // seen, so a negative one refuses the event rather
                        // than ending the session (D042).
                        if after < 0.0 {
                            return Err(EvalError::new(
                                EvalFailure::Domain,
                                "qualify after requires a nonnegative number of seconds",
                            )
                            .into());
                        }
                        if self.scheduled.len() >= MAX_SCHEDULED_QUALIFICATIONS {
                            return Err(DispatchFailure::rejected(
                                RejectionOrigin::Limit,
                                RejectionCode::ScheduledLimit,
                                format!(
                                    "scheduled qualifications exceed limit {MAX_SCHEDULED_QUALIFICATIONS}"
                                ),
                            ));
                        }
                        let mut guard = guard.union(&delay.provenance)?;
                        self.freeze(&mut guard);
                        let scheduled = ScheduledQualification {
                            evidence: occurrence,
                            caveat: caveat.clone(),
                            scheduled_at: self.elapsed,
                            after,
                            guard,
                        };
                        self.add_pin(&scheduled.evidence);
                        self.collector_schedule(&scheduled, true);
                        Arc::make_mut(&mut self.scheduled).push(scheduled);
                    }
                }
            }
            Effect::Unqualify {
                evidence,
                caveat,
                index,
                latest,
            } => {
                let only = match index {
                    Some(index) => Some(self.resolve_occurrence(evidence, index, parameters)?.0),
                    None if *latest => self.latest_target(evidence),
                    None => None,
                };
                // A stream with no reading has nothing to take back.
                if !(*latest && only.is_none()) {
                    self.take_back(evidence, caveat, only.as_deref())?
                }
            }
            Effect::Withdraw {
                target: EvidenceSelector::Every(name),
                because,
            } => {
                // The reason first, even when nothing is listed. See
                // spec/caveat-untrusted-sources-0.1.md.
                let because = self.occurrence(because).to_string();
                if !self.predicate("observed", &because)? {
                    return Err(DispatchFailure::rejected(
                        RejectionOrigin::Evaluation,
                        RejectionCode::UnobservedEvidence,
                        format!("cannot withdraw because unobserved evidence {because}"),
                    ));
                }
                for evidence in self.every_occurrence(name)? {
                    self.withdraw_occurrence(evidence, &because, guard)?;
                }
            }
            Effect::Withdraw { target, because } => {
                let unobserved = |message: String| {
                    DispatchFailure::rejected(
                        RejectionOrigin::Evaluation,
                        RejectionCode::UnobservedEvidence,
                        message,
                    )
                };
                let (evidence, guard) = match target {
                    EvidenceSelector::Occurrence { evidence, index } => {
                        let (occurrence, lineage) =
                            self.resolve_occurrence(evidence, index, parameters)?;
                        (Some(occurrence), guard.union(&lineage)?)
                    }
                    _ => (self.withdrawal_target(target), guard.clone()),
                };
                let guard = &guard;
                let evidence = evidence.ok_or_else(|| {
                    unobserved(format!(
                        "cannot withdraw {target:?}: its stream has no reading"
                    ))
                })?;
                let because = self.occurrence(because).to_string();
                for (name, role) in [(&evidence, "withdraw"), (&because, "withdraw because")] {
                    if !self.predicate("observed", name)? {
                        return Err(unobserved(format!(
                            "cannot {role} unobserved evidence {name}"
                        )));
                    }
                }
                self.withdraw_occurrence(evidence, &because, guard)?;
            }
            Effect::Renew { evidence } => {
                self.history_room(evidence)?;
                let ordinal = self.next_renewal_ordinal(evidence);
                let name = format!("{evidence}@{ordinal}");
                // A program may declare `foo@2` beside `renewable foo` (load
                // refuses such a name only beside a reading stream or a
                // decision series). Renewals are made in order, so none gets
                // past it: like a full limit, once `foo` holds the occurrence
                // before it, this refuses every later `renew` too.
                // spec/caveat-renewal-0.1.md (D103).
                if self.symbols.contains_key(&name) {
                    return Err(DispatchFailure::rejected(
                        RejectionOrigin::Limit,
                        RejectionCode::RenewalLimit,
                        format!("generated occurrence {name} already exists"),
                    ));
                }
                self.retire_oldest(evidence);
                let renewal = &self.renewals[evidence];
                let template_caveats = renewal.template_caveats.clone();
                let NodeKind::Evidence {
                    description,
                    source,
                } = self.graph.nodes[&self.symbols[evidence]].clone()
                else {
                    unreachable!("validated renewable evidence")
                };
                let id = self.add_named(
                    name.clone(),
                    NodeKind::Evidence {
                        description: format!("{description} (occurrence {ordinal})"),
                        source,
                    },
                );
                for caveat in template_caveats {
                    self.relate(caveat, Relation::Qualifies, id);
                }
                // The occurrence exists because this rule chose to renew.
                if !guard.is_empty() {
                    let mut guard = guard.clone();
                    self.freeze_observation(&mut guard);
                    self.observation_qualifications.insert(name.clone(), guard);
                }
                // Only a new observation ends the previous confirmation.
                if self.windowed() && self.once_evidence.contains(evidence) {
                    self.release_confirmation(evidence);
                }
                Arc::make_mut(&mut self.renewals)
                    .get_mut(evidence)
                    .expect("validated renewable evidence")
                    .occurrences
                    .push(Name::from(&name));
                self.effects.push(EffectReport::Renew {
                    evidence: evidence.clone(),
                    occurrence: name,
                });
            }
            Effect::Reinstate { evidence, because } => {
                self.reinstate_evidence(evidence, because, guard)?;
            }
            Effect::Emit { name } => {
                self.cues.push(self.cue_definitions[name].clone());
                self.cue_qualifications.push(guard.clone());
            }
            Effect::Unset { name } => {
                let slot = self.states.slot(name).expect("validated state");
                let previous_pins = self.states.cells[slot]
                    .grounds
                    .own_evidence()
                    .cloned()
                    .collect::<Vec<_>>();
                for record in previous_pins {
                    self.release_pin(&record);
                }
                self.states.set(slot, StateCell::unset());
            }
            Effect::Set {
                name,
                value: expression,
                because,
            } => {
                let (number, value_lineage, evaluated_grounds) = if because.is_none() {
                    let (val, lin, gnd) = self.evaluate_both(expression, parameters)?;
                    let Value::Number(number) = val else {
                        return Err("numeric state expression returned a boolean".into());
                    };
                    (number, lin, Some(gnd))
                } else {
                    let value = self.evaluate(expression, parameters)?;
                    let Value::Number(number) = value.value else {
                        return Err("numeric state expression returned a boolean".into());
                    };
                    (number, value.provenance, None)
                };
                let range = &self.ranges[name];
                check_range(name, number, range.min, range.max).map_err(|message| {
                    DispatchFailure::rejected(
                        RejectionOrigin::Evaluation,
                        RejectionCode::BoundExceeded,
                        message,
                    )
                })?;
                let lineage = value_lineage.union(guard)?;
                // Grounds are read against the state before this write, like
                // the value itself, and never take the rule's guard.
                let grounds = match (because, evaluated_grounds) {
                    (None, Some(grounds)) => grounds,
                    (None, None) => unreachable!(),
                    (Some(citations), _) => self.grounded_citation(
                        &format!("state {name}"),
                        citations,
                        &lineage,
                        parameters,
                    )?,
                };
                let slot = self.states.slot(name).expect("validated state");
                let previous_pins = self.states.cells[slot]
                    .grounds
                    .own_evidence()
                    .cloned()
                    .collect::<Vec<_>>();
                for record in previous_pins {
                    self.release_pin(&record);
                }
                for record in grounds.own_evidence() {
                    self.add_pin(record);
                }
                self.states.set(
                    slot,
                    StateCell {
                        value: Tracked::new(number, lineage)?,
                        grounds,
                        unset: false,
                    },
                );
            }
            Effect::Observe { evidence } => {
                let evidence = self.occurrence(evidence).to_string();
                if !self.predicate("observed", &evidence)? {
                    self.clear_predicate_dependency("observed", &evidence);
                    let mut guard = guard.clone();
                    self.freeze_observation(&mut guard);
                    Self::merge_record(&mut self.observation_qualifications, &evidence, &guard)?;
                    self.record_observation(self.symbols[&evidence], true);
                    self.effects.push(EffectReport::Reveal {
                        evidence,
                        relation: None,
                        target: None,
                    });
                }
            }
            Effect::Reveal {
                evidence,
                relation,
                claim,
            } => {
                let occurrence = self.occurrence(evidence).to_string();
                let from = self.symbols[&occurrence];
                let to = self.symbols[claim];
                if !self.graph.related(from, *relation, to) {
                    let newly_observed = self.reopening_triggers_by_claim.contains_key(claim)
                        && !self.predicate("observed", &occurrence)?;
                    self.clear_predicate_dependency("observed", &occurrence);
                    let mut observed_guard = guard.clone();
                    self.freeze_observation(&mut observed_guard);
                    Self::merge_record(
                        &mut self.observation_qualifications,
                        &occurrence,
                        &observed_guard,
                    )?;
                    self.record_observation(from, false);
                    self.relate(from, *relation, to);
                    self.effects.push(EffectReport::Reveal {
                        evidence: occurrence,
                        relation: Some(relation_name(*relation).into()),
                        target: Some(claim.clone()),
                    });
                    if newly_observed {
                        self.run_evidence_reopening_triggers(
                            evidence, *relation, claim, parameters, guard, budget,
                        )?;
                    }
                }
            }
            Effect::Examine { caveat, cost } => {
                // This guard is part of the successful attention decision. It
                // survives a later `examined(...)` query without changing any
                // underlying claim or removing a retained caveat. Like any
                // stored guard, it keeps only what it did not take through a
                // live relation, so a take-back reaches the rest (D019).
                let mut guard = guard.clone();
                self.freeze_observation(&mut guard);
                let attention_basis = self
                    .examination_qualifications
                    .get(caveat)
                    .cloned()
                    .unwrap_or_default()
                    .union(&guard)?;
                let resources = self
                    .resources
                    .as_mut()
                    .ok_or("examination requires attention budget")?;
                if *cost > resources.remaining {
                    return Err(DispatchFailure::rejected(
                        RejectionOrigin::Limit,
                        RejectionCode::AttentionLimit,
                        "insufficient examination budget",
                    ));
                }
                resources.remaining -= cost;
                resources.spent += cost;
                resources.exhausted = resources.remaining == 0;
                // A caveat examined before is not marked again, and a basis
                // that adds nothing is not written back: either would copy a
                // shared record to write what it already holds.
                let id = self.symbols[caveat];
                if !matches!(
                    self.graph.nodes.get(&id),
                    Some(NodeKind::Caveat {
                        attention: Attention::Examined,
                        ..
                    })
                ) {
                    self.set_node_attention(id, Attention::Examined);
                }
                self.clear_predicate_dependency("examined", caveat);
                if self.examination_qualifications.get(caveat) != Some(&attention_basis) {
                    self.examination_qualifications
                        .insert(caveat.clone(), attention_basis);
                }
                self.effects.push(EffectReport::Examine {
                    caveat: caveat.clone(),
                    cost: *cost,
                });
            }
            Effect::Commit {
                action,
                reason,
                using,
                citing,
                permission,
                retaining,
                reasons,
            } => {
                // Foreclosure first: nothing else could let the commit through.
                // See spec/caveat-foreclosure-0.1.md.
                if let Some(by) = self.foreclosing(action) {
                    return Err(DispatchFailure::rejected(
                        RejectionOrigin::Evaluation,
                        RejectionCode::Foreclosed,
                        format!("{action} is foreclosed by {by}"),
                    ));
                }
                let previous = self
                    .decision_series
                    .get(action)
                    .and_then(|series| series.current.clone());
                if let Some(&id) = self.symbols.get(action) {
                    let message = format!("commitment {action} already exists");
                    // A plain commitment is made once, reopened or not,
                    // whether an event or a declaration made it (D044). See
                    // spec/caveat-dispatch-0.1.md, `already_committed`.
                    if self.commitment_bases.contains_key(action)
                        || matches!(self.graph.nodes.get(&id), Some(NodeKind::Commitment { .. }))
                    {
                        return Err(DispatchFailure::rejected(
                            RejectionOrigin::Evaluation,
                            RejectionCode::AlreadyCommitted,
                            message,
                        ));
                    }
                    return Err(message.into());
                }
                let mut provenance = guard.clone();
                let mut ordinal = None;
                if let Some(series) = self.decision_series.get(action) {
                    self.history_room(action)?;
                    ordinal = Some(
                        series
                            .revisions
                            .last()
                            .map_or(1, |revision| revision.ordinal + 1),
                    );
                    if previous.is_some() {
                        let reopened = self.predicate_tracked("reopened", action)?;
                        if !reopened.value {
                            return Err(DispatchFailure::rejected(
                                RejectionOrigin::Evaluation,
                                RejectionCode::DecisionInForce,
                                format!("current decision in {action} must be explicitly reopened before revision"),
                            ));
                        }
                        provenance.merge(&reopened.provenance)?;
                    }
                }
                let name = ordinal
                    .map(|ordinal| format!("{action}@{ordinal}"))
                    .unwrap_or_else(|| action.clone());
                if self.symbols.contains_key(&name) {
                    return Err(
                        format!("generated commitment identity {name} already exists").into(),
                    );
                }
                // Permission is checked before anything is recorded. Its grant
                // controls whether the decision happens: lineage, not grounds.
                let permission = match permission {
                    Some(clause) => {
                        let (record, lineage) =
                            self.check_permission(action, clause, parameters)?;
                        provenance.merge(&lineage)?;
                        Some(record)
                    }
                    None => None,
                };
                // Grounds: what the decision was made on, i.e. its `using`
                // content and retained caveats. The guard and a predecessor's
                // basis stay in the lineage recorded below.
                let mut grounds = Provenance::from_names([], retaining.iter().cloned())?;
                let used_value = if let Some(expression) = using {
                    let (val, lin, gnd) = self.evaluate_both(expression, parameters)?;
                    let Value::Number(number) = val else {
                        return Err("commit using requires a numeric value".into());
                    };
                    provenance.merge(&lin)?;
                    grounds.merge(&gnd)?;
                    Some(number)
                } else {
                    None
                };
                // `citing`: grounds and lineage as for `using`, with no value.
                // See spec/caveat-citing-0.1.md.
                for citation in citing {
                    let (_, lin, gnd) = self.evaluate_both(citation, parameters)?;
                    provenance.merge(&lin)?;
                    grounds.merge(&gnd)?;
                }
                // A retained caveat's reason is read as `qualified(1, E)` and
                // joins the grounds. See spec/caveat-retention-reasons-0.1.md.
                let mut retention = BTreeMap::new();
                for (caveat, evidence, reading, _) in reasons {
                    let (_, lin, gnd) = self.evaluate_both(reading, parameters)?;
                    provenance.merge(&lin)?;
                    grounds.merge(&gnd)?;
                    retention.insert(caveat.clone(), self.occurrence(evidence).to_string());
                }
                // A `once` reason backs one commitment: none the session holds
                // may have it as a reason already. See
                // spec/caveat-untrusted-sources-0.1.md.
                for (caveat, evidence, ..) in reasons.iter().filter(|(.., once)| *once) {
                    let occurrence = &retention[caveat];
                    let origin = self.confirmation_origin(evidence);
                    if let Some((by, _)) = self.retention_reasons.iter().find(|(_, held)| {
                        held.values()
                            .any(|reason| self.same_confirmation(evidence, origin, reason))
                    }) {
                        return Err(DispatchFailure::rejected(
                            RejectionOrigin::Evaluation,
                            RejectionCode::ReasonSpent,
                            format!("{occurrence} is already the reason of a caveat {by} retains"),
                        ));
                    }
                }
                // An irreversible commit names each caveat of consequence
                // material or above that it rests on. See
                // spec/caveat-foreclosure-0.1.md, "An irreversible decision".
                if self.irreversible.contains_key(action) {
                    // A strict series reads its lineage too: the guard, a
                    // permission grant and the rest of its control. See
                    // spec/caveat-strict-irreversible-0.1.md. Under Caveat
                    // 2's defaults every irreversible series is strict.
                    let strict = self.defaults >= Defaults::Caveat2
                        || self.strict_irreversible.contains(action);
                    let unretained = grounds
                        .caveats
                        .iter()
                        .chain(
                            provenance
                                .caveats
                                .iter()
                                .filter(|caveat| strict && !grounds.caveats.contains(*caveat)),
                        )
                        .filter(|caveat| !retaining.iter().any(|name| *caveat == name))
                        .filter_map(|caveat| {
                            let consequence = self.graph.consequence(self.symbols[caveat.as_str()]);
                            (consequence >= Consequence::Material).then(|| {
                                format!("{caveat} ({})", format!("{consequence:?}").to_lowercase())
                            })
                        })
                        .collect::<Vec<_>>();
                    if !unretained.is_empty() {
                        return Err(DispatchFailure::rejected(
                            RejectionOrigin::Evaluation,
                            RejectionCode::CaveatedIrreversible,
                            format!(
                                "irreversible {action} rests on {}, which its commit does not retain",
                                unretained.join(", ")
                            ),
                        ));
                    }
                }
                // A series read through `revision(…)` keeps every live
                // revision's grounds pinned. See spec/caveat-past-revisions-0.1.md
                // and spec/caveat-decision-windows-0.1.md.
                if let Some(previous) = previous
                    .as_ref()
                    .filter(|_| !self.revision_series.contains(action))
                {
                    let released = self.commitment_grounds[previous]
                        .own_evidence()
                        .cloned()
                        .collect::<Vec<_>>();
                    for record in released {
                        self.release_pin(&record);
                    }
                }
                if ordinal.is_some() {
                    self.retire_oldest(action);
                }
                for record in grounds.own_evidence() {
                    self.add_pin(record);
                }
                self.freeze(&mut grounds);
                self.commitment_grounds.insert(name.clone(), grounds);
                provenance.merge(&Provenance::from_names([], retaining.iter().cloned())?)?;
                self.freeze(&mut provenance);

                let mut retained_names = retaining.clone();
                for caveat in &provenance.caveats {
                    self.require_kind(caveat, "caveat")?;
                    if !retained_names.iter().any(|name| caveat == name) {
                        retained_names.push(caveat.to_string());
                    }
                }
                let retained = retained_names
                    .iter()
                    .map(|name| self.symbols[name])
                    .collect::<Vec<_>>();
                let id = self.commit_named(name.clone(), &retained, reason.clone());
                self.clear_predicate_dependency("committed", action);
                if ordinal.is_some() {
                    self.clear_predicate_dependency("reopened", action);
                }
                for evidence in &provenance.evidence {
                    self.require_kind(evidence, "evidence")?;
                    // A retired record reaches a new basis only through one
                    // that already cites it, such as the predecessor's.
                    if !self.is_retired(evidence)
                        && !self.predicate("observed", evidence)?
                        && !self.retired_cause(evidence)
                    {
                        return Err(format!(
                            "commitment basis includes unobserved evidence {evidence}"
                        )
                        .into());
                    }
                    self.relate(id, Relation::ReliesOn, self.symbols[evidence.as_str()]);
                }
                self.collector_reopens(&name, provenance.evidence.iter().map(Name::as_str));
                // The thresholds the commit named: its own expressions and
                // each enclosing guard (spec/caveat-thresholds-0.1.md).
                let mut thresholds = BTreeMap::new();
                if self.has_thresholds {
                    for named in &self.guard_thresholds {
                        thresholds.extend(named.iter().map(|(name, value)| (name.clone(), *value)));
                    }
                    for expression in using
                        .iter()
                        .chain(citing)
                        .chain(reasons.iter().map(|(_, _, expression, _)| expression))
                    {
                        expression.collect_thresholds(&mut thresholds);
                    }
                }
                self.commitment_bases.insert(
                    name.clone(),
                    CommitmentBasis {
                        value: used_value,
                        provenance,
                        thresholds,
                    },
                );
                if let Some(record) = &permission {
                    self.add_pin(&record.grant);
                    Arc::make_mut(&mut self.commitment_permissions)
                        .insert(name.clone(), record.clone());
                }
                if !retention.is_empty() {
                    // Pinned like a permission's grant: the record outlives
                    // the revision's turn as current. A commitment spending
                    // a confirmation used with `once` also pins itself until
                    // a genuine renewal, including across reinstatements
                    // (spec/caveat-decision-windows-0.1.md).
                    for evidence in retention.values() {
                        self.add_pin(evidence);
                        let base = self
                            .record_parts(evidence)
                            .map_or(evidence.as_str(), |(base, _)| base);
                        if self.once_evidence.contains(base)
                            && self.occurrence(base) == evidence.as_str()
                        {
                            self.add_pin(&name);
                        }
                    }
                    Arc::make_mut(&mut self.retention_reasons).insert(name.clone(), retention);
                }
                if let Some(ordinal) = ordinal {
                    let series = self.decision_series.get_mut(action).unwrap();
                    series.current = Some(name.clone());
                    series.selection_qualifications = Provenance::default();
                    series.revisions.push(DecisionRevision {
                        id: name.clone(),
                        previous,
                        ordinal,
                        sequence: self.sequence,
                        event: self
                            .last_event
                            .clone()
                            .expect("revision occurs during dispatch"),
                        outcome: None,
                    });
                }
                let grounds = &self.commitment_grounds[&name];
                let entry = JournalEntry {
                    decision: action.clone(),
                    commitment: name.clone(),
                    change: "committed".into(),
                    sequence: self.sequence,
                    event: self.last_event.clone().unwrap_or_default(),
                    agent: self.last_agent.clone(),
                    elapsed: Some(self.elapsed),
                    value: used_value,
                    because: self.in_observation_order(grounds.evidence.iter()),
                    caveats: grounds
                        .caveats
                        .iter()
                        .map(|name| name.to_string())
                        .collect(),
                    permitted_by: permission.map(|record| record.grant),
                    outcome: None,
                    materialized: Vec::new(),
                };
                if !entry
                    .because
                    .iter()
                    .map(String::as_str)
                    .eq(grounds.evidence.iter().map(Name::as_str))
                {
                    Arc::make_mut(&mut self.evidence_order)
                        .insert(name.clone(), entry.because.clone());
                }
                self.retire_journal_entry();
                self.pin_journal_entry(&entry);
                self.journal.push(entry);
                self.effects.push(EffectReport::Commit {
                    action: name,
                    retained: retained_names,
                });
            }
            Effect::Resolve(resolution) => self.resolve(resolution, parameters, guard)?,
            Effect::Reopen {
                action,
                because,
                form,
            } => {
                let current = self
                    .decision_series
                    .get(action)
                    .and_then(|series| series.current.as_ref())
                    .unwrap_or(action)
                    .clone();
                let id = *self.symbols.get(&current).ok_or_else(|| {
                    DispatchFailure::rejected(
                        RejectionOrigin::Evaluation,
                        RejectionCode::NotCommitted,
                        format!("cannot {} uncommitted action {action}", form.verb()),
                    )
                })?;
                let (because, cause) =
                    self.select_because(because, form.verb(), action, parameters)?;
                let mut basis = cause.union(guard)?;
                if let Some(series) = self.decision_series.get(action) {
                    self.inherit(&mut basis, &series.selection_qualifications)?;
                }
                self.freeze(&mut basis);
                let open = matches!(
                    self.graph.nodes.get(&id),
                    Some(NodeKind::Commitment { open: true, .. })
                );
                let on_hold = self
                    .decision_series
                    .get(action)
                    .is_some_and(|series| !series.on_hold.is_empty());
                match form {
                    DecisionChange::Reopen if on_hold && !open => {
                        // A hold never keeps in force a revision whose
                        // grounds hold withdrawn evidence: the reopening goes
                        // ahead, and the deferred ones follow it
                        // (spec/caveat-holds-0.1.md).
                        let through = self
                            .withdrawal_predicate("rests_on_withdrawn", action, false)?
                            .is_some_and(|rests| rests.value);
                        if through {
                            let deferred = self.end_hold(action);
                            let mut causes = because;
                            for evidence in deferred {
                                if !causes.contains(&evidence) {
                                    causes.push(evidence);
                                }
                            }
                            self.reopen_revision(action, &current, id, causes, &basis)?;
                        } else {
                            let series = &self.decision_series[action];
                            let causes = self.new_causes(&current, id, because, &series.deferred);
                            if !causes.is_empty() {
                                self.join_reopening(&current, &basis)?;
                                for evidence in &causes {
                                    self.add_pin(evidence);
                                }
                                self.decision_series
                                    .get_mut(action)
                                    .expect("on hold")
                                    .deferred
                                    .extend(causes.iter().cloned());
                                self.journal_change(action, &current, "deferred", causes)?;
                            }
                        }
                    }
                    DecisionChange::Reopen => {
                        self.reopen_revision(action, &current, id, because, &basis)?;
                    }
                    // A revision already reopened is not in force: nothing
                    // is held.
                    DecisionChange::Hold if open => {}
                    DecisionChange::Hold => {
                        let held = &self.decision_series[action].on_hold;
                        let reasons = because
                            .into_iter()
                            .filter(|evidence| !held.contains(evidence))
                            .collect::<Vec<_>>();
                        if !reasons.is_empty() {
                            self.join_reopening(&current, &basis)?;
                            for evidence in &reasons {
                                self.add_pin(evidence);
                            }
                            self.decision_series
                                .get_mut(action)
                                .expect("a series")
                                .on_hold
                                .extend(reasons.iter().cloned());
                            self.journal_change(action, &current, "held", reasons)?;
                        }
                    }
                    DecisionChange::Release if !on_hold || open => {}
                    DecisionChange::Release => {
                        self.join_reopening(&current, &basis)?;
                        let deferred = self.end_hold(action);
                        self.journal_change(action, &current, "released", because)?;
                        self.reopen_revision(action, &current, id, deferred, &basis)?;
                    }
                }
            }
        }
        self.collector_effect(effect);
        Ok(())
    }

    /// `resolve`: records an outcome on a revision, changing nothing else.
    /// See spec/caveat-outcomes-0.1.md.
    #[inline(never)]
    fn resolve(
        &mut self,
        resolution: &Resolution,
        parameters: &Parameters<'_>,
        guard: &Provenance,
    ) -> Result<(), DispatchFailure> {
        let action = &resolution.action;
        let mut lineage = guard.clone();
        let revision = match &resolution.revision {
            None => self.decision_series[action]
                .current
                .clone()
                .ok_or_else(|| {
                    DispatchFailure::rejected(
                        RejectionOrigin::Evaluation,
                        RejectionCode::NotCommitted,
                        format!("cannot resolve {action}: it has no revision"),
                    )
                })?,
            Some(index) => {
                let index = self.evaluate(index, parameters)?;
                let Value::Number(k) = index.value else {
                    return Err(format!("revision({action}, …) requires a numeric index").into());
                };
                lineage.merge(&index.provenance)?;
                self.held_revision(action, k).ok_or_else(|| {
                    DispatchFailure::rejected(
                        RejectionOrigin::Evaluation,
                        RejectionCode::NotCommitted,
                        format!("cannot resolve {action}: it has no revision {k}"),
                    )
                })?
            }
        };
        let position = self.decision_series[action]
            .revisions
            .iter()
            .position(|held| held.id == revision)
            .expect("a held revision");
        let previous = self.decision_series[action].revisions[position]
            .outcome
            .clone();
        if let Some(previous) = &previous {
            // A withdrawn outcome may be corrected; any other stands.
            let withdrawn = previous
                .because
                .iter()
                .any(|evidence| self.withdrawal_of(evidence).is_some());
            if !withdrawn {
                return Err(DispatchFailure::rejected(
                    RejectionOrigin::Evaluation,
                    RejectionCode::AlreadyResolved,
                    format!(
                        "{revision} is already resolved at #{}; withdraw its evidence to correct it",
                        previous.sequence
                    ),
                ));
            }
        }
        let id = self.symbols[&revision];
        for caveat in &resolution.materialized {
            let caveat_id = self.symbols[caveat];
            let retained = self.graph.related(id, Relation::Retains, caveat_id);
            if !retained {
                return Err(DispatchFailure::rejected(
                    RejectionOrigin::Evaluation,
                    RejectionCode::NotRetained,
                    format!("{revision} does not retain {caveat}, so it cannot have materialized"),
                ));
            }
        }
        let value = self.evaluate(&resolution.value, parameters)?;
        let Value::Number(number) = value.value else {
            return Err(format!("resolve {action} requires a numeric value").into());
        };
        lineage.merge(&value.provenance)?;
        let (because, cause) =
            self.select_because(&resolution.because, "resolve", action, parameters)?;
        lineage.merge(&cause)?;
        self.inherit(
            &mut lineage,
            &self.decision_series[action]
                .selection_qualifications
                .clone(),
        )?;
        self.freeze(&mut lineage);
        if let Some(previous) = &previous {
            for evidence in &previous.because {
                self.release_pin(evidence);
            }
        }
        for evidence in &because {
            self.add_pin(evidence);
        }
        let outcome = Outcome {
            value: number,
            because: because.clone(),
            materialized: resolution.materialized.clone(),
            sequence: self.sequence,
            event: self.last_event.clone().unwrap_or_default(),
            lineage,
        };
        self.decision_series
            .get_mut(action)
            .expect("a series")
            .revisions[position]
            .outcome = Some(outcome);
        self.collector_dirty(|_| CollectorOwner::Record(revision.as_str().into()));
        self.retire_journal_entry();
        let mut cause_caveats = BTreeSet::new();
        for evidence in &because {
            cause_caveats.extend(self.qualify_core(evidence, &[])?.caveats);
        }
        let entry = JournalEntry {
            decision: action.clone(),
            commitment: revision.clone(),
            change: "resolved".into(),
            sequence: self.sequence,
            event: self.last_event.clone().unwrap_or_default(),
            agent: self.last_agent.clone(),
            elapsed: Some(self.elapsed),
            value: self
                .commitment_bases
                .get(&revision)
                .and_then(|basis| basis.value),
            because,
            caveats: cause_caveats.into_iter().map(String::from).collect(),
            permitted_by: None,
            outcome: Some(number),
            materialized: resolution.materialized.clone(),
        };
        self.pin_journal_entry(&entry);
        self.journal.push(entry);
        Ok(())
    }

    /// The evidence a `because` selector names now, in observation order,
    /// and its lineage: of a reopening, a hold, a release or an outcome.
    #[inline(never)]
    fn select_because(
        &mut self,
        because: &EvidenceSelector,
        verb: &str,
        action: &str,
        parameters: &Parameters<'_>,
    ) -> Result<(Vec<String>, Provenance), DispatchFailure> {
        Ok(match because {
            EvidenceSelector::Every(_) => unreachable!("only withdraw parses every"),
            EvidenceSelector::Named(name) => {
                let name = self.occurrence(name).to_string();
                if !self.predicate("observed", &name)? {
                    return Err(DispatchFailure::rejected(
                        RejectionOrigin::Evaluation,
                        RejectionCode::UnobservedEvidence,
                        format!(
                            "cannot {} {action} because unobserved evidence {name}",
                            verb
                        ),
                    ));
                }
                let cause = self.qualify(&name, &[])?;
                (vec![name], cause)
            }
            EvidenceSelector::Occurrence { evidence, index } => {
                let (name, lineage) = self.resolve_occurrence(evidence, index, parameters)?;
                if !self.predicate("observed", &name)? {
                    return Err(DispatchFailure::rejected(
                        RejectionOrigin::Evaluation,
                        RejectionCode::UnobservedEvidence,
                        format!(
                            "cannot {} {action} because unobserved evidence {name}",
                            verb
                        ),
                    ));
                }
                let mut cause = self.qualify(&name, &[])?;
                cause.merge(&lineage)?;
                (vec![name], cause)
            }
            EvidenceSelector::Latest(stream) => {
                if self.reading_streams[stream].current.is_none() {
                    return Err(DispatchFailure::rejected(
                        RejectionOrigin::Evaluation,
                        RejectionCode::UnobservedEvidence,
                        format!(
                            "cannot {} {action} because latest({stream}): its stream has no reading",
                            verb
                        ),
                    ));
                }
                let reading = self.latest(stream)?;
                let name = self.reading_streams[stream]
                    .current
                    .as_ref()
                    .expect("latest required an occurrence")
                    .clone();
                (vec![name], reading.provenance)
            }
            EvidenceSelector::Caveated { state, caveat } => {
                let cell = self.state_with_caveat(state, caveat)?;
                let mut selected = Vec::new();
                let mut cause = cell.value.provenance.clone();
                for evidence in &cell.grounds.evidence {
                    // These are concrete occurrence identities, not
                    // renewable aliases. Never resolve them again.
                    if self.predicate("observed", evidence)?
                        && self.qualify_core(evidence, &[])?.caveats.contains(caveat)
                    {
                        selected.push(evidence);
                        cause.merge(&self.qualify(evidence, &[])?)?;
                    }
                }
                if selected.is_empty() {
                    return Err(DispatchFailure::rejected(
                        RejectionOrigin::Evaluation,
                        RejectionCode::EmptyCaveatedSelection,
                        format!("caveated({state}, {caveat}) selects no observed evidence carrying {caveat} from the state's grounds"),
                    ));
                }
                (self.in_observation_order(selected.into_iter()), cause)
            }
        })
    }

    /// Ends `action`'s hold, if it has one, releasing what the hold pinned,
    /// and returns the reopenings it deferred.
    fn end_hold(&mut self, action: &str) -> Vec<String> {
        if self
            .decision_series
            .get(action)
            .is_none_or(|series| series.on_hold.is_empty() && series.deferred.is_empty())
        {
            return Vec::new();
        }
        let series = self.decision_series.get_mut(action).expect("a series");
        let held = std::mem::take(&mut series.on_hold);
        let deferred = std::mem::take(&mut series.deferred);
        for evidence in held.iter().chain(&deferred) {
            self.release_pin(evidence);
        }
        deferred
    }

    /// The causes in `because` that neither reopen `current` already nor
    /// are among `kept`.
    fn new_causes(
        &self,
        current: &str,
        id: NodeId,
        because: Vec<String>,
        kept: &[String],
    ) -> Vec<String> {
        let _ = current;
        because
            .into_iter()
            .filter(|evidence| {
                let from = self.symbols[evidence];
                !kept.contains(evidence) && !self.graph.related(from, Relation::Reopens, id)
            })
            .collect()
    }

    /// Adds `basis` to the record of what `current`'s reopening rests on: a
    /// reopening, and from 1.2 a hold, a deferred reopening or a release of
    /// it (spec/caveat-holds-0.1.md).
    fn join_reopening(&mut self, current: &str, basis: &Provenance) -> Result<(), DispatchFailure> {
        Self::merge_record(&mut self.reopening_qualifications, current, basis)?;
        Ok(())
    }

    /// One journal entry for a change to `current` that is not a commit,
    /// citing `because` in observation order with the caveats it carries now.
    fn journal_change(
        &mut self,
        action: &str,
        current: &str,
        change: &str,
        because: Vec<String>,
    ) -> Result<(), DispatchFailure> {
        self.retire_journal_entry();
        let mut caveats = BTreeSet::new();
        for evidence in &because {
            caveats.extend(self.qualify_core(evidence, &[])?.caveats);
        }
        let entry = JournalEntry {
            decision: action.to_string(),
            commitment: current.to_string(),
            change: change.into(),
            sequence: self.sequence,
            event: self.last_event.clone().unwrap_or_default(),
            agent: self.last_agent.clone(),
            elapsed: Some(self.elapsed),
            value: self
                .commitment_bases
                .get(current)
                .and_then(|basis| basis.value),
            because: self.in_observation_order(because.iter()),
            caveats: caveats.into_iter().map(String::from).collect(),
            permitted_by: None,
            outcome: None,
            materialized: Vec::new(),
        };
        self.pin_journal_entry(&entry);
        self.journal.push(entry);
        Ok(())
    }

    /// Reopens `current`, `id` in the graph, because of each of `because`
    /// that does not reopen it already, on `basis`: the cause's lineage, the
    /// guard and the series' selection, frozen. Nothing happens when every
    /// cause reopens it already. A reopening ends a hold, and the next
    /// revision starts with none.
    fn reopen_revision(
        &mut self,
        action: &str,
        current: &str,
        id: NodeId,
        because: Vec<String>,
        basis: &Provenance,
    ) -> Result<(), DispatchFailure> {
        let because = self.new_causes(current, id, because, &[]);
        if because.is_empty() {
            return Ok(());
        }
        // Causes reopen it, and are journaled, in the order they were first
        // observed, whatever order they arrive in: a withdrawal breaking
        // through a hold names its cause before the deferred ones, and a hold
        // defers causes in the order they come (D021).
        let because = self.in_observation_order(because.iter());
        self.end_hold(action);
        let current = current.to_string();
        self.collector_reopens(&current, because.iter().map(String::as_str));
        self.clear_predicate_dependency("reopened", &current);
        self.join_reopening(&current, basis)?;
        // Reported before the reopen that adds the entry.
        self.retire_journal_entry();
        let mut caveats = BTreeSet::new();
        for evidence in &because {
            caveats.extend(
                self.qualify_core(evidence, &[])?
                    .caveats
                    .into_iter()
                    .map(String::from),
            );
            self.reopen_commitment(id, self.symbols[evidence]);
            self.effects.push(EffectReport::Reopen {
                action: current.clone(),
                because: evidence.clone(),
            });
        }
        let entry = JournalEntry {
            decision: action.to_string(),
            commitment: current.clone(),
            change: "reopened".into(),
            sequence: self.sequence,
            event: self.last_event.clone().unwrap_or_default(),
            agent: self.last_agent.clone(),
            elapsed: Some(self.elapsed),
            value: self
                .commitment_bases
                .get(&current)
                .and_then(|basis| basis.value),
            because,
            caveats: caveats.into_iter().collect(),
            permitted_by: None,
            outcome: None,
            materialized: Vec::new(),
        };
        self.pin_journal_entry(&entry);
        self.journal.push(entry);
        Ok(())
    }

    /// How many take-backs name `caveat` and `occurrence`. A take-back names
    /// them by name, and a name has one node. Each takes back one relation:
    /// its first ones in graph order, since a take-back marks the one live
    /// relation and a qualify adds one only when none is live. Nothing in a
    /// program that has taken nothing back. See spec/caveat-take-back-0.1.md.
    fn take_backs_naming(&self, caveat: NodeId, occurrence: NodeId) -> usize {
        if self.taken_back.is_empty() {
            return 0;
        }
        let count = match (
            self.symbols.name_of(caveat),
            self.symbols.name_of(occurrence),
        ) {
            (Some(caveat), Some(occurrence)) => self.taken_back.count(caveat, occurrence),
            _ => 0,
        };
        debug_assert_eq!(
            count,
            self.taken_back
                .iter()
                .filter(|record| {
                    self.symbols.get(&record.caveat) == Some(&caveat)
                        && self.symbols.get(&record.evidence) == Some(&occurrence)
                })
                .count(),
            "take-back counts by node"
        );
        count
    }

    /// Whether `caveat qualifies occurrence` through a relation no take-back
    /// has marked.
    fn has_live_relation(&self, caveat: NodeId, occurrence: NodeId) -> bool {
        let relations = self
            .graph
            .qualifiers(occurrence)
            .iter()
            .filter(|link| link.other == caveat)
            .count();
        relations > self.take_backs_naming(caveat, occurrence)
    }

    /// A record holds the take-back caveats it carries: reading it back keeps
    /// them. Nothing in a program that does not take back.
    fn freeze(&self, provenance: &mut Provenance) {
        if !self.take_back_caveats.is_empty() {
            provenance.keep(self.take_back_caveats.iter());
        }
    }

    /// An observation's or predicate's qualification, as its record holds it.
    /// It keeps the take-back caveats it carries except those it takes
    /// through a live relation of evidence it holds: those stay live, so a
    /// take-back reaches them as it reaches the evidence (D012).
    fn freeze_observation(&self, provenance: &mut Provenance) {
        if self.take_back_caveats.is_empty() {
            return;
        }
        let live = self
            .take_back_caveats
            .iter()
            .filter(|caveat| {
                !provenance.kept.contains(*caveat)
                    && self.symbols.get(caveat).is_some_and(|&from| {
                        provenance.evidence.iter().any(|name| {
                            self.symbols
                                .get(name.as_str())
                                .is_some_and(|&to| self.has_live_relation(from, to))
                        })
                    })
            })
            .cloned()
            .collect::<BTreeSet<_>>();
        provenance.keep(self.take_back_caveats.difference(&live));
    }

    /// `provenance` as a record holds it, copied only when that differs.
    fn frozen<'a>(&self, provenance: &'a Provenance) -> std::borrow::Cow<'a, Provenance> {
        if self.take_back_caveats.is_empty() {
            return std::borrow::Cow::Borrowed(provenance);
        }
        let mut copy = provenance.clone();
        self.freeze(&mut copy);
        std::borrow::Cow::Owned(copy)
    }

    /// `unqualify EVIDENCE with CAVEAT`: mark the live relation of each held
    /// occurrence, then take the caveat from each current value that no
    /// longer has it live and does not keep it. See
    /// spec/caveat-take-back-0.1.md, "Meaning".
    fn take_back(
        &mut self,
        evidence: &str,
        caveat: &str,
        only: Option<&str>,
    ) -> Result<(), String> {
        let from = self.symbols[caveat];
        // `only` is one occurrence of the evidence, or a reading of the
        // stream `unqualify latest(…)` names.
        let occurrences = match (only, self.renewals.get(evidence)) {
            (Some(only), _) => vec![only.to_string()],
            (None, Some(renewal)) => renewal
                .occurrences
                .iter()
                .map(|name| name.as_str().to_owned())
                .collect(),
            (None, None) => std::iter::once(evidence.to_string())
                .chain(
                    self.reinstatements
                        .non_renewable_occurrences(evidence)
                        .map(str::to_owned),
                )
                .collect(),
        };
        let marked = occurrences
            .into_iter()
            .filter(|occurrence| {
                !self.is_retired(occurrence)
                    && self
                        .symbols
                        .get(occurrence)
                        .is_some_and(|&to| self.has_live_relation(from, to))
            })
            .collect::<Vec<_>>();
        if marked.is_empty() {
            return Ok(());
        }
        let event = self.last_event.clone().unwrap_or_default();
        for occurrence in &marked {
            self.push_take_back(TakeBack {
                evidence: occurrence.clone(),
                caveat: caveat.to_string(),
                sequence: self.sequence,
                event: event.clone(),
                agent: self.last_agent.clone(),
            });
        }
        // An observation's or predicate's record holds what it took through a
        // live relation only while that relation is live (D012).
        let unkept = |lineage: &Provenance| {
            lineage.caveats.contains(caveat)
                && !lineage.kept.contains(caveat)
                && marked
                    .iter()
                    .any(|occurrence| lineage.evidence.contains(occurrence))
                && !lineage.evidence.iter().any(|name| {
                    self.symbols
                        .get(name.as_str())
                        .is_some_and(|&id| self.has_live_relation(from, id))
                })
        };
        let observations = self
            .observation_qualifications
            .iter()
            .filter(|(_, lineage)| unkept(lineage))
            .map(|(name, _)| name.to_string())
            .collect::<Vec<_>>();
        let examinations = self
            .examination_qualifications
            .iter()
            .filter(|(_, lineage)| unkept(lineage))
            .map(|(name, _)| name.to_string())
            .collect::<Vec<_>>();
        let predicates = self
            .predicate_qualifications
            .iter()
            .flat_map(|(kind, targets)| {
                targets
                    .iter()
                    .filter(|(_, lineage)| unkept(lineage))
                    .map(move |(name, _)| (kind.clone(), name.clone()))
            })
            .collect::<Vec<_>>();
        // Current values only, as a qualify, and their grounds on the same
        // test over the grounds' own evidence. Commitment bases and grounds,
        // reading archives and the journal keep what they recorded.
        let states = (0..self.states.len())
            .map(|slot| {
                let cell = &self.states.cells[slot];
                (slot, unkept(&cell.value.provenance), unkept(&cell.grounds))
            })
            .filter(|&(_, in_value, in_grounds)| in_value || in_grounds)
            .collect::<Vec<_>>();
        for name in observations {
            self.observation_qualifications
                .get_mut(&name)
                .expect("listed above")
                .caveats
                .remove(caveat);
        }
        for name in examinations {
            self.examination_qualifications
                .get_mut(&name)
                .expect("listed above")
                .caveats
                .remove(caveat);
        }
        for (kind, name) in predicates {
            Arc::make_mut(&mut self.predicate_qualifications)
                .get_mut(&kind)
                .and_then(|targets| targets.get_mut(&name))
                .expect("listed above")
                .caveats
                .remove(caveat);
        }
        for (slot, in_value, in_grounds) in states {
            self.collector_dirty(|session| {
                CollectorOwner::State(session.states.names[slot].as_str().into())
            });
            let cell = self.states.cell_mut(slot);
            if in_value {
                cell.value.provenance.caveats.remove(caveat);
            }
            if in_grounds {
                cell.grounds.caveats.remove(caveat);
            }
        }
        self.effects.push(EffectReport::Unqualify {
            evidence: evidence.to_string(),
            caveat: caveat.to_string(),
            occurrences: marked,
        });
        Ok(())
    }

    /// A caveat learned late, applied to one occurrence of evidence: see
    /// spec/caveat-late-qualification-0.1.md.
    fn apply_qualification(
        &mut self,
        evidence: &str,
        caveat: &str,
        guard: &Provenance,
    ) -> Result<(), EvalError> {
        let (from, to) = (self.symbols[caveat], self.symbols[evidence]);
        // Once per live relation: after a take-back, qualifying again adds a
        // new one. See spec/caveat-take-back-0.1.md.
        if !self.has_live_relation(from, to) {
            self.relate(from, Relation::Qualifies, to);
        }
        // The caveat and whatever qualifies it, as `qualified` inherits.
        let added = Provenance::from_shared(
            [],
            std::iter::once(self.record_name(from, caveat)).chain(self.incoming_caveats([from], 1)),
        )?;
        // Current values only. Commitment bases and grounds, reading
        // archives and the journal record what was known then.
        for slot in 0..self.states.len() {
            let cell = &self.states.cells[slot];
            let in_value = cell.value.provenance.evidence.contains(evidence);
            let in_grounds = cell.grounds.evidence.contains(evidence);
            if !(in_value || in_grounds) {
                continue;
            }
            self.collector_dirty(|session| {
                CollectorOwner::State(session.states.names[slot].as_str().into())
            });
            // Merged on copies first: a cell that already holds all of it is
            // left as it is, rather than copied to write the same lineage.
            let cell = &self.states.cells[slot];
            let value = if in_value {
                let mut value = cell.value.provenance.clone();
                value.merge(&added)?;
                value.merge(guard)?;
                Some(value).filter(|value| *value != cell.value.provenance)
            } else {
                None
            };
            let grounds = if in_grounds {
                cell.grounds.merged(&added)?
            } else {
                None
            };
            if value.is_some() || grounds.is_some() {
                let cell = self.states.cell_mut(slot);
                if let Some(value) = value {
                    cell.value.provenance = value;
                }
                if let Some(grounds) = grounds {
                    cell.grounds = grounds;
                }
            }
        }
        // An observation's or predicate's record lists what its guard read,
        // so a later read through it sees the caveat a current value gains.
        // A take-back removes it the same way (D012, D014).
        let listed = |lineage: &Provenance| lineage.evidence.contains(evidence);
        if self.observation_qualifications.values().any(listed)
            || self.examination_qualifications.values().any(listed)
            || self
                .predicate_qualifications
                .values()
                .any(|targets| targets.values().any(listed))
        {
            // Every record merged into lists the evidence, so the caveat's
            // route through it is live: freeze against it as well as the
            // guard, or the caveat is wrongly kept (D020).
            let mut lineage = added
                .union(guard)?
                .union(&Provenance::from_names([evidence.to_string()], [])?)?;
            self.freeze_observation(&mut lineage);
            // Each record whose qualification gains the lineage's evidence
            // references it, so the withdrawal collector must recount that
            // record's references before departure runs (D016).
            // Merged on copies first, in the same order: only a record the
            // lineage adds to is written, and a map none of whose records
            // changes is not copied. Only an active collector needs to be told.
            let collector_active = self.collector.is_active();
            let mut changed = BTreeSet::new();
            let mut change = |name: &str| {
                if collector_active {
                    changed.insert(Name::from(name));
                }
            };
            let mut observations = Vec::new();
            for (name, record) in self.observation_qualifications.iter() {
                if listed(record) {
                    if let Some(merged) = record.merged(&lineage)? {
                        observations.push((name.to_string(), merged));
                    }
                    change(name);
                }
            }
            let mut examinations = Vec::new();
            for (name, record) in self.examination_qualifications.iter() {
                if listed(record) {
                    if let Some(merged) = record.merged(&lineage)? {
                        examinations.push((name.to_string(), merged));
                    }
                    change(name);
                }
            }
            let mut predicates = Vec::new();
            for (kind, targets) in self.predicate_qualifications.iter() {
                for (name, record) in targets {
                    if listed(record) {
                        if let Some(merged) = record.merged(&lineage)? {
                            predicates.push((kind.clone(), name.clone(), merged));
                        }
                        change(name);
                    }
                }
            }
            Self::replace_records(&mut self.observation_qualifications, observations);
            Self::replace_records(&mut self.examination_qualifications, examinations);
            if !predicates.is_empty() {
                let records = Arc::make_mut(&mut self.predicate_qualifications);
                for (kind, name, merged) in predicates {
                    *records
                        .get_mut(&kind)
                        .and_then(|targets| targets.get_mut(&name))
                        .expect("listed above") = merged;
                }
            }
            for name in changed {
                self.collector_dirty(|_| CollectorOwner::Record(name));
            }
        }
        self.effects.push(EffectReport::Qualify {
            evidence: evidence.to_string(),
            caveat: caveat.to_string(),
        });
        Ok(())
    }

    /// Apply every scheduled qualification whose time has come, in the order
    /// they were scheduled.
    fn apply_due_qualifications(&mut self) -> Result<(), EvalError> {
        let elapsed = self.elapsed;
        let due = |scheduled: &ScheduledQualification| {
            elapsed - scheduled.scheduled_at >= scheduled.after
        };
        if !self.scheduled.iter().any(due) {
            return Ok(());
        }
        let (now, later): (Vec<_>, Vec<_>) = self.scheduled.iter().cloned().partition(due);
        self.scheduled = Arc::new(later);
        for scheduled in now {
            self.collector_schedule(&scheduled, false);
            self.release_pin(&scheduled.evidence);
            self.apply_qualification(&scheduled.evidence, &scheduled.caveat, &scheduled.guard)?;
        }
        Ok(())
    }

    /// What a source name means now: the current occurrence of renewable
    /// or reinstated evidence, and the name itself for everything else.
    fn occurrence<'a>(&'a self, name: &'a str) -> &'a str {
        if let Some(renewal) = self.renewals.get(name) {
            consult(|record| record.renewals.push(consulted_key("", name)));
            return renewal.occurrences.last().map_or(name, Name::as_str);
        }
        if !self.reinstatable_evidence.is_empty() && self.reinstatable_evidence.contains(name) {
            consult(|record| record.renewals.push(consulted_key("", name)));
            if let Some(latest) = self.reinstatements.latest_non_renewable(name) {
                return latest;
            }
        }
        name
    }

    /// A predicate's target as the source names it, resolved: predicates on
    /// evidence mean its current occurrence.
    /// A program that withdraws has the built-in caveat `withdrawn`, and may
    /// not declare, apply or examine it any other way.
    fn declare_withdrawal_caveat(&mut self) -> Result<(), String> {
        let withdraws = self
            .rules
            .iter()
            .map(|rule| &rule.effect)
            .chain(
                self.procedures
                    .values()
                    .flat_map(|procedure| procedure.body.iter().map(|step| &step.effect)),
            )
            .any(|effect| matches!(effect, Effect::Withdraw { .. }));
        if !withdraws {
            return Ok(());
        }
        if self.symbols.contains_key(WITHDRAWN)
            || self.states.contains_key(WITHDRAWN)
            || self.constants.contains_key(WITHDRAWN)
            || self.reading_streams.contains_key(WITHDRAWN)
            || self.decision_series.contains_key(WITHDRAWN)
        {
            return Err(
                "withdrawn is the caveat a withdrawal applies; a program that withdraws cannot declare it"
                    .into(),
            );
        }
        self.add_named_caveat(
            WITHDRAWN.into(),
            "withdrawn: the observation is no longer stood behind",
            Consequence::Material,
        );
        Ok(())
    }

    /// Each foreclosed action is a series or a plain commitment some `commit`
    /// names. See spec/caveat-foreclosure-0.1.md, "Syntax".
    fn check_foreclosures(&self) -> Result<(), String> {
        let committed = self
            .rules
            .iter()
            .map(|rule| &rule.effect)
            .chain(
                self.procedures
                    .values()
                    .flat_map(|procedure| procedure.body.iter().map(|step| &step.effect)),
            )
            .filter_map(|effect| match effect {
                Effect::Commit { action, .. } => Some(action.as_str()),
                _ => None,
            })
            .collect::<HashSet<_>>();
        for (series, forecloses) in self.irreversible.iter().chain(self.foreclosures.iter()) {
            for action in forecloses {
                if !self.decision_series.contains_key(action)
                    && !committed.contains(action.as_str())
                {
                    return Err(format!(
                        "{series} forecloses {action}, which is not a decision"
                    ));
                }
            }
        }
        Ok(())
    }

    /// The revision that forecloses `action`, if any: a committed
    /// irreversible revision, or the current revision of a reversible series
    /// while it is in force (committed and not reopened). The earliest by
    /// sequence, then by series name. See spec/caveat-foreclosure-0.2.md.
    fn foreclosing(&self, action: &str) -> Option<&str> {
        let closes = |forecloses: &Vec<String>| forecloses.iter().any(|closed| closed == action);
        let irreversible = self
            .irreversible
            .iter()
            .filter(|(_, forecloses)| closes(forecloses))
            .filter_map(|(name, _)| {
                Some((name, self.decision_series.get(name)?.revisions.first()?))
            });
        let in_force = self
            .foreclosures
            .iter()
            .filter(|(_, forecloses)| closes(forecloses))
            .filter_map(|(name, _)| {
                let series = self.decision_series.get(name)?;
                let current = series.current.as_deref()?;
                if self.is_open(current) {
                    return None;
                }
                Some((
                    name,
                    series
                        .revisions
                        .iter()
                        .find(|revision| revision.id == current)?,
                ))
            });
        irreversible
            .chain(in_force)
            .min_by(|(a, first), (b, second)| {
                first.sequence.cmp(&second.sequence).then_with(|| a.cmp(b))
            })
            .map(|(_, revision)| revision.id.as_str())
    }

    /// Whether a commitment is reopened.
    fn is_open(&self, commitment: &str) -> bool {
        matches!(
            self.symbols
                .get(commitment)
                .and_then(|id| self.graph.nodes.get(id)),
            Some(NodeKind::Commitment { open: true, .. })
        )
    }

    /// Every `unqualify` of a program, after procedures are specialized.
    fn take_back_effects(&self) -> impl Iterator<Item = (&str, &str)> {
        self.program_effects().filter_map(|effect| match effect {
            Effect::Unqualify {
                evidence, caveat, ..
            } => Some((evidence.as_str(), caveat.as_str())),
            _ => None,
        })
    }

    fn program_effects(&self) -> impl Iterator<Item = &Effect> {
        self.rules.iter().map(|rule| &rule.effect).chain(
            self.procedures
                .values()
                .flat_map(|procedure| procedure.body.iter().map(|step| &step.effect)),
        )
    }

    /// The caveats a program takes back, and the rules that make a take-back
    /// exact: see spec/caveat-take-back-0.1.md, "What a take-back caveat may
    /// not do". Uses in rules, procedures and bindings are refused when they
    /// are validated; state initializers name theirs in `extras`.
    fn declare_take_backs(&mut self, extras: &BTreeSet<String>) -> Result<(), String> {
        let mut caveats = BTreeSet::new();
        for (evidence, caveat) in self.take_back_effects() {
            if let Some(stream) = self.reading_streams.get(evidence) {
                // Only `unqualify latest(STREAM)` names a stream. Its readings
                // copy the template's caveats, so a caveat it takes back is
                // never put on the template: see spec/caveat-latest-0.1.md.
                if self.program_effects().any(|effect| {
                    matches!(effect, Effect::Qualify { evidence: target, caveat: added, .. }
                        if *target == stream.template && added == caveat)
                }) {
                    return Err(format!(
                        "unqualify latest({evidence}) with {caveat}: qualify {} with {caveat} puts it on the template, whose caveats every reading copies",
                        stream.template
                    ));
                }
            } else {
                self.require_kind(evidence, "evidence")
                    .map_err(|error| format!("unqualify {evidence} with {caveat}: {error}"))?;
            }
            self.require_kind(caveat, "caveat")
                .map_err(|error| format!("unqualify {evidence} with {caveat}: {error}"))?;
            if let Some((stream, _)) = self
                .reading_streams
                .iter()
                .find(|(_, stream)| stream.template == evidence)
            {
                return Err(format!(
                    "unqualify {evidence} with {caveat}: {evidence} is the template of reading stream {stream}, whose readings copy its caveats"
                ));
            }
            if caveat == WITHDRAWN && self.withdraws() {
                return Err(
                    "unqualify cannot take back withdrawn: nothing undoes a withdrawal".into(),
                );
            }
            caveats.insert(caveat.to_string());
        }
        // Every edge is declared while the program loads.
        for caveat in &caveats {
            let id = self.symbols[caveat];
            for edge in self
                .graph
                .edges
                .iter()
                .filter(|edge| edge.relation == Relation::Qualifies)
            {
                if edge.from == id {
                    return Err(format!(
                        "{caveat} is taken back by unqualify, so a declaration cannot apply it; apply it with qualify"
                    ));
                }
                if edge.to == id {
                    return Err(format!(
                        "{caveat} is taken back by unqualify, so a declared caveat cannot qualify it"
                    ));
                }
            }
            if extras.contains(caveat) {
                return Err(format!(
                    "qualified cannot name {caveat}: it is taken back by unqualify, so only qualify applies it"
                ));
            }
        }
        self.take_back_caveats = Arc::new(caveats);
        self.late_caveats = Arc::new(
            self.program_effects()
                .filter_map(|effect| match effect {
                    Effect::Qualify { caveat, .. } => Some(caveat.clone()),
                    _ => None,
                })
                .collect(),
        );
        let mut nodes = self
            .late_caveats
            .iter()
            .filter_map(|caveat| self.symbols.get(caveat).map(|&id| (id, caveat.clone())))
            .collect::<Vec<_>>();
        nodes.sort_unstable();
        self.late_caveat_nodes = Arc::new(nodes);
        Ok(())
    }

    /// Record whether this program has any `reinstate` effect and which
    /// declared evidence names it targets, before rules are validated.
    /// See spec/caveat-reinstatement-0.1.md.
    fn declare_reinstatements(&mut self) {
        let mut has_reinstate = false;
        let mut targets = BTreeSet::new();
        for effect in self.program_effects() {
            if let Effect::Reinstate { evidence, .. } = effect {
                has_reinstate = true;
                if self.require_kind(evidence, "evidence").is_ok()
                    && !self
                        .reading_streams
                        .values()
                        .any(|stream| stream.template == *evidence)
                {
                    targets.insert(evidence.clone());
                }
            }
        }
        self.has_reinstate = has_reinstate;
        self.reinstatable_evidence = Arc::new(targets);
    }

    fn not_a_take_back_caveat(&self, caveat: &str, place: &str) -> Result<(), String> {
        if self.take_back_caveats.contains(caveat) {
            return Err(format!(
                "{place} cannot name {caveat}: it is taken back by unqualify, so only qualify applies it"
            ));
        }
        Ok(())
    }

    fn not_the_withdrawal_caveat(&self, caveat: &str, place: &str) -> Result<(), String> {
        if caveat == WITHDRAWN && self.withdraws() {
            return Err(format!(
                "{place} cannot apply withdrawn: only withdraw applies it"
            ));
        }
        Ok(())
    }

    /// Whether this program has the built-in `withdrawn` caveat.
    fn withdraws(&self) -> bool {
        self.symbols.get(WITHDRAWN).is_some_and(|id| {
            matches!(self.graph.nodes.get(id), Some(NodeKind::Caveat { .. }))
                && self
                    .rules
                    .iter()
                    .map(|rule| &rule.effect)
                    .chain(
                        self.procedures
                            .values()
                            .flat_map(|procedure| procedure.body.iter().map(|step| &step.effect)),
                    )
                    .any(|effect| matches!(effect, Effect::Withdraw { .. }))
        })
    }

    /// The occurrence a withdrawal names now: named evidence's current
    /// occurrence, or the stream's current reading.
    /// Withdraw one observed occurrence for an observed reason, unless it is
    /// withdrawn already. See spec/caveat-withdrawal-0.1.md.
    fn withdraw_occurrence(
        &mut self,
        evidence: String,
        because: &str,
        guard: &Provenance,
    ) -> Result<(), DispatchFailure> {
        if self
            .withdrawals
            .iter()
            .any(|withdrawal| withdrawal.evidence == evidence)
        {
            return Ok(());
        }
        let because = because.to_string();
        self.add_pin(&because);
        if self.windowed() {
            Arc::make_mut(&mut self.withdrawal_reasons).insert(evidence.clone(), because.clone());
            self.collector_withdrawal(&evidence, &because, true);
        }
        self.push_withdrawal(Withdrawal {
            evidence: evidence.clone(),
            because: because.clone(),
            sequence: self.sequence,
            event: self.last_event.clone().unwrap_or_default(),
            agent: self.last_agent.clone(),
        });
        self.apply_qualification(&evidence, WITHDRAWN, guard)?;
        // apply_qualification reported a qualify: this is a withdrawal.
        self.effects.pop();
        self.effects
            .push(EffectReport::Withdraw { evidence, because });
        Ok(())
    }

    /// The first occurrence of this confirmation. Reinstatement stands
    /// behind the same observation; only a real renewal starts another.
    /// For windowed evidence the first reinstatement pins that origin, so
    /// intermediate occurrences can depart without changing the answer.
    fn confirmation_origin<'a>(&'a self, evidence: &'a str) -> &'a str {
        let Some(renewal) = self.renewals.get(evidence) else {
            return evidence;
        };
        let current = self.occurrence(evidence);
        if self.reinstatements.reason_of(current).is_none() {
            return current;
        }
        let reinstated: HashSet<_> = self
            .reinstatements
            .iter()
            .filter(|r| r.evidence == evidence)
            .map(|r| r.occurrence.as_str())
            .collect();
        renewal
            .occurrences
            .iter()
            .rev()
            .map(Name::as_str)
            .find(|name| !reinstated.contains(name))
            .unwrap_or(evidence)
    }

    // Called with the current observation's origin and a held reason.
    // Respect literal declarations such as `p@2` (D102).
    fn same_confirmation(&self, evidence: &str, origin: &str, reason: &str) -> bool {
        if reason == origin {
            return true;
        }
        if !self.reinstatable_evidence.contains(evidence) {
            return false;
        }
        let first = self.record_parts(origin).map_or(1, |(_, n)| n);
        self.record_parts(reason)
            .is_some_and(|(base, n)| base == evidence && n > first)
    }

    fn release_confirmation(&mut self, evidence: &str) {
        let origin = self.confirmation_origin(evidence).to_owned();
        let mut spent = Vec::new();
        for (commitment, reasons) in self.retention_reasons.iter() {
            for reason in reasons.values() {
                if self.same_confirmation(evidence, &origin, reason) {
                    // One pin per retained caveat, even on a shared reason.
                    spent.push(commitment.clone());
                }
            }
        }
        for commitment in spent {
            self.release_pin(&commitment);
        }
        if self.windows.contains(evidence) && origin != self.occurrence(evidence) {
            self.release_pin(&origin);
        }
    }

    /// Reinstate withdrawn evidence by creating a new occurrence carrying the
    /// withdrawn occurrence's stance and live non-`withdrawn` caveats, grounded
    /// on `because`. Kept out of `apply_effect`'s stack frame so deep procedure
    /// calls do not grow their debug frame. See spec/caveat-reinstatement-0.1.md.
    #[inline(never)]
    fn reinstate_evidence(
        &mut self,
        evidence: &str,
        because: &str,
        guard: &Provenance,
    ) -> Result<(), DispatchFailure> {
        let target = self.occurrence(evidence).to_string();
        let reason = self.occurrence(because).to_string();
        if !self.predicate("observed", &reason)? {
            return Err(DispatchFailure::rejected(
                RejectionOrigin::Evaluation,
                RejectionCode::UnobservedEvidence,
                format!("cannot reinstate {target} because unobserved evidence {reason}"),
            ));
        }
        if self.find_withdrawal(&target).is_none() {
            return Ok(());
        }
        if self.find_withdrawal(&reason).is_some() {
            return Err(DispatchFailure::rejected(
                RejectionOrigin::Evaluation,
                RejectionCode::WithdrawnReason,
                format!("cannot reinstate {target} because withdrawn evidence {reason}"),
            ));
        }
        let renewable = self.renewals.contains_key(evidence);
        let ordinal = if renewable {
            self.history_room(evidence)?;
            self.next_renewal_ordinal(evidence)
        } else {
            let count = self
                .reinstatements
                .non_renewable_occurrences(evidence)
                .count();
            if count >= MAX_NON_RENEWABLE_REINSTATEMENTS {
                return Err(DispatchFailure::rejected(
                    RejectionOrigin::Limit,
                    RejectionCode::RenewalLimit,
                    format!(
                        "reinstatement of {evidence} reached its limit {MAX_NON_RENEWABLE_REINSTATEMENTS}"
                    ),
                ));
            }
            count + 2
        };
        let name = format!("{evidence}@{ordinal}");
        if self.symbols.contains_key(&name) {
            return Err(DispatchFailure::rejected(
                RejectionOrigin::Limit,
                RejectionCode::RenewalLimit,
                format!("generated occurrence {name} already exists"),
            ));
        }
        if renewable {
            self.retire_oldest(evidence);
        }
        let old_id = self.symbols[&target];
        // Repeated declarations are legal. A generated occurrence has
        // only one live edge for each distinct stance, in original order.
        let mut stances = Vec::new();
        let mut seen = HashSet::default();
        for link in self.graph.stance(old_id) {
            if seen.insert((link.relation as u8, link.other)) {
                stances.push((link.relation, link.other));
            }
        }
        let withdrawn_id = self.symbols.get(WITHDRAWN).copied();
        let mut inherited_caveats = Vec::new();
        for link in self.graph.qualifiers(old_id) {
            if Some(link.other) == withdrawn_id {
                continue;
            }
            if matches!(
                self.graph.nodes.get(&link.other),
                Some(NodeKind::Caveat { .. })
            ) && self.has_live_relation(link.other, old_id)
                && !inherited_caveats.contains(&link.other)
            {
                inherited_caveats.push(link.other);
            }
        }
        let NodeKind::Evidence {
            description,
            source,
        } = self.graph.nodes[&self.symbols[evidence]].clone()
        else {
            unreachable!("validated reinstatable evidence")
        };
        let new_id = self.add_named(
            name.clone(),
            NodeKind::Evidence {
                description: format!("{description} (occurrence {ordinal})"),
                source,
            },
        );
        self.record_observation(new_id, stances.is_empty());
        for (relation, claim) in stances {
            self.relate(new_id, relation, claim);
        }
        for caveat in inherited_caveats {
            self.relate(caveat, Relation::Qualifies, new_id);
        }
        let mut observation = guard.clone();
        self.freeze_observation(&mut observation);
        self.observation_qualifications
            .insert(name.clone(), observation);
        if renewable {
            if self.windows.contains(evidence)
                && self.once_evidence.contains(evidence)
                && self.reinstatements.reason_of(&target).is_none()
            {
                self.add_pin(&target);
            }
            Arc::make_mut(&mut self.renewals)
                .get_mut(evidence)
                .expect("validated renewable evidence")
                .occurrences
                .push(Name::from(&name));
        }
        let record = Reinstatement {
            evidence: evidence.to_string(),
            occurrence: name.clone(),
            because: reason.clone(),
            sequence: self.sequence,
            event: self.last_event.clone().unwrap_or_default(),
            agent: self.last_agent.clone(),
        };
        self.add_pin(&reason);
        if self.windowed() {
            Arc::make_mut(&mut self.reinstatement_reasons).insert(name.clone(), reason.clone());
        }
        self.push_reinstatement(record);
        self.effects.push(EffectReport::Reinstate {
            evidence: evidence.to_string(),
            occurrence: name,
            because: reason,
        });
        Ok(())
    }

    /// What `withdraw every NAME` lists: a reading stream's held readings,
    /// oldest first; or evidence's held occurrences, first to current, then
    /// the held readings of each stream that reads from it, in name order.
    /// Only observed ones. See spec/caveat-untrusted-sources-0.1.md.
    fn every_occurrence(&self, name: &str) -> Result<Vec<String>, String> {
        let mut listed = Vec::new();
        let streams = if self.reading_streams.contains_key(name) {
            vec![name]
        } else {
            match self.renewals.get(name) {
                Some(renewal) => listed.extend(
                    renewal
                        .occurrences
                        .iter()
                        .map(|name| name.as_str().to_owned()),
                ),
                None => {
                    listed.push(name.to_string());
                    listed.extend(
                        self.reinstatements
                            .non_renewable_occurrences(name)
                            .map(str::to_owned),
                    );
                }
            }
            self.reading_streams
                .iter()
                .filter(|(_, stream)| stream.template == name)
                .map(|(stream, _)| stream)
                .collect()
        };
        for stream in streams {
            listed.extend(
                self.reading_streams[stream]
                    .occurrences
                    .iter()
                    .map(|reading| reading.id.clone()),
            );
        }
        let mut held = Vec::with_capacity(listed.len());
        for occurrence in listed {
            if !self.is_retired(&occurrence) && self.predicate("observed", &occurrence)? {
                held.push(occurrence);
            }
        }
        Ok(held)
    }

    fn withdrawal_target(&self, target: &EvidenceSelector) -> Option<String> {
        match target {
            EvidenceSelector::Named(evidence) => Some(self.occurrence(evidence).to_string()),
            EvidenceSelector::Latest(stream) => self.reading_streams[stream].current.clone(),
            // Resolved when the effect runs; see `resolve_occurrence`.
            EvidenceSelector::Caveated { .. }
            | EvidenceSelector::Occurrence { .. }
            | EvidenceSelector::Every(_) => None,
        }
    }

    /// Declared reopening triggers for a reading just recorded: each watching
    /// series, in name order, runs `when committed(D) and not reopened(D)
    /// reopen D because latest(STREAM)` with the sample's guard, as that
    /// authored step would. See spec/caveat-reopening-triggers-0.1.md.
    fn run_reopening_triggers(
        &mut self,
        stream: &str,
        stance: Option<&(Relation, String)>,
        changed: bool,
        parameters: &Parameters<'_>,
        guard: &Provenance,
        budget: &mut ExecutionBudget,
    ) -> Result<(), DispatchFailure> {
        if self.reopening_triggers_by_stream.is_empty() {
            return Ok(());
        }
        let by_stream = Arc::clone(&self.reopening_triggers_by_stream);
        let Some(entries) = by_stream.get(stream) else {
            return Ok(());
        };
        let triggers = Arc::clone(&self.reopening_triggers);
        for (index, reopen) in entries {
            let (_, watching, condition) = &triggers[*index];
            if !watching
                .iter()
                .any(|trigger| trigger.matches_stream_changed(stream, stance, changed))
            {
                continue;
            }
            self.execute_guarded_effect(condition, reopen, parameters, guard, budget)?;
        }
        Ok(())
    }

    /// Declared evidence reopening triggers for newly observed evidence: each
    /// watching series, in name order, runs `when committed(D) and not
    /// reopened(D) reopen D because EVIDENCE` with the reveal's guard. See
    /// spec/caveat-evidence-triggers-0.1.md.
    fn run_evidence_reopening_triggers(
        &mut self,
        evidence: &str,
        relation: Relation,
        claim: &str,
        parameters: &Parameters<'_>,
        guard: &Provenance,
        budget: &mut ExecutionBudget,
    ) -> Result<(), DispatchFailure> {
        if self.reopening_triggers_by_claim.is_empty() {
            return Ok(());
        }
        let by_claim = Arc::clone(&self.reopening_triggers_by_claim);
        let Some(entries) = by_claim.get(claim) else {
            return Ok(());
        };
        let triggers = Arc::clone(&self.reopening_triggers);
        for &index in entries {
            let (series, watching, condition) = &triggers[index];
            if !watching
                .iter()
                .any(|trigger| trigger.matches_reveal(relation, claim))
            {
                continue;
            }
            let reopen = Effect::Reopen {
                action: series.clone(),
                because: EvidenceSelector::Named(evidence.to_string()),
                form: DecisionChange::Reopen,
            };
            self.execute_guarded_effect(condition, &reopen, parameters, guard, budget)?;
        }
        Ok(())
    }

    /// A `permitted by` clause, when its commit runs. A missing, withdrawn or
    /// mismatched grant is a refusal; any other failure keeps its own
    /// classification. Returns the frozen record and the lineage the check
    /// read. See spec/caveat-permission-0.1.md.
    fn check_permission(
        &self,
        action: &str,
        clause: &PermissionClause,
        parameters: &Parameters<'_>,
    ) -> Result<(PermissionRecord, Provenance), DispatchFailure> {
        let refuse = |why: String| {
            DispatchFailure::rejected(
                RejectionOrigin::Policy,
                RejectionCode::NotPermitted,
                format!("commit {action} is not permitted: {why}"),
            )
        };
        let (grant, value, mut lineage) = match &clause.grant {
            EvidenceSelector::Named(evidence) => {
                let grant = self.occurrence(evidence).to_string();
                if !self.predicate("observed", &grant)? {
                    return Err(refuse(format!("{grant} is not observed")));
                }
                let lineage = self.qualify(&grant, &[])?;
                (grant, None, lineage)
            }
            EvidenceSelector::Latest(stream) => {
                // An empty stream is "no grant yet", recognised as such rather
                // than by catching the error an empty read raises.
                let Some(grant) = self.reading_streams[stream].current.clone() else {
                    return Err(refuse(format!("{stream} holds no grant yet")));
                };
                let reading = self.latest(stream)?;
                (grant, Some(reading.value), reading.provenance)
            }
            EvidenceSelector::Caveated { .. }
            | EvidenceSelector::Occurrence { .. }
            | EvidenceSelector::Every(_) => {
                return Err("permitted by names evidence or latest(STREAM)".into())
            }
        };
        let caveats = lineage
            .caveats
            .iter()
            .map(|name| name.to_string())
            .collect();
        if let Some(withdrawal) = self.withdrawal_of(&grant) {
            return Err(refuse(format!(
                "{grant} was withdrawn at #{} because {}",
                withdrawal.sequence, withdrawal.because
            )));
        }
        let scope = match &clause.scope {
            None => None,
            Some(expression) => {
                let required = self.evaluate(expression, parameters)?;
                let Value::Number(required_value) = required.value else {
                    return Err("permitted by … for requires a number".into());
                };
                lineage.merge(&required.provenance)?;
                let granted = value.expect("validated: for takes latest(STREAM)");
                if granted != required_value {
                    return Err(refuse(format!(
                        "{grant} permits {granted}, not {required_value}"
                    )));
                }
                Some(PermissionScope {
                    granted,
                    required: required_value,
                })
            }
        };
        Ok((
            PermissionRecord {
                grant,
                scope,
                caveats,
            },
            lineage,
        ))
    }

    fn withdrawal_of(&self, evidence: &str) -> Option<&Withdrawal> {
        consult(|record| record.withdrawals.push(consulted_key("", evidence)));
        self.find_withdrawal(evidence)
    }

    /// `withdrawal_of`, for a reader that notes what it consulted itself.
    fn find_withdrawal(&self, evidence: &str) -> Option<&Withdrawal> {
        self.withdrawals
            .iter()
            .find(|withdrawal| withdrawal.evidence == evidence)
    }

    /// Whether a record of a windowed history other than the journal has
    /// retired. Under `journal window` only the journal reads an entry's
    /// retirement, from `retired` (see `journal_entry_name`).
    pub(crate) fn is_retired(&self, record: &str) -> bool {
        self.retired.contains_key(record) && !self.journal_entry_name(record)
    }

    /// Whether `name` is declared evidence `retired_causes` keeps retired: a
    /// value may cite it, as it may cite a retired record (D105).
    fn retired_cause(&self, name: &str) -> bool {
        !self.retired_causes.is_empty() && self.retired_causes.contains_key(name)
    }

    /// The `retired` a snapshot and a save list: each retired record, and
    /// each declared cause `retired_causes` keeps retired (D105).
    pub(crate) fn listed_retired(&self) -> BTreeMap<String, u64> {
        let mut retired = (*self.retired).clone();
        for (name, at) in self.retired_causes.iter() {
            retired.entry(name.clone()).or_insert(*at);
        }
        retired
    }

    /// Whether `retired` and the departure candidates take `name` for one of
    /// the journal's entries, which are named `journal@K` under `journal
    /// window`. A record of a history named `journal`, or a name the program
    /// declares, may be spelled so too, but none of them retires beside a
    /// journal window: a windowed history may not be named `journal` there,
    /// and declared evidence retires only as the first occurrence of
    /// windowed renewable evidence, whose name has no `@`. So only the
    /// journal reads an entry's retirement by its name, and no record or
    /// node is looked up by it (D074, D105).
    pub(crate) fn journal_entry_name(&self, name: &str) -> bool {
        self.journal_window.is_some() && name.starts_with("journal@")
    }

    /// The index of a history's oldest live record. Retirement always takes
    /// the oldest live record, so the retired records are a prefix.
    fn live_start<T>(&self, records: &[T], id: impl Fn(&T) -> &str) -> usize {
        if self.retired.is_empty() {
            return 0;
        }
        records.partition_point(|record| self.is_retired(id(record)))
    }

    /// The record to retire before one more is added to a full window.
    fn oldest_live_beyond_window<T>(
        &self,
        records: &[T],
        id: impl Fn(&T) -> &str,
        window: usize,
    ) -> Option<String> {
        let start = self.live_start(records, &id);
        (records.len() - start >= window).then(|| id(&records[start]).to_string())
    }

    /// Room for one more record of a history: a full history without a window
    /// refuses; a windowed one refuses only past `MAX_WINDOWED_RECORDS`
    /// records, live and retired. Out of line, because `apply_effect` recurses
    /// through procedures and its frame bounds their depth.
    #[inline(never)]
    fn history_room(&self, history: &str) -> Result<(), DispatchFailure> {
        let windowed = self.windows.contains(history);
        let (held, limit, code, kind) = if let Some(stream) = self.reading_streams.get(history) {
            (
                stream.occurrences.len(),
                stream.limit,
                RejectionCode::HistoryLimit,
                0u8,
            )
        } else if let Some(series) = self.decision_series.get(history) {
            (
                series.revisions.len(),
                series.limit,
                RejectionCode::HistoryLimit,
                1u8,
            )
        } else {
            let renewal = &self.renewals[history];
            (
                renewal.occurrences.len(),
                renewal.limit,
                RejectionCode::RenewalLimit,
                2u8,
            )
        };
        if windowed && held >= MAX_WINDOWED_RECORDS {
            return Err(DispatchFailure::rejected(
                RejectionOrigin::Limit,
                code,
                format!("{history} holds its {MAX_WINDOWED_RECORDS} records, live and retired"),
            ));
        }
        if !windowed && held >= limit {
            let refusal = match kind {
                0 => format!("reading stream {history} reached its history limit {limit}"),
                1 => format!("decision series {history} reached its history limit {limit}"),
                _ => format!("renewable {history} reached its limit {limit}"),
            };
            return Err(DispatchFailure::rejected(
                RejectionOrigin::Limit,
                code,
                refusal,
            ));
        }
        Ok(())
    }

    /// Before a windowed history adds a record, retire its oldest live one if
    /// the window is full. A history without a window retires nothing.
    #[inline(never)]
    fn retire_oldest(&mut self, history: &str) {
        if !self.windows.contains(history) {
            return;
        }
        let oldest = if let Some(stream) = self.reading_streams.get(history) {
            self.oldest_live_beyond_window(&stream.occurrences, |record| &record.id, stream.limit)
        } else if let Some(series) = self.decision_series.get(history) {
            self.oldest_live_beyond_window(&series.revisions, |revision| &revision.id, series.limit)
        } else {
            let renewal = &self.renewals[history];
            self.oldest_live_beyond_window(&renewal.occurrences, Name::as_str, renewal.limit)
        };
        if let Some(oldest) = oldest {
            // A windowed series read through `revision(…)` pins only its live
            // revisions' grounds: once retired, `revision(…)` no longer names
            // it (spec/caveat-decision-windows-0.1.md).
            if self.revision_series.contains(history) {
                let released = self.commitment_grounds[&oldest]
                    .own_evidence()
                    .cloned()
                    .collect::<Vec<_>>();
                for record in released {
                    self.release_pin(&record);
                }
            }
            self.retire(history, oldest);
        }
    }

    fn retire(&mut self, history: &str, record: String) {
        self.collector.retired(&record);
        Arc::make_mut(&mut self.departure_candidates).insert(record.clone());
        Arc::make_mut(&mut self.retired).insert(record.clone(), self.sequence);
        self.effects.push(EffectReport::Retire {
            history: history.to_string(),
            record,
        });
    }

    /// Before a journal entry is added under `journal window N`. The retired
    /// entries are the journal's oldest, and `retired` holds them by name.
    fn retire_journal_entry(&mut self) {
        let Some(window) = self.journal_window else {
            return;
        };
        let index = (0..self.journal.len())
            .take_while(|index| self.retired.contains_key(&self.journal_name(*index)))
            .count();
        if self.journal.len() - index < window {
            return;
        }
        let mut released = self.journal[index]
            .because
            .iter()
            .chain(&self.journal[index].permitted_by)
            .cloned()
            .collect::<Vec<_>>();
        if self.windows.contains(&self.journal[index].decision) {
            released.push(self.journal[index].commitment.clone());
        }
        for record in released {
            self.release_pin(&record);
        }
        // No withdrawal is of an entry (one naming a record spelled like it
        // is the record's), so the collector is not told.
        let entry = self.journal_name(index);
        Arc::make_mut(&mut self.departure_candidates).insert(entry.clone());
        Arc::make_mut(&mut self.retired).insert(entry.clone(), self.sequence);
        self.effects.push(EffectReport::Retire {
            history: "journal".to_string(),
            record: entry,
        });
    }

    /// A value newly read from history carries `withdrawn` if what it rests on
    /// has since been withdrawn, and the live caveats of the evidence the
    /// record lists. The record itself is unchanged.
    fn with_current_withdrawals(
        &self,
        mut provenance: Provenance,
    ) -> Result<Provenance, EvalError> {
        // Both what is withdrawn and the late caveats are read for the
        // evidence the record lists, which `read_live` leaves as it is.
        consult(|record| {
            if !provenance.evidence.is_empty() {
                record.listed.push(provenance.evidence.clone());
            }
        });
        self.read_live(&mut provenance)?;
        if !self.withdrawals.is_empty()
            && provenance
                .evidence
                .iter()
                .any(|evidence| self.find_withdrawal(evidence).is_some())
        {
            provenance.merge(withdrawn_lineage())?;
        }
        Ok(provenance)
    }

    /// A record's own caveats are kept; the evidence it lists is read live
    /// (D015). A value read through a record gains each caveat that now
    /// qualifies that evidence, as a value that already held it gained the
    /// caveat when it was added, so when the value is computed does not
    /// matter. A caveat gained here is live: a take-back reaches it. See
    /// spec/caveat-caveat-sources-0.1.md.
    fn read_live(&self, provenance: &mut Provenance) -> Result<(), EvalError> {
        if self.late_caveat_nodes.is_empty()
            || !self.graph.qualifies_any()
            || provenance.evidence.is_empty()
        {
            return Ok(());
        }
        // Fast check before allocating any sets: most readings carry no
        // missing late caveats.
        let late_name = |caveat: NodeId| {
            self.late_caveat_nodes
                .binary_search_by_key(&caveat, |&(id, _)| id)
                .ok()
                .map(|at| self.late_caveat_nodes[at].1.as_str())
        };
        let has_candidate = provenance.evidence.iter().any(|name| {
            self.symbols.get(name.as_str()).is_some_and(|&evidence| {
                self.graph.qualifiers(evidence).iter().any(|link| {
                    late_name(link.other).is_some_and(|caveat| !provenance.caveats.contains(caveat))
                })
            })
        });
        if !has_candidate {
            return Ok(());
        }
        let reached = self
            .live_late_relations(provenance)
            .into_iter()
            .map(|(caveat, _)| caveat)
            .collect::<BTreeSet<_>>();
        if reached.is_empty() {
            return Ok(());
        }
        // The caveat and whatever qualifies it, as `qualify` adds them. Each
        // node has one name, so a reached caveat's name is its late name.
        // Their order matters only past the identifier limit, where it
        // decides which limit `from_names` reports: there they go in name
        // order, as `caveats_reaching` gives caveats past it.
        // Each is the names index's own copy of the name.
        let mut names = if reached.len() > reactive_expr::MAX_PROVENANCE_IDENTIFIERS {
            let mut names = reached
                .iter()
                .filter_map(|&id| self.symbols.shared_name_of(id))
                .collect::<Vec<_>>();
            names.sort_unstable();
            names
        } else {
            self.late_caveat_nodes
                .iter()
                .filter(|(id, _)| reached.contains(id))
                .map(|(id, name)| self.record_name(*id, name))
                .collect::<Vec<_>>()
        };
        let before = names.len();
        names.extend(self.incoming_caveats(reached.iter().copied(), before));
        provenance.merge(&Provenance::from_shared([], names)?)
    }

    /// Each live `C qualifies E` relation for a late caveat C that
    /// `provenance` lacks, where it lists E: what `read_live` adds, as
    /// (C, E) pairs.
    fn live_late_relations(&self, provenance: &Provenance) -> BTreeSet<(NodeId, NodeId)> {
        // A late caveat's name, by node. A handful of caveats each: a sorted
        // list, not a hash set.
        let late_name = |caveat: NodeId| {
            self.late_caveat_nodes
                .binary_search_by_key(&caveat, |&(id, _)| id)
                .ok()
                .map(|at| self.late_caveat_nodes[at].1.as_str())
        };
        let lacks = |caveat: NodeId| {
            late_name(caveat).is_some_and(|name| !provenance.caveats.contains(name))
        };
        if self
            .late_caveat_nodes
            .iter()
            .all(|(_, caveat)| provenance.caveats.contains(caveat.as_str()))
        {
            return BTreeSet::new();
        }
        // Every relation from one of them into the evidence `provenance`
        // lists, so a pair appears once for each of its relations.
        let mut relations = provenance
            .evidence
            .iter()
            .filter_map(|name| self.symbols.get(name.as_str()).copied())
            .flat_map(|evidence| {
                self.graph
                    .qualifiers(evidence)
                    .iter()
                    .filter(|link| lacks(link.other))
                    .map(move |link| (link.other, evidence))
            })
            .collect::<Vec<_>>();
        if relations.is_empty() {
            return BTreeSet::new();
        }
        relations.sort_unstable();
        // As `has_live_relation`: a pair is live while it has more relations
        // than take-backs have marked. A take-back names the pair's caveat
        // and evidence, and a name has one node.
        let marked = |(caveat, evidence): (NodeId, NodeId)| {
            if self.taken_back.is_empty() {
                return 0;
            }
            let (Some(caveat), Some(evidence)) =
                (late_name(caveat), self.symbols.name_of(evidence))
            else {
                return 0;
            };
            self.taken_back.count(caveat, evidence)
        };
        relations
            .chunk_by(|left, right| left == right)
            .filter(|run| run.len() > marked(run[0]))
            .map(|run| run[0])
            .collect()
    }

    /// `withdrawn(E)`, `withdrawn(latest(S))` and `rests_on_withdrawn(D)`.
    /// Each answer carries the reasons of the withdrawals it found.
    fn withdrawal_predicate(
        &self,
        kind: &str,
        name: &str,
        grounds: bool,
    ) -> Result<Option<Tracked<bool>>, EvalError> {
        let single = match kind {
            WITHDRAWN => Some(self.withdrawal_of(name)),
            "withdrawn_latest" => Some(
                self.reading_streams
                    .get(name)
                    .and_then(|stream| stream.current.as_deref())
                    .and_then(|current| self.withdrawal_of(current)),
            ),
            "permission_withdrawn" => {
                let current = match self.decision_series.get(name) {
                    Some(series) => series.current.as_deref(),
                    None => Some(name),
                };
                Some(
                    current
                        .and_then(|current| self.commitment_permissions.get(current))
                        .and_then(|record| self.withdrawal_of(&record.grant)),
                )
            }
            _ => None,
        };
        if let Some(found) = single {
            return match found {
                None => Ok(Some(Tracked::plain(false))),
                Some(withdrawal) => {
                    let provenance = if grounds {
                        self.qualify_core(&withdrawal.because, &[])?
                    } else {
                        self.qualify(&withdrawal.because, &[])?
                    };
                    Tracked::new(true, provenance).map(Some)
                }
            };
        }
        if kind != "rests_on_withdrawn" {
            return Ok(None);
        }
        let current = match self.decision_series.get(name) {
            Some(series) => series.current.as_deref(),
            None => Some(name),
        };
        let evidence = current
            .and_then(|current| self.commitment_grounds.get(current))
            .map(|grounds| grounds.evidence.clone())
            .unwrap_or_default();
        let mut found_any = false;
        let mut provenance = Provenance::default();
        for ev in &evidence {
            if let Some(withdrawal) = self.withdrawal_of(ev) {
                found_any = true;
                provenance.merge(&if grounds {
                    self.qualify_core(&withdrawal.because, &[])?
                } else {
                    self.qualify(&withdrawal.because, &[])?
                })?;
            }
        }
        Tracked::new(found_any, provenance).map(Some)
    }

    /// `reinstated(E)`: true when `name` (the evidence's current occurrence)
    /// was created by a reinstatement. Carries the reinstatement's reason, as
    /// `withdrawn(E)` carries the withdrawal's reason.
    /// See spec/caveat-reinstatement-0.1.md.
    fn reinstatement_predicate(
        &self,
        name: &str,
        grounds: bool,
    ) -> Result<Tracked<bool>, EvalError> {
        let mut result = match self.reinstatements.reason_of(name) {
            None => Tracked::plain(false),
            Some(because) => {
                let provenance = if grounds {
                    self.qualify_core(because, &[])?
                } else {
                    self.qualify(because, &[])?
                };
                Tracked::new(true, provenance)?
            }
        };
        if !grounds {
            if result.value {
                if let Some(observation) = self.observation_qualifications.get(name) {
                    result.provenance.merge(observation)?;
                }
            }
            if let Some(dependency) = self.predicate_dependency(reactive_expr::REINSTATED, name) {
                result.provenance.merge(dependency)?;
            }
        }
        Ok(result)
    }

    /// A predicate asked of `occurrence(EVIDENCE, INDEX)` arrives as kind
    /// `occurrence:KIND` and target `EVIDENCE#INDEX`, and one asked of
    /// `latest(NAME)` as kind `latest:KIND` and target `NAME`. Returns `None` for any
    /// other predicate, and otherwise the plain kind with the held occurrence
    /// the index names, or `None` when it names none: the predicate is then
    /// false. See spec/caveat-earlier-occurrence-0.1.md.
    /// `in_basis(…)` resolved directly without formatting/parsing a synthetic
    /// target string: whether the revision's grounds hold the evidence named.
    /// The answer rests on the revision's record, as `committed(…)` asked of it
    /// does; a revision or a reference that names nothing held answers false.
    /// See spec/caveat-in-basis-0.1.md.
    fn in_basis_direct(
        &self,
        series: &str,
        revision_index: Option<f64>,
        kind: &str,
        name: &str,
        at_index: Option<f64>,
        grounds: bool,
    ) -> Result<Tracked<bool>, EvalError> {
        let revision = match revision_index {
            None => match self.decision_series.get(series) {
                Some(series) => series.current.clone(),
                None => self
                    .predicate("committed", series)?
                    .then(|| series.to_string()),
            },
            Some(k) => self.held_revision(series, k),
        };
        let evidence = match kind {
            "named" => Some(self.occurrence(name).to_string()),
            "latest" => self.latest_target(name),
            "at" => at_index.and_then(|n| self.held_occurrence(name, n)),
            _ => {
                return Err(EvalError::from(format!(
                    "in_basis received unknown kind {kind}"
                )))
            }
        };
        let (Some(revision), Some(evidence)) = (revision, evidence) else {
            return Ok(Tracked::plain(false));
        };
        let held = self
            .commitment_grounds
            .get(&revision)
            .is_some_and(|grounds| grounds.evidence.contains(&evidence));
        let record = if grounds {
            self.predicate_grounds("committed", &revision)?
        } else {
            self.predicate_tracked("committed", &revision)?
        };
        Tracked::new(held, record.provenance)
    }

    /// The live revision of a decision series that a 1-based ordinal names: `k`
    /// is `SERIES@k`, current or past, while it has not retired. `None` when
    /// the index is not a whole number naming a live revision. See
    /// spec/caveat-past-revisions-0.1.md and spec/caveat-decision-windows-0.1.md.
    fn held_revision(&self, series: &str, index: f64) -> Option<String> {
        if index.fract() != 0.0 || index < 1.0 || index > u64::MAX as f64 {
            return None;
        }
        let target = index as u64;
        let revisions = &self.decision_series.get(series)?.revisions;
        revisions
            .binary_search_by_key(&target, |revision| revision.ordinal)
            .ok()
            .map(|position| &revisions[position].id)
            .filter(|id| !self.is_retired(id))
            .cloned()
    }

    /// The held occurrence of renewable evidence that a 1-based index names:
    /// 1 is the declared evidence, `k` is `EVIDENCE@k`. `None` when the index
    /// is not a whole number naming an occurrence that exists and has not
    /// retired.
    fn held_occurrence(&self, evidence: &str, index: f64) -> Option<String> {
        if index < 1.0 || index.fract() != 0.0 {
            return None;
        }
        // A stream's `k`th reading is `STREAM@k`, while the stream holds it:
        // spec/caveat-reading-index-0.1.md.
        if let Some(stream) = self.reading_streams.get(evidence) {
            if index > u64::MAX as f64 {
                return None;
            }
            let target = index as u64;
            return stream
                .occurrences
                .iter()
                .find(|occurrence| occurrence.ordinal == target)
                .filter(|occurrence| !self.is_retired(&occurrence.id))
                .map(|occurrence| occurrence.id.clone());
        }
        if let Some(renewal) = self.renewals.get(evidence) {
            consult(|record| record.renewals.push(consulted_key("", evidence)));
            let name = if index == 1.0 {
                evidence.to_string()
            } else {
                format!("{evidence}@{index}")
            };
            return (renewal.occurrences.iter().any(|held| *held == name)
                && !self.is_retired(&name))
            .then_some(name);
        }
        if self.reinstatable_evidence.contains(evidence) {
            consult(|record| record.renewals.push(consulted_key("", evidence)));
            if index == 1.0 {
                return Some(evidence.to_string());
            }
            let name = format!("{evidence}@{index}");
            return self
                .reinstatements
                .non_renewable_occurrences(evidence)
                .any(|held| held == name)
                .then_some(name);
        }
        None
    }

    /// `occurrence(EVIDENCE, INDEX)` in an effect: the held occurrence the
    /// index names, and the index's lineage. An index that names none refuses
    /// the event as `evaluation/expression`, as `history_at` does.
    fn resolve_occurrence(
        &mut self,
        evidence: &str,
        index: &Expr,
        parameters: &Parameters<'_>,
    ) -> Result<(String, Provenance), DispatchFailure> {
        let tracked = self.evaluate(index, parameters)?;
        let Value::Number(number) = tracked.value else {
            return Err(format!("occurrence({evidence}, …) requires a numeric index").into());
        };
        let Some(occurrence) = self.held_occurrence(evidence, number) else {
            return Err(EvalError::new(
                EvalFailure::HistoryIndex,
                format!("occurrence({evidence}, {number}) names no held occurrence of {evidence}"),
            )
            .into());
        };
        self.collector_dirty(|_| CollectorOwner::Record(occurrence.as_str().into()));
        Ok((occurrence, tracked.provenance))
    }

    fn predicate_target<'a>(&'a self, kind: &str, name: &'a str) -> &'a str {
        if kind == "observed"
            || kind == WITHDRAWN
            || kind == reactive_expr::REINSTATED
            || kind.starts_with(CARRIES)
        {
            self.occurrence(name)
        } else {
            name
        }
    }

    pub fn snapshot(&self) -> ReactiveSnapshot {
        let names = self
            .symbols
            .iter()
            .map(|(name, id)| (*id, name))
            .collect::<HashMap<_, _>>();
        let mut sorted = self.symbols.iter().collect::<Vec<_>>();
        sorted.sort_by_key(|(name, _)| *name);
        let mut symbols = Vec::new();
        let mut commitments = Vec::new();
        for (name, id) in sorted {
            let (kind, source, consequence, attention) = match &self.graph.nodes[id] {
                NodeKind::Claim { .. } => ("claim", None, None, None),
                NodeKind::Evidence { source, .. } => ("evidence", Some(source.clone()), None, None),
                NodeKind::Caveat {
                    consequence,
                    attention,
                    ..
                } => (
                    "caveat",
                    None,
                    Some(format!("{consequence:?}").to_lowercase()),
                    Some(format!("{attention:?}").to_lowercase()),
                ),
                NodeKind::Commitment { open, .. } => {
                    commitments.push(MapCommitment {
                        action: name.to_owned(),
                        open: *open,
                        retained_authorship: crate::map::retained_authorship(
                            &self.graph,
                            *id,
                            |node| names.get(&node).map(|name| (*name).to_string()),
                        ),
                        retained: self
                            .graph
                            .edges
                            .iter()
                            .filter(|edge| edge.from == *id && edge.relation == Relation::Retains)
                            .map(|edge| names[&edge.to].to_string())
                            .collect(),
                        reopened_by: self
                            .graph
                            .edges
                            .iter()
                            .filter(|edge| edge.to == *id && edge.relation == Relation::Reopens)
                            .map(|edge| names[&edge.from].to_string())
                            .collect(),
                    });
                    ("commitment", None, None, None)
                }
                NodeKind::Context { .. } => ("context", None, None, None),
                NodeKind::Observation { .. } => ("observation", None, None, None),
            };
            symbols.push(GameSymbol {
                name: name.to_owned(),
                kind: kind.into(),
                source,
                written_by: self.graph.origin(*id).map(str::to_string),
                consequence,
                attention,
                display: self.labels.get(name).cloned(),
            });
        }
        ReactiveSnapshot {
            bindings: self.bindings.clone(),
            binding_qualifications: self.binding_qualifications.clone(),
            binding_explanations: self.binding_explanations.clone(),
            value_grounds: self.states.grounds(),
            commitment_grounds: (**self.commitment_grounds).clone(),
            decision_journal: self.journal.to_vec(),
            retired: self.listed_retired(),
            windows: self
                .windows
                .iter()
                .cloned()
                .chain(self.journal_window.map(|_| "journal".to_string()))
                .collect(),
            elapsed: self.elapsed,
            renewals: (*self.renewals).clone(),
            observations: self.observation_names(),
            identifiers: self.identifiers.texts().to_vec(),
            withdrawals: (**self.withdrawals).clone(),
            taken_back: (**self.taken_back).clone(),
            reinstatements: (**self.reinstatements).clone(),
            commitment_permissions: (*self.commitment_permissions).clone(),
            retention_reasons: (*self.retention_reasons).clone(),
            scheduled_qualifications: (*self.scheduled).clone(),
            cues: self.cues.clone(),
            cue_qualifications: self.cue_qualifications.clone(),
            qualified_values: self.states.values(),
            unset: self.states.unset_names(),
            commitment_bases: self.commitment_bases.to_map(),
            reading_streams: self.reading_streams.to_map(),
            decision_series: (**self.decision_series).clone(),
            irreversible: (*self.irreversible).clone(),
            forecloses: (*self.foreclosures).clone(),
            observation_qualifications: self.observation_qualifications.to_map(),
            examination_qualifications: self.examination_qualifications.to_map(),
            reopening_qualifications: self.reopening_qualifications.to_map(),
            predicate_qualifications: (*self.predicate_qualifications).clone(),
            controls: (*self.controls).clone(),
            clock: self.clock.clone(),
            schema: REACTIVE_SCHEMA.into(),
            source_id: self.source_id.to_string(),
            source_sha256: self.source_sha256.to_string(),
            source_unrecorded_through: self.source_unrecorded_through,
            sequence: self.sequence,
            last_event: self.last_event.clone(),
            last_agent: self.last_agent.clone(),
            values: self
                .states
                .names()
                .zip(self.states.cells.iter())
                .filter(|(_, cell)| !cell.unset)
                .map(|(name, cell)| (name.clone(), cell.value.value))
                .collect(),
            world: (*self.world).clone(),
            events: self
                .events
                .iter()
                .map(|(name, parameters)| EventSignature {
                    name: name.clone(),
                    parameters: parameters.clone(),
                })
                .collect(),
            scenes: (*self.scenes).clone(),
            labels: (*self.labels).clone(),
            symbols,
            commitments,
            relations: self
                .graph
                .edges
                .iter()
                .map(|edge| MapRelation {
                    from: names[&edge.from].into(),
                    to: names[&edge.to].into(),
                    relation: relation_name(edge.relation).into(),
                    origin: "live".into(),
                })
                .collect(),
            budget: self.resources.as_ref().map(|resources| MapBudget {
                initial: resources.initial,
                spent: resources.spent,
                remaining: resources.remaining,
                exhausted: resources.exhausted,
            }),
            effects: self.effects.clone(),
        }
    }
}

/// An effect with graph symbol and history names replaced, for a specialized
/// procedure.
fn rename_effect(effect: &Effect, names: &HashMap<String, String>) -> Effect {
    let rename = |name: &String| names.get(name).cloned().unwrap_or_else(|| name.clone());
    match effect {
        Effect::Call { name, arguments } => Effect::Call {
            name: name.clone(),
            arguments: arguments
                .iter()
                .map(|argument| argument.rename_symbols(names))
                .collect(),
        },
        Effect::Sample {
            stream,
            value,
            stance,
            note,
            with,
        } => Effect::Sample {
            stream: rename(stream),
            value: value.rename_symbols(names),
            stance: stance
                .as_ref()
                .map(|(relation, claim)| (*relation, rename(claim))),
            note: note
                .as_ref()
                .map(|note| Box::new(note.rename_symbols(names))),
            with: with.as_ref().map(|with| {
                Box::new(ReadingCaveats {
                    caveats: with.caveats.iter().map(&rename).collect(),
                    condition: with
                        .condition
                        .as_ref()
                        .map(|condition| condition.rename_symbols(names)),
                })
            }),
        },
        Effect::Emit { .. } | Effect::Reject { .. } => effect.clone(),
        Effect::Qualify {
            evidence,
            caveat,
            after,
            index,
            latest,
        } => Effect::Qualify {
            evidence: rename(evidence),
            caveat: rename(caveat),
            after: after.as_ref().map(|after| after.rename_symbols(names)),
            index: index
                .as_ref()
                .map(|index| Box::new(index.rename_symbols(names))),
            latest: *latest,
        },
        Effect::Withdraw { target, because } => Effect::Withdraw {
            target: match target {
                EvidenceSelector::Named(evidence) => EvidenceSelector::Named(rename(evidence)),
                EvidenceSelector::Latest(stream) => EvidenceSelector::Latest(rename(stream)),
                EvidenceSelector::Occurrence { evidence, index } => EvidenceSelector::Occurrence {
                    evidence: rename(evidence),
                    index: Box::new(index.rename_symbols(names)),
                },
                EvidenceSelector::Every(name) => EvidenceSelector::Every(rename(name)),
                selector => selector.clone(),
            },
            because: rename(because),
        },
        Effect::Unqualify {
            evidence,
            caveat,
            index,
            latest,
        } => Effect::Unqualify {
            evidence: rename(evidence),
            caveat: rename(caveat),
            index: index
                .as_ref()
                .map(|index| Box::new(index.rename_symbols(names))),
            latest: *latest,
        },
        Effect::Renew { evidence } => Effect::Renew {
            evidence: rename(evidence),
        },
        Effect::Reinstate { evidence, because } => Effect::Reinstate {
            evidence: rename(evidence),
            because: rename(because),
        },
        Effect::Unset { name } => Effect::Unset { name: name.clone() },
        Effect::Set {
            name,
            value,
            because,
        } => Effect::Set {
            name: name.clone(),
            value: value.rename_symbols(names),
            because: because.as_ref().map(|citations| {
                citations
                    .iter()
                    .map(|citation| citation.rename_symbols(names))
                    .collect()
            }),
        },
        Effect::Observe { evidence } => Effect::Observe {
            evidence: rename(evidence),
        },
        Effect::Reveal {
            evidence,
            relation,
            claim,
        } => Effect::Reveal {
            evidence: rename(evidence),
            relation: *relation,
            claim: rename(claim),
        },
        Effect::Examine { caveat, cost } => Effect::Examine {
            caveat: rename(caveat),
            cost: *cost,
        },
        Effect::Commit {
            action,
            reason,
            using,
            citing,
            permission,
            retaining,
            reasons,
        } => Effect::Commit {
            action: rename(action),
            reason: reason.clone(),
            using: using.as_ref().map(|value| value.rename_symbols(names)),
            citing: citing
                .iter()
                .map(|value| value.rename_symbols(names))
                .collect(),
            permission: permission.as_ref().map(|clause| {
                Box::new(PermissionClause {
                    grant: match &clause.grant {
                        EvidenceSelector::Named(grant) => EvidenceSelector::Named(rename(grant)),
                        EvidenceSelector::Latest(stream) => {
                            EvidenceSelector::Latest(rename(stream))
                        }
                        selector => selector.clone(),
                    },
                    scope: clause
                        .scope
                        .as_ref()
                        .map(|scope| scope.rename_symbols(names)),
                })
            }),
            retaining: retaining.iter().map(rename).collect(),
            reasons: reasons
                .iter()
                .map(|(caveat, evidence, reading, once)| {
                    (
                        rename(caveat),
                        rename(evidence),
                        reading.rename_symbols(names),
                        *once,
                    )
                })
                .collect(),
        },
        Effect::Reopen {
            action,
            because,
            form,
        } => Effect::Reopen {
            form: *form,
            action: rename(action),
            because: rename_selector(because, names),
        },
        Effect::Resolve(resolution) => Effect::Resolve(Box::new(Resolution {
            action: rename(&resolution.action),
            revision: resolution
                .revision
                .as_ref()
                .map(|index| index.rename_symbols(names)),
            value: resolution.value.rename_symbols(names),
            because: rename_selector(&resolution.because, names),
            materialized: resolution.materialized.iter().map(rename).collect(),
        })),
    }
}

/// A `because` selector of a reopening or an outcome, with graph symbol and
/// history names replaced.
fn rename_selector(
    because: &EvidenceSelector,
    names: &HashMap<String, String>,
) -> EvidenceSelector {
    let rename = |name: &String| names.get(name).cloned().unwrap_or_else(|| name.clone());
    match because {
        EvidenceSelector::Named(evidence) => EvidenceSelector::Named(rename(evidence)),
        EvidenceSelector::Latest(stream) => EvidenceSelector::Latest(rename(stream)),
        EvidenceSelector::Caveated { state, caveat } => EvidenceSelector::Caveated {
            state: state.clone(),
            caveat: rename(caveat),
        },
        EvidenceSelector::Occurrence { evidence, index } => EvidenceSelector::Occurrence {
            evidence: rename(evidence),
            index: Box::new(index.rename_symbols(names)),
        },
        EvidenceSelector::Every(name) => EvidenceSelector::Every(rename(name)),
    }
}

/// Show `value` as `TARGET.PROPERTY`, in place when it is shown already, so
/// that the names are copied only when they are first shown.
fn set_shown<T>(
    shown: &mut BTreeMap<String, BTreeMap<String, T>>,
    target: &str,
    property: &str,
    value: T,
) {
    let Some(properties) = shown.get_mut(target) else {
        shown.insert(
            target.to_owned(),
            BTreeMap::from([(property.to_owned(), value)]),
        );
        return;
    };
    match properties.get_mut(property) {
        Some(held) => *held = value,
        None => {
            properties.insert(property.to_owned(), value);
        }
    }
}

/// Stop showing `TARGET.PROPERTY`, and the target once it shows nothing.
fn remove_shown<T>(
    shown: &mut BTreeMap<String, BTreeMap<String, T>>,
    target: &str,
    property: &str,
) {
    if let Some(properties) = shown.get_mut(target) {
        properties.remove(property);
        if properties.is_empty() {
            shown.remove(target);
        }
    }
}

fn check_range(name: &str, value: f64, min: f64, max: f64) -> Result<(), String> {
    if !value.is_finite() || value < min || value > max || value.abs() > LIMIT {
        Err(format!("{name} must be finite and in {min}..{max}"))
    } else {
        Ok(())
    }
}

fn relation_name(relation: Relation) -> &'static str {
    match relation {
        Relation::Supports => "supports",
        Relation::Opposes => "opposes",
        Relation::Qualifies => "qualifies",
        Relation::InContext => "in_context",
        Relation::Retains => "retains",
        Relation::Reopens => "reopens",
        Relation::ReliesOn => "relies_on",
    }
}

fn source_identity(source: &str) -> String {
    let mut hash = 0xcbf29ce484222325_u64;
    for byte in source.as_bytes() {
        hash = (hash ^ u64::from(*byte)).wrapping_mul(0x100000001b3);
    }
    format!("fnv1a64:{hash:016x}:{}", source.len())
}

/// The source's SHA-256 (spec/caveat-save-0.1.md, "Source digest").
fn source_digest(source: &str) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(source.as_bytes()))
}

/// `CAVEAT[, CAVEAT...] [when CONDITION]`, the words after a sample's
/// `with`, or None when they do not have that shape: each caveat once, and
/// a condition that parses.
fn reading_caveats(words: &[&str]) -> Option<ReadingCaveats> {
    let at = words.iter().position(|word| *word == "when");
    let (list, condition) = match at {
        Some(at) if at + 1 < words.len() => (
            &words[..at],
            Some(reactive_expr::parse_unresolved(&words[at + 1..].join(" ")).ok()?),
        ),
        Some(_) => return None,
        None => (words, None),
    };
    let list = list.join(" ");
    let mut caveats = Vec::new();
    for caveat in list.split(',') {
        let caveat = identifier(caveat.trim()).ok()?;
        if caveat == "when" || caveats.contains(&caveat) {
            return None;
        }
        caveats.push(caveat);
    }
    Some(ReadingCaveats { caveats, condition })
}

fn identifier(name: &str) -> Result<String, String> {
    let mut chars = name.chars();
    if !chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        || !chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
    {
        return Err(format!("invalid reactive identifier {name}"));
    }
    if matches!(name, "true" | "false" | "and" | "or" | "not") {
        return Err(format!("reserved reactive identifier {name}"));
    }
    Ok(name.into())
}

fn bounds(min: &str, max: &str) -> Result<(Number, Number), String> {
    let min = Number::parse(min)?;
    let max = Number::parse(max)?;
    if min.value() > max.value() || min.value().abs() > LIMIT || max.value().abs() > LIMIT {
        return Err("reactive bounds must be ordered and within +/-1e12".into());
    }
    Ok((min, max))
}

/// Split declaration syntax without changing whitespace inside text values.
fn syntax_words(input: &str) -> Vec<&str> {
    syntax_word_spans(input)
        .into_iter()
        .map(|(start, end)| &input[start..end])
        .collect()
}

/// The byte range of each word `syntax_words` splits `input` into.
pub(crate) fn syntax_word_spans(input: &str) -> Vec<(usize, usize)> {
    let mut words = Vec::new();
    let mut start = None;
    let mut quoted = false;
    let mut escaped = false;
    for (index, ch) in input.char_indices() {
        if !quoted && ch.is_whitespace() {
            if let Some(start) = start.take() {
                words.push((start, index));
            }
            continue;
        }
        start.get_or_insert(index);
        if escaped {
            escaped = false;
        } else if quoted && ch == '\\' {
            escaped = true;
        } else if ch == '"' {
            quoted = !quoted;
        }
    }
    if let Some(start) = start {
        words.push((start, input.len()));
    }
    words
}

fn expression_depth_delta(input: &str) -> i64 {
    let mut depth = 0;
    let mut quoted = false;
    let mut escaped = false;
    for ch in input.chars() {
        if escaped {
            escaped = false;
        } else if quoted && ch == '\\' {
            escaped = true;
        } else if ch == '"' {
            quoted = !quoted;
        } else if !quoted {
            if ch == '(' {
                depth += 1;
            } else if ch == ')' {
                depth -= 1;
            }
        }
    }
    depth
}

pub fn parse_directive(line: &str) -> Option<Result<Directive, String>> {
    parse_directive_at(line, crate::parser::Position { line: 1, column: 1 })
}

pub(crate) fn parse_directive_at(
    line: &str,
    position: crate::parser::Position,
) -> Option<Result<Directive, String>> {
    let words = syntax_words(line);
    // spec/caveat-routed-work-0.1.md: only this exact statement, so a relation
    // about evidence named `work` still reads as one.
    if matches!(words.as_slice(), ["work", "skips", "other", "routes"]) {
        return Some(Ok(Directive::RoutedWork));
    }
    let keyword = words.first().copied()?;
    if !matches!(
        keyword,
        "state"
            | "event"
            | "on"
            | "fn"
            | "bind"
            | "cue"
            | "control"
            | "clock"
            | "readings"
            | "decisions"
            | "renewable"
            | "journal"
            | "identifiers"
            | "agent"
            | "proc"
            | "define"
            | "threshold"
    ) {
        return None;
    }
    // A relation about evidence named `agent` or `threshold` (`agent
    // supports c;`) is a relation, as it was before those words began
    // statements (1.4.0 and the Thresholds draft). Neither statement has a
    // three-word form with a relation word in second place.
    if matches!(keyword, "agent" | "threshold")
        && matches!(
            words.as_slice(),
            [_, "supports" | "opposes" | "qualifies", _]
        )
    {
        return None;
    }
    Some((|| {
        match keyword {
            "proc" => parse_procedure(line, position),
            "define" => parse_define(line),
            "threshold" => match words.as_slice() {
                ["threshold", name, "=", value] => Ok(Directive::Threshold {
                    name: identifier(name)?,
                    value: Number::parse(value)
                        .map_err(|_| "threshold expects NAME = NUMBER".to_string())?,
                }),
                _ => Err("threshold expects NAME = NUMBER".into()),
            },
            "fn" => parse_function(line),
            "readings" => match words.as_slice() {
                ["readings", name, "from", template, clause @ ("limit" | "window"), limit] => {
                    Ok(Directive::Readings {
                        name: identifier(name)?,
                        template: identifier(template)?,
                        limit: limit
                            .parse()
                            .map_err(|_| format!("reading {clause} must be an unsigned integer"))?,
                        window: *clause == "window",
                    })
                }
                _ => Err("readings expects NAME from EVIDENCE limit CAPACITY or window N".into()),
            },
            "renewable" => match words.as_slice() {
                ["renewable", evidence, clause @ ("limit" | "window"), limit] => {
                    Ok(Directive::Renewable {
                        evidence: identifier(evidence)?,
                        limit: limit.parse().map_err(|_| {
                            format!("renewable {clause} must be an unsigned integer")
                        })?,
                        window: *clause == "window",
                    })
                }
                _ => Err("renewable expects EVIDENCE limit CAPACITY or window N".into()),
            },
            "journal" => match words.as_slice() {
                ["journal", "window", limit] => Ok(Directive::JournalWindow {
                    limit: limit
                        .parse()
                        .map_err(|_| "journal window must be an unsigned integer")?,
                }),
                _ => Err("journal expects window N".into()),
            },
            "agent" => match words.as_slice() {
                ["agent", name] => Ok(Directive::Agent {
                    name: identifier(name)?,
                    sends: Vec::new(),
                }),
                ["agent", name, "sends", events @ ..] if !events.is_empty() => {
                    let mut sends = Vec::<String>::new();
                    for event in events.join(" ").split(',') {
                        let event = match event.split_whitespace().collect::<Vec<_>>()[..] {
                            [event] => identifier(event)?,
                            _ => {
                                return Err(format!(
                                    "sends takes event names separated by commas, not {}",
                                    event.trim()
                                ))
                            }
                        };
                        if sends.contains(&event) {
                            return Err(format!("agent {name} lists event {event} twice"));
                        }
                        sends.push(event);
                    }
                    Ok(Directive::Agent {
                        name: identifier(name)?,
                        sends,
                    })
                }
                _ => Err("agent expects NAME [sends EVENT, …]".into()),
            },
            "identifiers" => match words.as_slice() {
                ["identifiers", "limit", limit] => Ok(Directive::Identifiers {
                    limit: limit
                        .parse()
                        .map_err(|_| "identifiers limit must be an unsigned integer")?,
                }),
                _ => Err("identifiers expects limit CAPACITY".into()),
            },
            "decisions" => match words.as_slice() {
                ["decisions", name, clause @ ("limit" | "window"), limit, rest @ ..] => {
                    let window = *clause == "window";
                    // spec/caveat-foreclosure-0.1.md: `irreversible [forecloses
                    // ACTION, …]` comes before any `reopened by`, and
                    // spec/caveat-foreclosure-0.2.md: so may `forecloses ACTION, …`
                    // without `irreversible`.
                    // spec/caveat-decision-windows-0.1.md: an irreversible series
                    // cannot have a window.
                    let (irreversible, strict, rest) = match rest {
                        ["irreversible", tail @ ..] => {
                            if window {
                                return Err(format!(
                                "an irreversible series cannot have a window: decisions {name} limit 1 irreversible"
                            ));
                            }
                            if limit.parse::<usize>() != Ok(1) {
                                return Err(format!(
                                "an irreversible series holds one revision: decisions {name} limit 1 irreversible"
                            ));
                            }
                            // spec/caveat-strict-irreversible-0.1.md: `strict`
                            // comes straight after `irreversible`.
                            match tail {
                                ["strict", tail @ ..] => (true, true, tail),
                                _ => (true, false, tail),
                            }
                        }
                        _ => (false, false, rest),
                    };
                    let (forecloses, rest) = match rest {
                        ["forecloses", tail @ ..] => {
                            let end = tail
                                .windows(2)
                                .position(|pair| pair == ["reopened", "by"])
                                .unwrap_or(tail.len());
                            let (actions, rest) = tail.split_at(end);
                            if actions.is_empty() {
                                return Err(format!(
                                "decisions expects NAME limit CAPACITY [irreversible] [forecloses ACTION, …] [reopened by STREAM, …], not {}",
                                rest.join(" ")
                            ));
                            }
                            let mut forecloses = Vec::<String>::new();
                            for action in actions.join(" ").split(',') {
                                let action = match action.split_whitespace().collect::<Vec<_>>()[..]
                                {
                                    [action] => identifier(action)?,
                                    _ => {
                                        return Err(format!(
                                    "forecloses takes decision names separated by commas, not {}",
                                    action.trim()
                                ))
                                    }
                                };
                                if action == *name {
                                    return Err(format!("{name} cannot foreclose itself"));
                                }
                                if forecloses.contains(&action) {
                                    return Err(format!("duplicate foreclosed decision {action}"));
                                }
                                forecloses.push(action);
                            }
                            (forecloses, rest)
                        }
                        _ => (Vec::new(), rest),
                    };
                    if !irreversible
                        && rest.contains(&"strict")
                        && !rest.starts_with(&["reopened", "by"])
                    {
                        return Err(format!(
                        "strict follows irreversible: decisions {name} limit 1 irreversible strict"
                    ));
                    }
                    if (irreversible || !forecloses.is_empty())
                        && !rest.is_empty()
                        && !rest.starts_with(&["reopened", "by"])
                    {
                        return Err(format!(
                        "decisions expects NAME limit CAPACITY [irreversible] [forecloses ACTION, …] [reopened by STREAM, …], not {}",
                        rest.join(" ")
                    ));
                    }
                    let triggers = match rest {
                    [] => Vec::new(),
                    ["reopened", "by", triggers @ ..] if !triggers.is_empty() => triggers
                        .join(" ")
                        .split(',')
                        .map(|trigger| {
                            let words = trigger.split_whitespace().collect::<Vec<_>>();
                            // `any evidence supporting|opposing|on CLAIM`
                            // (spec/caveat-evidence-triggers-0.1.md): `any evidence`
                            // leads only as the first two words, so a stream named
                            // `any` or `evidence` keeps its forms, and `changed`
                            // does not combine with `any evidence`.
                            if let ["any", "evidence", mode @ ("supporting" | "opposing" | "on"), claim] = words[..] {
                                let relation = match mode {
                                    "supporting" => Some(Relation::Supports),
                                    "opposing" => Some(Relation::Opposes),
                                    "on" => None,
                                    _ => unreachable!(),
                                };
                                return Ok(ReopeningTrigger::Evidence {
                                    relation,
                                    claim: identifier(claim)?,
                                });
                            }
                            // `changed` leads only before a stream, so a stream
                            // named `changed` keeps both of its forms.
                            let (changed, words) = match words[..] {
                                ["changed", _] | ["changed", _, _, _] => (true, &words[1..]),
                                _ => (false, &words[..]),
                            };
                            match *words {
                                [stream] => Ok(ReopeningTrigger::Stream {
                                    stream: identifier(stream)?,
                                    filter: None,
                                    changed,
                                }),
                                [stream, relation @ ("supporting" | "opposing"), claim] => {
                                    Ok(ReopeningTrigger::Stream {
                                        stream: identifier(stream)?,
                                        filter: Some((
                                            if relation == "supporting" {
                                                Relation::Supports
                                            } else {
                                                Relation::Opposes
                                            },
                                            identifier(claim)?,
                                        )),
                                        changed,
                                    })
                                }
                                _ => Err(format!(
                                    "reopened by takes [changed] STREAM [supporting|opposing CLAIM] or any evidence supporting|opposing|on CLAIM, not {}",
                                    trigger.trim()
                                )),
                            }
                        })
                        .collect::<Result<_, String>>()?,
                    _ => return Err("decisions expects NAME limit CAPACITY [reopened by STREAM, …]".into()),
                };
                    Ok(Directive::Decisions {
                        name: identifier(name)?,
                        limit: limit.parse().map_err(|_| {
                            "decision limit must be an unsigned integer".to_string()
                        })?,
                        window,
                        triggers,
                        irreversible,
                        forecloses,
                        strict,
                    })
                }
                _ => Err("decisions expects NAME limit CAPACITY [reopened by STREAM, …]".into()),
            },
            "bind" => parse_binding(line),
            "cue" => parse_cue(line),
            "control" => match words.as_slice() {
                ["control", name, "=", event] => Ok(Directive::Control {
                    name: identifier(name)?,
                    control: Control {
                        event: identifier(event)?,
                        reset: false,
                    },
                }),
                ["control", name, "=", event, "reset"] => Ok(Directive::Control {
                    name: identifier(name)?,
                    control: Control {
                        event: identifier(event)?,
                        reset: true,
                    },
                }),
                _ => Err("control expects NAME = EVENT [reset]".into()),
            },
            "clock" => match words.as_slice() {
                ["clock", event, "every", step] => Ok(Directive::Clock(Clock {
                    event: identifier(event)?,
                    step: Number::parse(step)?,
                    integer: false,
                })),
                ["clock", event, "every", step, "integer"] => Ok(Directive::Clock(Clock {
                    event: identifier(event)?,
                    step: Number::parse(step)?,
                    integer: true,
                })),
                _ => Err("clock expects EVENT every STEP [integer]".into()),
            },
            // `state NAME unset [min LOW max HIGH];`, which did not load before
            // spec/caveat-unset-states-0.1.md. An assignment such as
            // `state n= unset` still initializes from an ordinary name.
            "state" if words.get(2) == Some(&"unset") && !line.contains('=') => {
                let (min, max) = match &words[3..] {
                    [] => (
                        Number::parse("-1000000000000")?,
                        Number::parse("1000000000000")?,
                    ),
                    ["min", min, "max", max] => bounds(min, max)?,
                    _ => return Err(
                        "state expects NAME = EXPRESSION or NAME unset, each [min LOW max HIGH]"
                            .into(),
                    ),
                };
                Ok(Directive::State {
                    name: identifier(words[1])?,
                    initial: reactive_expr::parse_unresolved("0")?,
                    min,
                    max,
                    unset: true,
                })
            }
            "state" => {
                let (name, initial) = line
                    .trim_start_matches("state")
                    .trim()
                    .split_once('=')
                    .ok_or("state declaration requires NAME = EXPRESSION")?;
                let tokens = syntax_words(initial);
                let (end, min, max) = if tokens.len() >= 5
                    && tokens[tokens.len() - 4] == "min"
                    && tokens[tokens.len() - 2] == "max"
                {
                    let (min, max) = bounds(tokens[tokens.len() - 3], tokens[tokens.len() - 1])?;
                    (tokens.len() - 4, min, max)
                } else {
                    (
                        tokens.len(),
                        Number::parse("-1000000000000")?,
                        Number::parse("1000000000000")?,
                    )
                };
                Ok(Directive::State {
                    name: identifier(name.trim())?,
                    initial: reactive_expr::parse_unresolved(&tokens[..end].join(" "))?,
                    min,
                    max,
                    unset: false,
                })
            }
            "event" => {
                let name = words.get(1).ok_or("event declaration requires a name")?;
                let rest = words[2..].join(" ");
                let mut parameters = Vec::new();
                if !rest.is_empty() {
                    for parameter in rest.split(',') {
                        let tokens = parameter.split_whitespace().collect::<Vec<_>>();
                        match tokens.as_slice() {
                        [name, "min", min, "max", max] => {
                            let (min, max) = bounds(min, max)?;
                            parameters.push(Parameter {
                                name: identifier(name)?,
                                min,
                                max,
                                domain: ParameterDomain::Numeric,
                            });
                        }
                        // Bounds and members are filled in when the event is
                        // registered, from the world's entities of that kind.
                        [name, "kind", kind] => parameters.push(Parameter {
                            name: identifier(name)?,
                            min: Number::parse("1")?,
                            max: Number::parse("1")?,
                            domain: ParameterDomain::Entity {
                                kind: identifier(kind)?,
                                members: Vec::new(),
                            },
                        }),
                        // The limit is filled in when the event is registered,
                        // from the program's `identifiers` declaration.
                        [name, "id"] => parameters.push(Parameter {
                            name: identifier(name)?,
                            min: Number::parse("1")?,
                            max: Number::parse("1")?,
                            domain: ParameterDomain::Identifier { limit: 0 },
                        }),
                        [name, "in", members @ ..] if !members.is_empty() => {
                            let members = members
                                .iter()
                                .map(|member| identifier(member))
                                .collect::<Result<Vec<_>, _>>()?;
                            parameters.push(Parameter {
                                name: identifier(name)?,
                                min: Number::parse("1")?,
                                max: Number::parse(&members.len().to_string())?,
                                domain: ParameterDomain::Member { members },
                            });
                        }
                        _ => {
                            return Err("event parameter must be NAME min NUMBER max NUMBER, NAME kind KIND, NAME in NAME..., or NAME id".into())
                        }
                    }
                    }
                }
                Ok(Directive::Event {
                    name: identifier(name)?,
                    parameters,
                })
            }
            "on" => {
                let event = identifier(words.get(1).ok_or("on requires an event name")?)?;
                let GuardedEffect { condition, effect } = parse_guarded_effect(&words[2..])?;
                Ok(Directive::Rule(Rule {
                    event,
                    condition,
                    effect,
                }))
            }
            _ => unreachable!(),
        }
    })())
}

fn parse_guarded_effect(words: &[&str]) -> Result<GuardedEffect, String> {
    // Effect words are legal identifiers inside expressions. Select a complete
    // effect outside parentheses, rather than splitting at the first keyword.
    let candidates = effect_candidates(words);
    let effect_index = candidates
        .iter()
        .copied()
        .find(|index| parse_effect(&words[*index..]).is_ok())
        .or_else(|| candidates.last().copied())
        .ok_or_else(|| crate::load_diagnostics::missing_effect(words))?;
    let condition = if effect_index == 0 {
        reactive_expr::parse("true")?
    } else if words.first() == Some(&"when") {
        reactive_expr::parse_unresolved(&words[1..effect_index].join(" "))?
    } else {
        return Err("rule requires when CONDITION before its effect".into());
    };
    Ok(GuardedEffect {
        condition,
        effect: parse_effect(&words[effect_index..])?,
    })
}

/// Where the loader finds the effect in a rule's words after `on EVENT`: the
/// first effect word outside parentheses that begins a complete effect. None
/// when no word does, and the rule cannot load.
pub(crate) fn complete_effect_at(words: &[&str]) -> Option<usize> {
    effect_candidates(words)
        .into_iter()
        .find(|index| parse_effect(&words[*index..]).is_ok())
}

/// The effect words outside parentheses, each where an effect may begin.
fn effect_candidates(words: &[&str]) -> Vec<usize> {
    let mut depth = 0_i64;
    let mut candidates = Vec::new();
    for (index, token) in words.iter().enumerate() {
        if depth == 0
            && matches!(
                *token,
                "set"
                    | "reveal"
                    | "examine"
                    | "commit"
                    | "reopen"
                    | "emit"
                    | "sample"
                    | "call"
                    | "reject"
                    | "qualify"
                    | "unqualify"
                    | "renew"
                    | "withdraw"
            )
        {
            candidates.push(index);
        }
        // `unset` came in 1.5 and is a legal name: it is an effect word only
        // as the last two words, `unset STATE`, so a rule that does not load
        // reports the error it reported before
        // (spec/caveat-unset-states-0.1.md).
        if depth == 0 && *token == "unset" && index + 2 == words.len() {
            candidates.push(index);
        }
        // `hold` and `release` came after 1.0 and are legal names: one is an
        // effect word only two words before a `because`, so a rule that does
        // not load reports the error it reported before
        // (spec/caveat-holds-0.1.md).
        // `reinstate` is positional: an effect word only when written
        // `reinstate EVIDENCE because EVIDENCE` at the end of the rule
        // (spec/caveat-reinstatement-0.1.md).
        if depth == 0
            && *token == "reinstate"
            && index + 4 == words.len()
            && words.get(index + 2) == Some(&"because")
        {
            candidates.push(index);
        }
        if depth == 0
            && matches!(*token, "hold" | "release")
            && words.get(index + 2) == Some(&"because")
        {
            candidates.push(index);
        }
        // `resolve` came in 1.3 and is a legal name: it is an effect word only
        // before a name and `=`, or before `revision(`
        // (spec/caveat-outcomes-0.1.md).
        if depth == 0
            && *token == "resolve"
            && (words.get(index + 2) == Some(&"=")
                || words
                    .get(index + 1)
                    .is_some_and(|next| next.starts_with("revision(") || *next == "revision"))
        {
            candidates.push(index);
        }
        depth += expression_depth_delta(token);
    }
    candidates
}

fn parse_procedure(line: &str, mut position: crate::parser::Position) -> Result<Directive, String> {
    let open = line.find('{').ok_or("proc requires a braced body")?;
    let header = line[4..open].trim();
    let (name, parameters) = header
        .split_once('(')
        .ok_or("proc expects NAME(PARAMETERS) { EFFECTS }")?;
    let parameters = parameters
        .trim()
        .strip_suffix(')')
        .ok_or("proc parameter list requires closing parenthesis")?;
    let mut numeric = Vec::new();
    let mut symbol_parameters = Vec::new();
    if !parameters.trim().is_empty() {
        for (position, parameter) in parameters.split(',').enumerate() {
            match parameter.split_whitespace().collect::<Vec<_>>()[..] {
                [name] => numeric.push(identifier(name)?),
                [name, kind @ ("evidence" | "claim" | "caveat" | "readings" | "decisions")] => {
                    symbol_parameters.push(SymbolParameter {
                        position,
                        name: identifier(name)?,
                        kind: kind.into(),
                    })
                }
                _ => {
                    return Err(format!(
                    "proc parameter {} must be NAME, or NAME followed by evidence, claim, caveat, readings or decisions",
                    parameter.trim()
                ))
                }
            }
        }
    }
    let body = line[open + 1..]
        .trim_end()
        .strip_suffix('}')
        .ok_or("proc requires a closing brace")?;
    for ch in line[..open + 1].chars() {
        position.advance(ch);
    }
    let body = crate::parser::scan_statements_at(body, position)?
        .into_iter()
        .map(|(step, position)| {
            parse_guarded_effect(&syntax_words(step.trim())).map_err(|error| position.error(error))
        })
        .collect::<Result<_, _>>()?;
    Ok(Directive::Procedure(Procedure {
        name: identifier(name.trim())?,
        parameters: numeric,
        symbol_parameters,
        body,
    }))
}

fn parse_function(line: &str) -> Result<Directive, String> {
    let rest = line.strip_prefix("fn").unwrap().trim();
    let (header, body) = rest
        .split_once('=')
        .ok_or("fn expects NAME(PARAMETERS) = EXPRESSION")?;
    let (name, parameters) = header
        .trim()
        .split_once('(')
        .ok_or("fn requires a parameter list")?;
    let parameters = parameters
        .trim()
        .strip_suffix(')')
        .ok_or("fn parameter list requires closing parenthesis")?;
    let parameters = if parameters.trim().is_empty() {
        Vec::new()
    } else {
        parameters
            .split(',')
            .map(|parameter| identifier(parameter.trim()))
            .collect::<Result<Vec<_>, _>>()?
    };
    Ok(Directive::Function(FunctionDef {
        name: identifier(name.trim())?,
        parameters,
        body: reactive_expr::parse_unresolved(body.trim())?,
        choice: None,
    }))
}

/// Byte offsets of every `separator` character, and of every whitespace-
/// delimited `keyword`, that lies outside strings and expression parentheses.
fn top_level_positions(value: &str, separator: Option<char>, keyword: &str) -> Vec<usize> {
    let mut quoted = false;
    let mut escaped = false;
    let mut depth = 0_i64;
    let mut found = Vec::new();
    for (index, ch) in value.char_indices() {
        if quoted {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                quoted = false;
            }
        } else if ch == '"' {
            quoted = true;
        } else if ch == '(' {
            depth += 1;
        } else if ch == ')' {
            depth -= 1;
        } else if depth == 0 && Some(ch) == separator {
            found.push(index);
        } else if depth == 0
            && !keyword.is_empty()
            && value[index..].starts_with(keyword)
            && index > 0
            && value[..index].ends_with(char::is_whitespace)
            && value[index + keyword.len()..]
                .chars()
                .next()
                .is_none_or(char::is_whitespace)
        {
            // A keyword ending the text still counts, so `bind x = 1 because`
            // reports a missing citation rather than a stray token.
            found.push(index);
        }
    }
    found
}

/// Split at the last top-level `keyword`: the text before it and, if the
/// keyword is present, the text after it.
fn trailing_clause<'a>(value: &'a str, keyword: &str) -> (&'a str, Option<&'a str>) {
    match top_level_positions(value, None, keyword).last() {
        Some(&index) => (
            value[..index].trim(),
            Some(value[index + keyword.len()..].trim()),
        ),
        None => (value.trim(), None),
    }
}

/// Locate a trailing `when` outside strings and expression parentheses.
fn binding_parts(value: &str) -> Result<(&str, Option<&str>), String> {
    let (expression, condition) = trailing_clause(value, "when");
    if condition.is_some_and(|condition| expression.is_empty() || condition.is_empty()) {
        return Err("bind requires a value and a condition after when".into());
    }
    Ok((expression, condition))
}

/// `because nothing`, or one or more comma-separated expressions whose
/// provenance a binding cites.
fn parse_citations(citations: &str) -> Result<Vec<Expr>, String> {
    if matches!(citations, "nothing") {
        return Ok(Vec::new());
    }
    let mut parsed = Vec::new();
    let mut start = 0;
    for end in top_level_positions(citations, Some(','), "")
        .into_iter()
        .chain([citations.len()])
    {
        let citation = citations[start..end].trim();
        if citation.is_empty() {
            return Err("because expects expressions separated by commas, or nothing".into());
        }
        parsed.push(reactive_expr::parse_unresolved(citation)?);
        start = end + 1;
    }
    Ok(parsed)
}

fn parse_define(line: &str) -> Result<Directive, String> {
    let (name, expression) = line
        .strip_prefix("define")
        .unwrap()
        .split_once('=')
        .ok_or("define expects NAME = EXPRESSION")?;
    let name = name.trim();
    if let Some((function_name, _)) = name.split_once('(') {
        if let Ok(function_name) = identifier(function_name.trim()) {
            return Err(format!(
                "define declares a named expression and does not take parameters; use define {function_name} = EXPRESSION; use fn {function_name}(...) = EXPRESSION only for a pure function with explicit parameters, which cannot capture state, history or evidence"
            ));
        }
    }
    Ok(Directive::Define {
        name: identifier(name)?,
        expression: reactive_expr::parse_unresolved(expression.trim())?,
    })
}

fn parse_binding(line: &str) -> Result<Directive, String> {
    let (path, value) = line
        .strip_prefix("bind")
        .unwrap()
        .trim()
        .split_once('=')
        .ok_or("bind expects TARGET.PROPERTY = VALUE [when CONDITION] [because CITATIONS]")?;
    let (target, property) = path
        .trim()
        .split_once('.')
        .ok_or("bind requires TARGET.PROPERTY")?;
    let target = identifier(target)?;
    for segment in property.split('.') {
        identifier(segment)?;
    }
    // `because` comes last, so it is split off before looking for `when`.
    let (value, citations) = trailing_clause(value, "because");
    let because = match citations {
        Some("") => {
            return Err("because expects expressions separated by commas, or nothing".into())
        }
        Some(citations) => Some(parse_citations(citations)?),
        None => None,
    };
    let (value, condition) = binding_parts(value)?;
    let value = BindingExpression::Expression(reactive_expr::parse_unresolved(value)?);
    Ok(Directive::Binding(Binding {
        target,
        property: property.into(),
        value,
        condition: reactive_expr::parse_unresolved(condition.unwrap_or("true"))?,
        because,
    }))
}

fn quoted_prefix(value: &str) -> Result<(String, &str), String> {
    let value = value.trim_start();
    if !value.starts_with('"') {
        return Err("expected quoted text".into());
    }
    let mut escaped = false;
    for (index, ch) in value.char_indices().skip(1) {
        if escaped {
            escaped = false;
        } else if ch == '\\' {
            escaped = true;
        } else if ch == '"' {
            return Ok((
                crate::parser::quoted(&value[..index + 1])?,
                value[index + 1..].trim(),
            ));
        }
    }
    Err("unterminated quoted text".into())
}

fn cue_number(name: &str, value: &str, min: f64, max: f64) -> Result<Number, String> {
    let number = Number::parse(value)?;
    check_range(name, number.value(), min, max)?;
    Ok(number)
}

fn duration(value: &str) -> Result<Number, String> {
    let value = cue_number("cue duration", value, 0.0, 30.0)?;
    if value.value() == 0.0 {
        return Err("cue duration must be positive".into());
    }
    Ok(value)
}

fn parse_cue(line: &str) -> Result<Directive, String> {
    let mut rest = line;
    let mut header = Vec::new();
    for _ in 0..3 {
        rest = rest.trim_start();
        let end = rest.find(char::is_whitespace).unwrap_or(rest.len());
        header.push(&rest[..end]);
        rest = &rest[end..];
    }
    let id = identifier(header[1])?;
    let rest = rest.trim();
    let cue = match header[2] {
        "sound" => {
            let tokens = rest.split_whitespace().collect::<Vec<_>>();
            let [frequency, seconds, gain] = tokens.as_slice() else {
                return Err("sound cue expects FREQUENCY DURATION GAIN".into());
            };
            Cue::Sound {
                id,
                frequency: cue_number("sound frequency", frequency, 20.0, 20_000.0)?,
                duration: duration(seconds)?,
                gain: cue_number("sound gain", gain, 0.0, 1.0)?,
            }
        }
        "toast" => {
            let (text, seconds) = quoted_prefix(rest)?;
            Cue::Toast {
                id,
                text,
                duration: duration(seconds)?,
            }
        }
        "flash" => {
            let tokens = rest.split_whitespace().collect::<Vec<_>>();
            let [target, seconds] = tokens.as_slice() else {
                return Err("flash cue expects TARGET DURATION".into());
            };
            Cue::Flash {
                id,
                target: identifier(target)?,
                duration: duration(seconds)?,
            }
        }
        "ring" => {
            let (target, rest) = rest
                .split_once(char::is_whitespace)
                .ok_or("ring cue expects TARGET COLOR DURATION")?;
            let rest = rest.trim();
            let (color, seconds) = if rest.starts_with('"') {
                let (color, seconds) = quoted_prefix(rest)?;
                let digits = color
                    .strip_prefix('#')
                    .ok_or("ring color must be quoted #RGB or #RRGGBB")?;
                if !matches!(digits.len(), 3 | 6)
                    || !digits.chars().all(|ch| ch.is_ascii_hexdigit())
                {
                    return Err("ring color must be quoted #RGB or #RRGGBB".into());
                }
                (CueColor::Text(color), seconds)
            } else {
                let (color, seconds) = rest
                    .split_once(char::is_whitespace)
                    .ok_or("ring cue expects COLOR DURATION")?;
                let color = color
                    .parse::<u32>()
                    .map_err(|_| "numeric ring color must be an integer in 0..16777215")?;
                if color > 0xff_ffff {
                    return Err("numeric ring color must be an integer in 0..16777215".into());
                }
                (CueColor::Number(color), seconds.trim())
            };
            Cue::Ring {
                id,
                target: identifier(target)?,
                color,
                duration: duration(seconds)?,
            }
        }
        _ => return Err("cue kind must be sound, toast, flash, or ring".into()),
    };
    Ok(Directive::Cue(cue))
}

/// `occurrence(EVIDENCE, INDEX)` as an effect's target or reason, or `None`
/// for any other text. See spec/caveat-earlier-occurrence-0.1.md.
/// `occurrence(EVIDENCE, INDEX)`, or `reading(STREAM, INDEX)`, which names a
/// stream's reading the same way: spec/caveat-reading-index-0.1.md.
fn occurrence_selector(text: &str) -> Result<Option<(String, Box<Expr>)>, String> {
    let Some(arguments) = ["occurrence", "reading"].iter().find_map(|selector| {
        text.strip_prefix(selector)
            .map(str::trim_start)
            .and_then(|rest| rest.strip_prefix('('))
    }) else {
        return Ok(None);
    };
    let arguments = arguments
        .trim_end()
        .strip_suffix(')')
        .ok_or("occurrence selector requires a closing parenthesis")?;
    let (evidence, index) = arguments
        .split_once(',')
        .ok_or("occurrence selector requires EVIDENCE, INDEX")?;
    Ok(Some((
        identifier(evidence.trim())?,
        Box::new(reactive_expr::parse_unresolved(index.trim())?),
    )))
}

/// The evidence selector after a `because` of `reopen`, `hold`, `release`
/// or `resolve`: a name, an occurrence, `latest(STREAM)` or
/// `caveated(STATE, CAVEAT)`.
fn parse_selector(selector: &str) -> Result<EvidenceSelector, String> {
    Ok(
        if let Some(arguments) = selector
            .strip_prefix("latest")
            .map(str::trim)
            .and_then(|rest| rest.strip_prefix('('))
        {
            let stream = arguments
                .trim()
                .strip_suffix(')')
                .ok_or("latest reading selector requires closing parenthesis")?;
            EvidenceSelector::Latest(identifier(stream.trim())?)
        } else if let Some(arguments) = selector
            .strip_prefix("caveated")
            .map(str::trim)
            .and_then(|rest| rest.strip_prefix('('))
        {
            let arguments = arguments
                .trim()
                .strip_suffix(')')
                .ok_or("caveated selector requires closing parenthesis")?;
            let (state, caveat) = arguments
                .split_once(',')
                .ok_or("caveated selector requires STATE, CAVEAT")?;
            EvidenceSelector::Caveated {
                state: identifier(state.trim())?,
                caveat: identifier(caveat.trim())?,
            }
        } else if let Some((evidence, index)) = occurrence_selector(selector)? {
            EvidenceSelector::Occurrence { evidence, index }
        } else {
            EvidenceSelector::Named(identifier(selector)?)
        },
    )
}

/// `resolve TARGET = VALUE because SELECTOR [materialized C, …]`, with the
/// words after `resolve`. See spec/caveat-outcomes-0.1.md.
fn parse_resolution(words: &[&str]) -> Result<Effect, String> {
    let invalid =
        || crate::load_diagnostics::invalid_effect(&format!("resolve {}", words.join(" ")));
    let equals = words
        .iter()
        .position(|word| *word == "=")
        .ok_or_else(invalid)?;
    let because = words
        .iter()
        .position(|word| *word == "because")
        .filter(|&because| because > equals + 1)
        .ok_or_else(invalid)?;
    let target = words[..equals].join(" ");
    let (action, revision) = match target
        .strip_prefix("revision")
        .map(str::trim_start)
        .and_then(|rest| rest.strip_prefix('('))
    {
        Some(arguments) => {
            let arguments = arguments
                .trim_end()
                .strip_suffix(')')
                .ok_or("revision selector requires a closing parenthesis")?;
            let (series, index) = arguments
                .split_once(',')
                .ok_or("revision selector requires SERIES, INDEX")?;
            (
                identifier(series.trim())?,
                Some(reactive_expr::parse_unresolved(index.trim())?),
            )
        }
        None => (identifier(&target)?, None),
    };
    let value = reactive_expr::parse_unresolved(&words[equals + 1..because].join(" "))?;
    let rest = &words[because + 1..];
    let (selector, materialized) = match rest.iter().position(|word| *word == "materialized") {
        Some(at) => (&rest[..at], Some(&rest[at + 1..])),
        None => (rest, None),
    };
    if selector.is_empty() {
        return Err(invalid());
    }
    let mut caveats = Vec::new();
    if let Some(named) = materialized {
        let named = named.join(" ");
        for caveat in named.split(',') {
            let caveat = identifier(caveat.trim())?;
            if caveats.contains(&caveat) {
                return Err(format!("duplicate materialized caveat {caveat}"));
            }
            caveats.push(caveat);
        }
    }
    Ok(Effect::Resolve(Box::new(Resolution {
        action,
        revision,
        value,
        because: parse_selector(&selector.join(" "))?,
        materialized: caveats,
    })))
}

fn parse_effect(words: &[&str]) -> Result<Effect, String> {
    let invalid = || crate::load_diagnostics::invalid_effect(&words.join(" "));
    match words {
        [verb @ ("qualify" | "unqualify"), rest @ ..]
            if ["occurrence", "reading"].iter().any(|selector| {
                rest.join(" ")
                    .strip_prefix(selector)
                    .is_some_and(|rest| rest.trim_start().starts_with('('))
            }) =>
        {
            let split = rest
                .iter()
                .position(|word| *word == "with")
                .ok_or_else(invalid)?;
            let (evidence, index) =
                occurrence_selector(&rest[..split].join(" "))?.ok_or_else(invalid)?;
            match (*verb, &rest[split + 1..]) {
                ("qualify", [caveat]) => Ok(Effect::Qualify {
                    evidence,
                    caveat: identifier(caveat)?,
                    after: None,
                    index: Some(index),
                    latest: false,
                }),
                ("qualify", [caveat, "after", delay @ ..]) if !delay.is_empty() => {
                    Ok(Effect::Qualify {
                        evidence,
                        caveat: identifier(caveat)?,
                        after: Some(reactive_expr::parse_unresolved(&delay.join(" "))?),
                        index: Some(index),
                        latest: false,
                    })
                }
                ("unqualify", [caveat]) => Ok(Effect::Unqualify {
                    evidence,
                    caveat: identifier(caveat)?,
                    index: Some(index),
                    latest: false,
                }),
                _ => Err(invalid()),
            }
        }
        // `qualify latest(NAME) …` and `unqualify latest(NAME) …`: see
        // spec/caveat-latest-0.1.md.
        [verb @ ("qualify" | "unqualify"), rest @ ..]
            if rest
                .join(" ")
                .strip_prefix("latest")
                .is_some_and(|rest| rest.trim_start().starts_with('(')) =>
        {
            let split = rest
                .iter()
                .position(|word| *word == "with")
                .ok_or_else(invalid)?;
            let target = rest[..split].join(" ");
            let name = identifier(
                target
                    .strip_prefix("latest")
                    .map(str::trim)
                    .and_then(|rest| rest.strip_prefix('('))
                    .and_then(|rest| rest.trim_end().strip_suffix(')'))
                    .ok_or_else(|| format!("{verb} latest requires latest(NAME)"))?
                    .trim(),
            )?;
            match (*verb, &rest[split + 1..]) {
                ("qualify", [caveat]) => Ok(Effect::Qualify {
                    evidence: name,
                    caveat: identifier(caveat)?,
                    after: None,
                    index: None,
                    latest: true,
                }),
                ("qualify", [caveat, "after", delay @ ..]) if !delay.is_empty() => {
                    Ok(Effect::Qualify {
                        evidence: name,
                        caveat: identifier(caveat)?,
                        after: Some(reactive_expr::parse_unresolved(&delay.join(" "))?),
                        index: None,
                        latest: true,
                    })
                }
                ("unqualify", [caveat]) => Ok(Effect::Unqualify {
                    evidence: name,
                    caveat: identifier(caveat)?,
                    index: None,
                    latest: true,
                }),
                _ => Err(invalid()),
            }
        }
        ["qualify", evidence, "with", caveat] => Ok(Effect::Qualify {
            evidence: identifier(evidence)?,
            caveat: identifier(caveat)?,
            after: None,
            index: None,
            latest: false,
        }),
        ["qualify", evidence, "with", caveat, "after", rest @ ..] if !rest.is_empty() => {
            Ok(Effect::Qualify {
                evidence: identifier(evidence)?,
                caveat: identifier(caveat)?,
                after: Some(reactive_expr::parse_unresolved(&rest.join(" "))?),
                index: None,
                latest: false,
            })
        }
        ["unqualify", evidence, "with", caveat] => Ok(Effect::Unqualify {
            evidence: identifier(evidence)?,
            caveat: identifier(caveat)?,
            index: None,
            latest: false,
        }),
        ["renew", evidence] => Ok(Effect::Renew {
            evidence: identifier(evidence)?,
        }),
        ["withdraw", rest @ ..] if rest.contains(&"because") => {
            let split = rest.iter().position(|word| *word == "because").unwrap();
            let (target, reason) = (rest[..split].join(" "), &rest[split + 1..]);
            let [reason] = reason else {
                return Err("withdraw expects EVIDENCE because EVIDENCE".into());
            };
            let every = match rest[..split] {
                // `withdraw every because R` still names evidence `every`.
                ["every", name] => Some(name),
                _ => None,
            };
            let target = match target
                .strip_prefix("latest")
                .map(str::trim)
                .and_then(|rest| rest.strip_prefix('('))
            {
                // spec/caveat-untrusted-sources-0.1.md.
                _ if every.is_some() => EvidenceSelector::Every(identifier(every.unwrap())?),
                Some(arguments) => EvidenceSelector::Latest(identifier(
                    arguments
                        .trim()
                        .strip_suffix(')')
                        .ok_or("withdraw latest requires a closing parenthesis")?
                        .trim(),
                )?),
                None => match occurrence_selector(&target)? {
                    Some((evidence, index)) => EvidenceSelector::Occurrence { evidence, index },
                    None => EvidenceSelector::Named(identifier(&target)?),
                },
            };
            Ok(Effect::Withdraw {
                target,
                because: identifier(reason)?,
            })
        }
        ["reinstate", rest @ ..] => {
            let [evidence, "because", reason] = rest else {
                return Err("reinstate expects EVIDENCE because EVIDENCE".into());
            };
            Ok(Effect::Reinstate {
                evidence: identifier(evidence)?,
                because: identifier(reason)?,
            })
        }
        ["reject", rest @ ..] if !rest.is_empty() => {
            let text = rest.join(" ");
            let (message, trailing) = quoted_prefix(&text)?;
            if !trailing.is_empty() {
                return Err("reject expects one quoted message".into());
            }
            Ok(Effect::Reject { message })
        }
        ["call", rest @ ..] if !rest.is_empty() => {
            let (name, arguments) = reactive_expr::parse_procedure_call(&rest.join(" "))?;
            Ok(Effect::Call { name, arguments })
        }
        ["sample", stream, "=", rest @ ..] if !rest.is_empty() => {
            // The stance is optional: spec/caveat-neutral-sample-0.1.md.
            const FORM: &str = "sample expects STREAM = EXPRESSION [supports|opposes CLAIM] [noting EXPRESSION] [with CAVEAT[, CAVEAT...] [when CONDITION]]";
            // `with` is a word only where what follows parses as caveats:
            // spec/caveat-reading-caveats-0.1.md. Before it, no 1.x program
            // could have such words after a sample's value.
            let with = rest
                .iter()
                .rposition(|word| *word == "with")
                .and_then(|at| {
                    if at == 0 {
                        return None;
                    }
                    reading_caveats(&rest[at + 1..]).map(|with| (at, with))
                });
            let (rest, with) = match with {
                Some((at, with)) => (&rest[..at], Some(Box::new(with))),
                None => (rest, None),
            };
            // `noting` is a word only where what follows parses: a 1.0
            // program may name a state `noting` (spec/caveat-reading-notes-0.1.md).
            let noting = rest
                .iter()
                .rposition(|word| *word == "noting")
                .and_then(|at| {
                    if at == 0 || at + 1 == rest.len() {
                        return None;
                    }
                    reactive_expr::parse_unresolved(&format!(
                        "id_text({})",
                        rest[at + 1..].join(" ")
                    ))
                    .ok()
                    .map(|note| (at, note))
                });
            let (rest, note) = match noting {
                Some((at, note)) => (&rest[..at], Some(note)),
                None => (rest, None),
            };
            let relation_of = |word: &str| match word {
                "supports" => Some(Relation::Supports),
                "opposes" => Some(Relation::Opposes),
                _ => None,
            };
            let (value, stance) = match rest {
                [value @ .., word, claim] if !value.is_empty() && relation_of(word).is_some() => (
                    value,
                    Some((relation_of(word).unwrap(), identifier(claim)?)),
                ),
                _ => (rest, None),
            };
            if value.iter().any(|word| relation_of(word).is_some()) {
                return Err(FORM.into());
            }
            Ok(Effect::Sample {
                stream: identifier(stream)?,
                value: reactive_expr::parse_unresolved(&value.join(" "))
                    .map_err(|error| format!("{FORM}: {error}"))?,
                stance,
                note: note.map(Box::new),
                with,
            })
        }
        ["sample", ..] => Err(
            "sample expects STREAM = EXPRESSION [supports|opposes CLAIM] [noting EXPRESSION] [with CAVEAT[, CAVEAT...] [when CONDITION]]"
                .into(),
        ),
        ["emit", name] => Ok(Effect::Emit {
            name: identifier(name)?,
        }),
        ["unset", name] => Ok(Effect::Unset {
            name: identifier(name)?,
        }),
        ["set", name, "=", rest @ ..] if !rest.is_empty() => {
            let text = rest.join(" ");
            let (value, citations) = trailing_clause(&text, "because");
            let because = match citations {
                Some("") => {
                    return Err(
                        "because expects expressions separated by commas, or nothing".into(),
                    )
                }
                Some(citations) => Some(parse_citations(citations)?),
                None => None,
            };
            Ok(Effect::Set {
                name: identifier(name)?,
                value: reactive_expr::parse_unresolved(value)?,
                because,
            })
        }
        ["reveal", evidence] => Ok(Effect::Observe {
            evidence: identifier(evidence)?,
        }),
        ["reveal", evidence, relation, claim] if matches!(*relation, "supports" | "opposes") => {
            Ok(Effect::Reveal {
                evidence: identifier(evidence)?,
                relation: if *relation == "supports" {
                    Relation::Supports
                } else {
                    Relation::Opposes
                },
                claim: identifier(claim)?,
            })
        }
        ["examine", caveat, "cost", cost] => Ok(Effect::Examine {
            caveat: identifier(caveat)?,
            cost: cost
                .parse()
                .map_err(|_| "examination cost must be an unsigned integer")?,
        }),
        ["commit", action, "because", reason, rest @ ..] => {
            let reason = match *reason {
                "enough" => StopReason::Enough,
                "budget" => StopReason::BudgetExhausted,
                "deadline" => StopReason::Deadline,
                _ => {
                    return Err(format!(
                        "unknown commit reason {reason}; expected enough, budget or deadline"
                    ))
                }
            };
            // `CAVEAT [because EVIDENCE], …`. See
            // spec/caveat-retention-reasons-0.1.md.
            type Retained = (Vec<String>, Vec<(String, String, Expr, bool)>);
            let parse_retained = |names: &[&str]| -> Result<Retained, String> {
                if names.is_empty() {
                    return Err("retaining requires at least one caveat".into());
                }
                let (mut retained, mut reasons) = (Vec::new(), Vec::new());
                for item in names.join(" ").split(',') {
                    match item.split_whitespace().collect::<Vec<_>>()[..] {
                        [caveat] => retained.push(identifier(caveat)?),
                        // `because once E` (spec/caveat-untrusted-sources-0.1.md);
                        // `because once` alone still names evidence `once`.
                        [caveat, "because", evidence] | [caveat, "because", "once", evidence] => {
                            let once = item.split_whitespace().count() == 4;
                            let (caveat, evidence) = (identifier(caveat)?, identifier(evidence)?);
                            let reading = reactive_expr::parse_unresolved(&format!(
                                "qualified(1, {evidence})"
                            ))?;
                            retained.push(caveat.clone());
                            reasons.push((caveat, evidence, reading, once));
                        }
                        _ => {
                            return Err(format!(
                                "retaining expects CAVEAT [because [once] EVIDENCE], …, not {}",
                                item.trim()
                            ))
                        }
                    }
                }
                Ok((retained, reasons))
            };
            // Clauses, in order: using or citing, permitted by … [for …],
            // retaining. Their
            // keywords count only outside parentheses.
            let mut depth = 0_i64;
            let (mut permitted, mut retained_at) = (None, None);
            for (index, token) in rest.iter().enumerate() {
                if depth == 0 && retained_at.is_none() {
                    if *token == "permitted"
                        && rest.get(index + 1) == Some(&"by")
                        && permitted.is_none()
                    {
                        permitted = Some(index);
                    } else if *token == "retaining" {
                        retained_at = Some(index);
                    }
                }
                depth += expression_depth_delta(token);
            }
            let usage = &rest[..permitted.or(retained_at).unwrap_or(rest.len())];
            let (using, citing) = match usage {
                [] => (None, Vec::new()),
                ["using", expression @ ..] if !expression.is_empty() => (
                    Some(reactive_expr::parse_unresolved(&expression.join(" "))?),
                    Vec::new(),
                ),
                ["citing", citations @ ..] if !citations.is_empty() => {
                    let citations = citations.join(" ");
                    if citations == "nothing" {
                        return Err("commit citing expects expressions separated by commas; without grounds, leave citing out".into());
                    }
                    (None, parse_citations(&citations).map_err(|_| {
                        "commit citing expects expressions separated by commas"
                    })?)
                }
                _ => {
                    return Err(
                        "commit expects [using NUMERIC_EXPRESSION | citing EXPRESSION, …] [permitted by GRANT [for EXPRESSION]] [retaining CAVEAT, CAVEAT]"
                            .into(),
                    )
                }
            };
            let permission = match permitted {
                None => None,
                Some(start) => {
                    let clause = &rest[start + 2..retained_at.unwrap_or(rest.len())];
                    let mut depth = 0_i64;
                    let mut scope_at = None;
                    for (index, token) in clause.iter().enumerate() {
                        if depth == 0 && *token == "for" {
                            scope_at = Some(index);
                            break;
                        }
                        depth += expression_depth_delta(token);
                    }
                    let grant = clause[..scope_at.unwrap_or(clause.len())].join(" ");
                    if grant.is_empty() {
                        return Err("permitted by needs a grant: EVIDENCE or latest(STREAM)".into());
                    }
                    let grant = match grant
                        .strip_prefix("latest")
                        .map(str::trim)
                        .and_then(|rest| rest.strip_prefix('('))
                    {
                        Some(arguments) => EvidenceSelector::Latest(identifier(
                            arguments
                                .trim()
                                .strip_suffix(')')
                                .ok_or("permitted by latest requires a closing parenthesis")?
                                .trim(),
                        )?),
                        None => EvidenceSelector::Named(identifier(&grant)?),
                    };
                    let scope = match scope_at {
                        None => None,
                        Some(index) if index + 1 < clause.len() => Some(
                            reactive_expr::parse_unresolved(&clause[index + 1..].join(" "))?,
                        ),
                        Some(_) => return Err("permitted by … for needs an expression".into()),
                    };
                    Some(Box::new(PermissionClause { grant, scope }))
                }
            };
            let (retaining, reasons) = retained_at
                .map(|index| parse_retained(&rest[index + 1..]))
                .transpose()?
                .unwrap_or_default();
            Ok(Effect::Commit {
                action: identifier(action)?,
                reason,
                using,
                citing,
                permission,
                retaining,
                reasons,
            })
        }
        [verb @ ("reopen" | "hold" | "release"), action, "because", selector @ ..]
            if !selector.is_empty() =>
        {
            let form = match *verb {
                "hold" => DecisionChange::Hold,
                "release" => DecisionChange::Release,
                _ => DecisionChange::Reopen,
            };
            let because = parse_selector(&selector.join(" "))?;
            Ok(Effect::Reopen {
                action: identifier(action)?,
                because,
                form,
            })
        }
        ["resolve", rest @ ..] => parse_resolution(rest),
        _ => Err(invalid()),
    }
}

/// What a payload lacks and what it adds, for the refusal: "; missing
/// chance; unexpected chanse".
fn parameter_difference(signature: &[Parameter], parameters: &BTreeMap<String, f64>) -> String {
    let missing: Vec<&str> = signature
        .iter()
        .map(|parameter| parameter.name.as_str())
        .filter(|name| !parameters.contains_key(*name))
        .collect();
    let unexpected: Vec<&str> = parameters
        .keys()
        .map(String::as_str)
        .filter(|name| !signature.iter().any(|parameter| parameter.name == *name))
        .collect();
    let mut text = String::new();
    if !missing.is_empty() {
        text.push_str(&format!("; missing {}", missing.join(", ")));
    }
    if !unexpected.is_empty() {
        text.push_str(&format!("; unexpected {}", unexpected.join(", ")));
    }
    text
}

/// Statically dispatched expression evaluator host over a `ReactiveSession`.
/// Serves both lineage (`grounds == false`) and grounds (`grounds == true`)
/// evaluation in one monomorphization, with direct structured resolution for
/// `occurrence`/`reading`/`revision` and `in_basis`.
struct SessionEval<'a> {
    session: &'a ReactiveSession,
    parameters: &'a Parameters<'a>,
    grounds: bool,
}

impl reactive_expr::EvalHost for SessionEval<'_> {
    fn number(&self, name: &str) -> Result<Option<Tracked<f64>>, EvalError> {
        if name == reactive_expr::ELAPSED_READ {
            return Ok(Some(Tracked::plain(self.session.elapsed)));
        }
        if let Some(cell) = self.session.states.get(name) {
            if cell.unset {
                return Err(unset_read(name));
            }
            return Ok(Some(if self.grounds {
                Tracked::new(cell.value.value, cell.grounds.clone())?
            } else {
                cell.value.clone()
            }));
        }
        let param = if self.grounds {
            self.parameters.grounds(name)
        } else {
            self.parameters.lineage(name)
        };
        Ok(param.or_else(|| {
            self.session
                .constants
                .get(name)
                .copied()
                .map(Tracked::plain)
        }))
    }

    fn predicate(&self, kind: &str, name: &str) -> Result<Tracked<bool>, EvalError> {
        if let Some(kind) = kind.strip_prefix(reactive_expr::AT_LATEST) {
            return match self.session.latest_target(name) {
                Some(occurrence) => {
                    if self.grounds {
                        self.session.predicate_grounds(kind, &occurrence)
                    } else {
                        self.session.predicate_tracked(kind, &occurrence)
                    }
                }
                None => Ok(Tracked::plain(false)),
            };
        }
        let target = self.session.predicate_target(kind, name);
        if self.grounds {
            self.session.predicate_grounds(kind, target)
        } else {
            self.session.predicate_tracked(kind, target)
        }
    }

    fn at_occurrence(
        &self,
        kind: &str,
        evidence: &str,
        index: f64,
    ) -> Result<Tracked<bool>, EvalError> {
        let (resolved_kind, target) = if kind == reactive_expr::AT_REVISION {
            (
                "rests_on_withdrawn",
                self.session.held_revision(evidence, index),
            )
        } else if kind == reactive_expr::AT_REVISION_RESOLVED {
            (
                reactive_expr::RESOLVED,
                self.session.held_revision(evidence, index),
            )
        } else {
            (kind, self.session.held_occurrence(evidence, index))
        };
        let Some(target) = target else {
            return Ok(Tracked::plain(false));
        };
        if self.grounds {
            self.session.predicate_grounds(resolved_kind, &target)
        } else {
            self.session.predicate_tracked(resolved_kind, &target)
        }
    }

    fn in_basis(
        &self,
        series: &str,
        revision: Option<f64>,
        kind: &str,
        name: &str,
        at: Option<f64>,
    ) -> Result<Tracked<bool>, EvalError> {
        self.session
            .in_basis_direct(series, revision, kind, name, at, self.grounds)
    }

    fn qualify(&self, evidence: &str, caveats: &[String]) -> Result<Provenance, EvalError> {
        self.session
            .qualify_read(self.session.occurrence(evidence), caveats, self.grounds)
    }

    fn history(&self, name: &str, query: HistoryRead) -> Result<Tracked<f64>, EvalError> {
        self.session.history_read(name, query)
    }

    fn identifier(&self, handle: f64) -> Result<String, String> {
        self.session.identifier_text(handle)
    }
}

/// Statically dispatched expression evaluator host that computes value,
/// lineage, and grounds in a single AST pass (`Effect::Commit` / `Effect::Set`).
struct SessionEvalDual<'a> {
    session: &'a ReactiveSession,
    parameters: &'a Parameters<'a>,
}

impl SessionEvalDual<'_> {
    fn predicate_dual(
        &self,
        kind: &str,
        name: &str,
        quiet_grounds: bool,
    ) -> Result<(bool, Provenance, Provenance), EvalError> {
        if quiet_grounds {
            let tracked = self.session.predicate_tracked(kind, name)?;
            return Ok((tracked.value, tracked.provenance, Provenance::default()));
        }
        if kind == "has_sample" {
            let tracked = self.session.predicate_tracked("has_sample", name)?;
            let grounds = tracked.provenance.clone();
            return Ok((tracked.value, tracked.provenance, grounds));
        }
        if kind == reactive_expr::IS_SET {
            let cell = self
                .session
                .states
                .get(name)
                .expect("validated unset state");
            return Ok((
                !cell.unset,
                cell.value.provenance.clone(),
                cell.grounds.clone(),
            ));
        }
        if kind == reactive_expr::RESOLVED {
            let tracked = self.session.resolved_predicate(name)?;
            let grounds = tracked.provenance.clone();
            return Ok((tracked.value, tracked.provenance, grounds));
        }
        if let Some(caveat) = kind.strip_prefix(HAS_CAVEAT) {
            let state = self.session.state_with_caveat(name, caveat)?;
            return Ok((
                state.grounds.caveats.contains(caveat),
                state.value.provenance.clone(),
                state.grounds.clone(),
            ));
        }
        if let Some(caveat) = kind.strip_prefix(CARRIES) {
            let Some(&id) = self.session.symbols.get(name) else {
                return Err(format!("unknown graph symbol {name}").into());
            };
            let observed = matches!(
                self.session.graph.nodes.get(&id),
                Some(NodeKind::Evidence { .. })
            ) && !self.session.is_retired(name)
                && (self.session.observations.holds(id)
                    || !self.session.graph.stance(id).is_empty());
            let core = if observed {
                Some(self.session.qualify_checked_id(id, name, &[])?)
            } else {
                None
            };
            let value = core
                .as_ref()
                .is_some_and(|core| self.session.carried(&core.caveats, caveat));
            let grounds = core.unwrap_or_default();
            let mut lineage = grounds.clone();
            if observed {
                self.session.merge_observation_lineage(name, &mut lineage)?;
            }
            if let Some(dependency) = self.session.predicate_dependency("observed", name) {
                lineage.merge(dependency)?;
            }
            if let Some(dependency) = self.session.predicate_dependency(kind, name) {
                lineage.merge(dependency)?;
            }
            return Ok((value, lineage, grounds));
        }
        if kind == reactive_expr::REINSTATED {
            let (value, grounds, mut lineage) = match self.session.reinstatements.reason_of(name) {
                None => (false, Provenance::default(), Provenance::default()),
                Some(because) => {
                    let core = self.session.qualify_core(because, &[])?;
                    let mut lin = core.clone();
                    self.session.merge_observation_lineage(because, &mut lin)?;
                    if let Some(observation) = self.session.observation_qualifications.get(name) {
                        lin.merge(observation)?;
                    }
                    (true, core, lin)
                }
            };
            if let Some(dep) = self
                .session
                .predicate_dependency(reactive_expr::REINSTATED, name)
            {
                lineage.merge(dep)?;
            }
            return Ok((value, lineage, grounds));
        }
        let withdrawn_lookup = match kind {
            WITHDRAWN => Some(self.session.withdrawal_of(name)),
            "withdrawn_latest" => Some(
                self.session
                    .reading_streams
                    .get(name)
                    .and_then(|stream| stream.current.as_deref())
                    .and_then(|current| self.session.withdrawal_of(current)),
            ),
            "permission_withdrawn" => {
                let current = match self.session.decision_series.get(name) {
                    Some(series) => series.current.as_deref(),
                    None => Some(name),
                };
                Some(
                    current
                        .and_then(|current| self.session.commitment_permissions.get(current))
                        .and_then(|record| self.session.withdrawal_of(&record.grant)),
                )
            }
            _ => None,
        };
        if let Some(found) = withdrawn_lookup {
            let (value, grounds, mut lineage) = match found {
                None => (false, Provenance::default(), Provenance::default()),
                Some(withdrawal) => {
                    let core = self.session.qualify_core(&withdrawal.because, &[])?;
                    let mut lin = core.clone();
                    self.session
                        .merge_observation_lineage(&withdrawal.because, &mut lin)?;
                    (true, core, lin)
                }
            };
            if let Some(dep) = self.session.predicate_dependency(WITHDRAWN, name) {
                lineage.merge(dep)?;
            }
            return Ok((value, lineage, grounds));
        }
        let lin = self.session.predicate_tracked(kind, name)?;
        let gnd = self.session.predicate_grounds(kind, name)?;
        Ok((lin.value, lin.provenance, gnd.provenance))
    }
}

impl reactive_expr::DualEvalHost for SessionEvalDual<'_> {
    fn number(
        &self,
        name: &str,
        quiet_grounds: bool,
    ) -> Result<Option<(f64, Provenance, Provenance)>, EvalError> {
        if name == reactive_expr::ELAPSED_READ {
            return Ok(Some((
                self.session.elapsed,
                Provenance::default(),
                Provenance::default(),
            )));
        }
        if let Some(cell) = self.session.states.get(name) {
            if cell.unset {
                return Err(unset_read(name));
            }
            let gnd = if quiet_grounds {
                Provenance::default()
            } else {
                cell.grounds.clone()
            };
            return Ok(Some((cell.value.value, cell.value.provenance.clone(), gnd)));
        }
        match self.parameters {
            Parameters::Slots { signature, values } => {
                if let Some(index) = signature.iter().position(|p| p.name == name) {
                    return Ok(Some((
                        values[index],
                        Provenance::default(),
                        Provenance::default(),
                    )));
                }
            }
            Parameters::Payload(values) => {
                if let Some(&value) = values.get(name) {
                    return Ok(Some((value, Provenance::default(), Provenance::default())));
                }
            }
            Parameters::Arguments { lineage, grounds } => {
                if let Some(lin) = lineage.get(name) {
                    let gnd = if quiet_grounds {
                        Provenance::default()
                    } else {
                        grounds
                            .get(name)
                            .map(|t| t.provenance.clone())
                            .unwrap_or_default()
                    };
                    return Ok(Some((lin.value, lin.provenance.clone(), gnd)));
                }
            }
        }
        Ok(self
            .session
            .constants
            .get(name)
            .copied()
            .map(|v| (v, Provenance::default(), Provenance::default())))
    }

    fn predicate(
        &self,
        kind: &str,
        name: &str,
        quiet_grounds: bool,
    ) -> Result<(bool, Provenance, Provenance), EvalError> {
        if let Some(kind) = kind.strip_prefix(reactive_expr::AT_LATEST) {
            return match self.session.latest_target(name) {
                Some(occurrence) => self.predicate_dual(kind, &occurrence, quiet_grounds),
                None => Ok((false, Provenance::default(), Provenance::default())),
            };
        }
        let target = self.session.predicate_target(kind, name);
        self.predicate_dual(kind, target, quiet_grounds)
    }

    fn at_occurrence(
        &self,
        kind: &str,
        evidence: &str,
        index: f64,
        quiet_grounds: bool,
    ) -> Result<(bool, Provenance, Provenance), EvalError> {
        let (resolved_kind, target) = if kind == reactive_expr::AT_REVISION {
            (
                "rests_on_withdrawn",
                self.session.held_revision(evidence, index),
            )
        } else if kind == reactive_expr::AT_REVISION_RESOLVED {
            (
                reactive_expr::RESOLVED,
                self.session.held_revision(evidence, index),
            )
        } else {
            (kind, self.session.held_occurrence(evidence, index))
        };
        let Some(target) = target else {
            return Ok((false, Provenance::default(), Provenance::default()));
        };
        self.predicate_dual(resolved_kind, &target, quiet_grounds)
    }

    fn in_basis(
        &self,
        series: &str,
        revision: Option<f64>,
        kind: &str,
        name: &str,
        at: Option<f64>,
        quiet_grounds: bool,
    ) -> Result<(bool, Provenance, Provenance), EvalError> {
        let rev = match revision {
            None => match self.session.decision_series.get(series) {
                Some(series) => series.current.clone(),
                None => self
                    .session
                    .predicate("committed", series)?
                    .then(|| series.to_string()),
            },
            Some(k) => self.session.held_revision(series, k),
        };
        let evidence = match kind {
            "named" => Some(self.session.occurrence(name).to_string()),
            "latest" => self.session.latest_target(name),
            "at" => at.and_then(|n| self.session.held_occurrence(name, n)),
            _ => {
                return Err(EvalError::from(format!(
                    "in_basis received unknown kind {kind}"
                )))
            }
        };
        let (Some(rev), Some(evidence)) = (rev, evidence) else {
            return Ok((false, Provenance::default(), Provenance::default()));
        };
        let held = self
            .session
            .commitment_grounds
            .get(&rev)
            .is_some_and(|grounds| grounds.evidence.contains(&evidence));
        let (_, lin, gnd) = self.predicate_dual("committed", &rev, quiet_grounds)?;
        Ok((held, lin, gnd))
    }

    fn qualify(
        &self,
        evidence: &str,
        caveats: &[String],
        quiet_grounds: bool,
    ) -> Result<(Provenance, Provenance), EvalError> {
        let target = self.session.occurrence(evidence);
        self.session.require_kind(target, "evidence")?;
        if !self.session.predicate("observed", target)? {
            return Err(EvalError::new(
                EvalFailure::UnobservedEvidence,
                format!("cannot qualify a value with unobserved evidence {target}"),
            ));
        }
        let core = self.session.qualify_checked(target, caveats)?;
        let gnd = if quiet_grounds {
            Provenance::default()
        } else {
            core.clone()
        };
        let mut lin = core;
        self.session.merge_observation_lineage(target, &mut lin)?;
        Ok((lin, gnd))
    }

    fn history(
        &self,
        name: &str,
        query: HistoryRead,
        quiet_grounds: bool,
    ) -> Result<(f64, Provenance, Provenance), EvalError> {
        let tracked = self.session.history_read(name, query)?;
        let gnd = if quiet_grounds {
            Provenance::default()
        } else {
            tracked.provenance.clone()
        };
        Ok((tracked.value, tracked.provenance, gnd))
    }

    fn identifier(&self, handle: f64) -> Result<String, String> {
        self.session.identifier_text(handle)
    }
}

enum BorrowedPayloadValue<'de> {
    Number(f64),
    Text(std::borrow::Cow<'de, str>),
}

// By hand rather than `#[serde(untagged)]`, whose error names the Rust enum
// ("did not match any variant of untagged enum PayloadValue"); this one says
// what a parameter takes and what it was given.
impl<'de> serde::Deserialize<'de> for BorrowedPayloadValue<'de> {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Visitor;
        impl<'de> serde::de::Visitor<'de> for Visitor {
            type Value = BorrowedPayloadValue<'de>;
            fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
                formatter.write_str("a number or text")
            }
            fn visit_f64<E>(self, value: f64) -> Result<Self::Value, E> {
                Ok(BorrowedPayloadValue::Number(value))
            }
            fn visit_i64<E>(self, value: i64) -> Result<Self::Value, E> {
                Ok(BorrowedPayloadValue::Number(value as f64))
            }
            fn visit_u64<E>(self, value: u64) -> Result<Self::Value, E> {
                Ok(BorrowedPayloadValue::Number(value as f64))
            }
            fn visit_borrowed_str<E>(self, value: &'de str) -> Result<Self::Value, E> {
                Ok(BorrowedPayloadValue::Text(std::borrow::Cow::Borrowed(
                    value,
                )))
            }
            fn visit_str<E>(self, value: &str) -> Result<Self::Value, E> {
                Ok(BorrowedPayloadValue::Text(std::borrow::Cow::Owned(
                    value.to_string(),
                )))
            }
            fn visit_string<E>(self, value: String) -> Result<Self::Value, E> {
                Ok(BorrowedPayloadValue::Text(std::borrow::Cow::Owned(value)))
            }
        }
        deserializer.deserialize_any(Visitor)
    }
}

struct SlotPayloadSeed<'a> {
    signature: &'a [Parameter],
    slots: &'a mut [f64; 8],
    present: &'a mut u8,
}

impl<'de> serde::de::DeserializeSeed<'de> for SlotPayloadSeed<'_> {
    type Value = ();

    fn deserialize<D: serde::Deserializer<'de>>(
        self,
        deserializer: D,
    ) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_map(self)
    }
}

impl<'de> serde::de::Visitor<'de> for SlotPayloadSeed<'_> {
    type Value = ();

    fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
        formatter.write_str("an object of unique event parameters")
    }

    fn visit_map<M: serde::de::MapAccess<'de>>(self, mut map: M) -> Result<(), M::Error> {
        while let Some((key, value)) =
            map.next_entry::<std::borrow::Cow<'de, str>, BorrowedPayloadValue<'de>>()?
        {
            let Some(index) = self
                .signature
                .iter()
                .position(|parameter| parameter.name == key.as_ref())
            else {
                return Err(serde::de::Error::custom("fallback"));
            };
            let bit = 1u8 << index;
            if (*self.present & bit) != 0 {
                return Err(serde::de::Error::custom("fallback"));
            }
            let number = match (value, &self.signature[index].domain) {
                (BorrowedPayloadValue::Number(number), _) => number,
                (BorrowedPayloadValue::Text(text), domain) if !domain.is_numeric() => {
                    let Some(position) = domain
                        .members()
                        .iter()
                        .position(|member| member == text.as_ref())
                    else {
                        return Err(serde::de::Error::custom("fallback"));
                    };
                    (position + 1) as f64
                }
                _ => return Err(serde::de::Error::custom("fallback")),
            };
            self.slots[index] = number;
            *self.present |= bit;
        }
        Ok(())
    }
}

struct PayloadSeed<'a> {
    event: &'a str,
    signature: Option<&'a [Parameter]>,
    resolved: &'a mut BTreeMap<String, f64>,
    texts: &'a mut BTreeMap<String, String>,
    first_domain_error: &'a mut Option<(String, String)>,
}

impl PayloadSeed<'_> {
    fn record_error(&mut self, key: &str, message: String) {
        if self
            .first_domain_error
            .as_ref()
            .is_none_or(|(existing, _)| key < existing.as_str())
        {
            *self.first_domain_error = Some((key.to_owned(), message));
        }
    }
}

impl<'de> serde::de::DeserializeSeed<'de> for PayloadSeed<'_> {
    type Value = ();

    fn deserialize<D: serde::Deserializer<'de>>(
        self,
        deserializer: D,
    ) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_map(self)
    }
}

impl<'de> serde::de::Visitor<'de> for PayloadSeed<'_> {
    type Value = ();

    fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
        formatter.write_str("an object of unique event parameters")
    }

    fn visit_map<M: serde::de::MapAccess<'de>>(mut self, mut map: M) -> Result<(), M::Error> {
        let mut seen_invalid: Option<BTreeSet<String>> = None;
        while let Some((key, value)) =
            map.next_entry::<std::borrow::Cow<'de, str>, BorrowedPayloadValue<'de>>()?
        {
            if self.resolved.contains_key(key.as_ref())
                || self.texts.contains_key(key.as_ref())
                || seen_invalid
                    .as_ref()
                    .is_some_and(|set| set.contains(key.as_ref()))
            {
                return Err(serde::de::Error::custom(format!(
                    "duplicate parameter {key}"
                )));
            }
            let parameter = self
                .signature
                .and_then(|parameters| parameters.iter().find(|p| p.name == key.as_ref()));
            match (value, parameter.map(|p| &p.domain)) {
                (BorrowedPayloadValue::Text(text), Some(ParameterDomain::Identifier { .. })) => {
                    if let Err(message) = Identifiers::check_text(&text) {
                        let msg = format!("event {} parameter {key}: {message}", self.event);
                        self.record_error(key.as_ref(), msg);
                        seen_invalid
                            .get_or_insert_with(BTreeSet::new)
                            .insert(key.into_owned());
                    } else {
                        self.texts.insert(key.into_owned(), text.into_owned());
                    }
                }
                (BorrowedPayloadValue::Number(_), Some(ParameterDomain::Identifier { .. })) => {
                    let msg = format!(
                        "event {} parameter {key} is an identifier: send its text",
                        self.event
                    );
                    self.record_error(key.as_ref(), msg);
                    seen_invalid
                        .get_or_insert_with(BTreeSet::new)
                        .insert(key.into_owned());
                }
                (BorrowedPayloadValue::Number(number), _) => {
                    self.resolved.insert(key.into_owned(), number);
                }
                (BorrowedPayloadValue::Text(text), Some(domain)) if !domain.is_numeric() => {
                    if let Some(position) = domain
                        .members()
                        .iter()
                        .position(|member| member == text.as_ref())
                    {
                        self.resolved
                            .insert(key.into_owned(), (position + 1) as f64);
                    } else {
                        let msg = format!(
                            "event {} parameter {key} does not accept {text}; expected one of {}",
                            self.event,
                            domain.members().join(", ")
                        );
                        self.record_error(key.as_ref(), msg);
                        seen_invalid
                            .get_or_insert_with(BTreeSet::new)
                            .insert(key.into_owned());
                    }
                }
                (BorrowedPayloadValue::Text(_), _) => {
                    let msg = format!("event {} parameter {key} expects a number", self.event);
                    self.record_error(key.as_ref(), msg);
                    seen_invalid
                        .get_or_insert_with(BTreeSet::new)
                        .insert(key.into_owned());
                }
            }
        }
        Ok(())
    }
}

/// First-observation ranks; see `ReactiveSession::observation_ranks`. A name
/// never observed ranks last, so a sort by `(rank, name)` puts it after the
/// observed ones, in name order.
pub(crate) struct ObservationRanks<'a> {
    symbols: &'a NameTable,
    /// The observation ledger, in a session that has one.
    ledger: Option<&'a Observations>,
    graph: &'a SealedGraph,
}

impl ObservationRanks<'_> {
    /// The number the ledger gave the record named `name`, or without a
    /// ledger the number of the first relation by which it supports or
    /// opposes a claim: the relations a record keeps are in graph order, and
    /// so are their numbers.
    pub(crate) fn rank(&self, name: &str) -> u64 {
        self.symbols
            .get(name)
            .and_then(|id| match self.ledger {
                Some(ledger) => ledger.rank(*id),
                None => self.graph.stance(*id).first().map(|link| link.serial),
            })
            .unwrap_or(u64::MAX)
    }
}

/// Whether a rule's route, read against the payload's values of its event's
/// declared parameters (`declared_values`), finds a term false before any
/// term it cannot read: the guard is then false and rests on nothing. A
/// parameter the payload lacks ends the route unread, so the guard is
/// evaluated as written.
fn routed_elsewhere(route: &[(usize, f64)], declared: &[Option<f64>]) -> bool {
    for &(place, value) in route {
        match declared[place] {
            Some(actual) if actual == value => {}
            Some(_) => return true,
            None => return false,
        }
    }
    false
}

#[cfg(test)]
mod consulted_tests {
    use super::*;

    /// The binding groups an event makes stale, as `evaluate_bindings`
    /// decides it.
    fn stale_after(session: &mut ReactiveSession, event: &str, payload: &str) -> Vec<String> {
        let before = session.clone();
        let outcome = session.dispatch_outcome_json(event, payload).unwrap();
        let outcome = serde_json::to_value(outcome).unwrap();
        assert_eq!(outcome["outcome"], "accepted", "{event}: {outcome}");
        let changes = Changes::between(&before, session);
        before
            .binding_groups
            .iter()
            .enumerate()
            .filter(|(group, read)| {
                let consulted = before.binding_consults[*group].as_deref();
                changes.touch(read, consulted)
            })
            .map(|(_, read)| format!("{}.{}", read.target, read.property))
            .collect()
    }

    /// Two checks' reports and a decision on both, as in the release gate
    /// benchmark (bench/carmack/programs/release-gate.cav).
    const GATE: &str = r#"
claim releasable;
caveat flaky consequence material;
evidence tool from "the tool";
evidence recheck from "a recheck";
readings tests from tool limit 8;
readings audit from tool limit 8;
decisions gate limit 8;
event report_tests;
event report_audit;
event decide;
event flag;
event unflag;
event withdraw;
on report_tests sample tests = 1 supports releasable;
on report_audit sample audit = 1 supports releasable;
on decide commit gate because enough using latest(tests) * latest(audit);
on flag qualify latest(tests) with flaky;
on unflag unqualify latest(tests) with flaky;
on withdraw reveal recheck;
on withdraw withdraw latest(audit) because recheck;
bind tests.count = history_count(tests);
bind tests.pass = latest(tests) when has_sample(tests);
bind audit.count = history_count(audit);
bind audit.pass = latest(audit) when has_sample(audit);
bind gate.v = latest(gate) when committed(gate);
"#;

    #[test]
    fn a_doubt_about_one_report_reaches_only_the_bindings_that_read_it() {
        let mut session = ReactiveSession::from_source(GATE).unwrap();
        for event in ["report_tests", "report_audit", "decide"] {
            stale_after(&mut session, event, "{}");
        }
        // A count's lineage, a reading's and the decision's basis all list
        // the report, so each carries the doubt.
        let tests = ["tests.count", "tests.pass", "gate.v"];
        assert_eq!(stale_after(&mut session, "flag", "{}"), tests);
        assert_eq!(stale_after(&mut session, "unflag", "{}"), tests);
        assert_eq!(
            stale_after(&mut session, "withdraw", "{}"),
            ["audit.count", "audit.pass", "gate.v"]
        );
        // A new report changes its own history only.
        assert_eq!(
            stale_after(&mut session, "report_tests", "{}"),
            ["tests.count", "tests.pass"]
        );
    }

    #[test]
    fn a_relation_reaches_only_the_bindings_that_read_its_evidence() {
        let source = r#"
claim c1;
claim c2;
caveat k consequence material;
k qualifies c2;
evidence a from "what the decision used";
evidence b from "a second look";
a supports c1;
b supports c1;
evidence tool from "the tool";
readings s from tool limit 4;
decisions d limit 4;
event go;
event retract;
event relate;
on go sample s = 1;
on go commit d because enough using qualified(1, a);
on retract withdraw latest(s) because b;
on relate reveal b supports c2;
bind x.gone = 1 when withdrawn(latest(s));
bind x.r = "open";
bind x.r = "reopened" when reopened(d);
bind x.v = latest(d) when committed(d);
"#;
        let mut session = ReactiveSession::from_source(source).unwrap();
        stale_after(&mut session, "go", "{}");
        stale_after(&mut session, "retract", "{}");
        assert_eq!(stale_after(&mut session, "relate", "{}"), ["x.gone"]);
    }

    #[test]
    fn a_renewal_reaches_a_record_that_looked_up_its_occurrences() {
        let mut consulted = Consulted::default();
        consulted.renewals.push(consulted_key("", "ci"));
        consulted.settle();
        let renewed = |evidence: &str| Requalified {
            renewals: vec![consulted_key("", evidence)],
            ..Requalified::default()
        };
        assert!(renewed("ci").reaches(&consulted));
        assert!(!renewed("tree").reaches(&consulted));
        assert!(!renewed("ci").reaches(&Consulted::default()));
    }

    #[test]
    fn slot_bits_handles_inline_and_overflow_slots() {
        let mut a = SlotBits::default();
        let mut b = SlotBits::default();
        assert!(a.is_empty());
        assert!(!a.intersects(&b));
        for slot in [0, 63, 64, 127, 128, 200] {
            let mut single = SlotBits::default();
            single.insert(slot);
            assert!(!single.is_empty());
            assert!(single.contains(slot));
            assert!(!single.contains(slot + 1));
            assert!(!a.intersects(&single));
            a.insert(slot);
            assert!(a.contains(slot));
            assert!(a.intersects(&single));
        }
        b.insert(199);
        assert!(!a.intersects(&b));
        b.insert(200);
        assert!(a.intersects(&b));
    }

    #[test]
    fn changes_by_number_tracks_states_and_histories_past_64_slots() {
        let mut source = String::from("evidence tool from \"tool\";\n");
        for i in 0..70 {
            source.push_str(&format!(
                "state s{i} = 0 min 0 max 10;\n\
                 readings r{i} from tool limit 4;\n\
                 bind st.v{i} = s{i};\n\
                 bind hi.c{i} = history_count(r{i});\n"
            ));
        }
        for i in [0, 63, 64, 69] {
            source.push_str(&format!(
                "event set_{i};\non set_{i} set s{i} = 1;\n\
                 event rec_{i};\non rec_{i} sample r{i} = 1;\n"
            ));
        }
        let mut session = ReactiveSession::from_source(&source).unwrap();
        for i in [0, 63, 64, 69] {
            assert_eq!(
                stale_after(&mut session, &format!("set_{i}"), "{}"),
                vec![format!("st.v{i}")]
            );
            assert_eq!(
                stale_after(&mut session, &format!("rec_{i}"), "{}"),
                vec![format!("hi.c{i}")]
            );
        }
    }

    #[test]
    fn no_bindings_program_skips_write_log_and_preserves_state() {
        let source = r#"
claim ok;
caveat k consequence low;
evidence e from "tool";
readings r from e limit 4;
state n = 0 min 0 max 10;
event step;
on step set n = n + 1;
on step sample r = n supports ok;
on step qualify latest(r) with k;
"#;
        let mut session = ReactiveSession::from_source(source).unwrap();
        assert!(session.binding_groups.is_empty());
        assert!(!session.bindings_read_graph);
        assert!(!session.bindings_scoped_to_histories);
        for _ in 0..3 {
            let outcome = session.dispatch_outcome_json("step", "{}").unwrap();
            assert_eq!(
                serde_json::to_value(outcome).unwrap()["outcome"],
                "accepted"
            );
        }
        assert_eq!(session.reading_streams.written(), None);
        assert_eq!(session.observation_qualifications.written(), None);
        assert!(session.bindings.is_empty());
        assert_eq!(session.states.value("n").unwrap().value, 3.0);
        let saved = session.save_json().unwrap();
        let restored = ReactiveSession::restore_json(source, &saved).unwrap();
        assert_eq!(restored.save_json().unwrap(), saved);
    }

    #[test]
    fn a_renewal_reaches_only_the_bindings_that_name_the_evidence() {
        let source = r#"
claim ok;
caveat k consequence material;
evidence ci from "the CI run";
renewable ci limit 8;
readings s from ci limit 8;
decisions d limit 4;
event run;
event rerun;
event report;
event decide;
event doubt;
on run reveal ci supports ok;
on rerun renew ci;
on report sample s = 1;
on decide commit d because enough using qualified(1, ci);
on doubt qualify ci with k;
bind x.n = history_count(s);
bind x.v = latest(d) when committed(d);
bind y.seen = 1 when observed(ci);
"#;
        let mut session = ReactiveSession::from_source(source).unwrap();
        for event in ["run", "report", "decide"] {
            stale_after(&mut session, event, "{}");
        }
        // The reading and the decision list the first occurrence, which a
        // renewal leaves as it was; `observed(ci)` means the current one.
        assert_eq!(stale_after(&mut session, "rerun", "{}"), ["y.seen"]);
        assert_eq!(stale_after(&mut session, "run", "{}"), ["y.seen"]);
        assert_eq!(stale_after(&mut session, "doubt", "{}"), ["y.seen"]);
        // A reading of the new occurrence changes its own history, and the
        // graph that `observed(ci)` reads.
        assert_eq!(stale_after(&mut session, "report", "{}"), ["x.n", "y.seen"]);
    }
}

#[cfg(test)]
mod caveat_order_tests {
    use super::*;

    /// Evidence `e`, which `flag` qualifies with `caveats` caveats.
    fn qualified_by(caveats: usize) -> ReactiveSession {
        let mut source = String::from(
            "evidence e from \"tool\";\nevent report;\nevent flag;\non report reveal e;\n",
        );
        for caveat in 0..caveats {
            source.push_str(&format!("caveat c{caveat} consequence low;\n"));
        }
        for caveat in 0..caveats {
            source.push_str(&format!("on flag qualify e with c{caveat};\n"));
        }
        let mut session = ReactiveSession::from_source(&source).unwrap();
        for event in ["report", "flag"] {
            let outcome = session.dispatch_outcome_json(event, "{}").unwrap();
            assert_eq!(
                serde_json::to_value(outcome).unwrap()["outcome"],
                "accepted"
            );
        }
        session
    }

    /// Findings: the caveats reaching a node took node order at exactly 1,024
    /// of them, though every caller puts a name ahead of them, so the last was
    /// the name past the identifier limit (#432 review); and past the limit
    /// they came in the symbol table's order, which the per-process hash seed
    /// sets, so which provenance limit a refusal named changed from process
    /// to process. Past it they come in name order; short of it, node order.
    #[test]
    fn caveats_reaching_past_the_identifier_limit_come_in_name_order_not_symbol_table_order() {
        let session = qualified_by(reactive_expr::MAX_PROVENANCE_IDENTIFIERS);
        let e = session.symbols["e"];
        let by_symbol = session
            .symbols
            .iter()
            .filter(|(name, _)| name.starts_with('c'))
            .map(|(name, _)| name)
            .collect::<Vec<_>>();
        let mut by_name = by_symbol.clone();
        by_name.sort_unstable();
        let mut by_node = by_symbol.clone();
        by_node.sort_by_key(|name| session.symbols[name]);
        // The table does not walk 1,024 names in name order, so the order it
        // walks them in cannot pass the checks below.
        assert_ne!(by_symbol, by_name);
        // Alone they stay short of the limit, and node order cannot matter.
        assert_eq!(session.caveats_reaching([e], true, 0), by_node);
        assert_eq!(session.incoming_caveats([e], 0), by_node);
        // With one name ahead, the last of them is the name past the limit.
        assert_eq!(session.caveats_reaching([e], true, 1), by_name);
        assert_eq!(session.caveats_reaching([e], false, 1), by_name);
        assert_eq!(session.incoming_caveats([e], 1), by_name);
    }
}

#[cfg(test)]
mod provenance_limit_order_tests {
    use super::*;

    /// 1,023 caveat names of 16 bytes (`s...`), to be declared first, then
    /// 1,023 of 112 bytes (`L...`), which name order puts first. In name
    /// order a lineage passes 65,536 name bytes at its 586th name, short of
    /// the identifier limit; in declaration (node) order it passes 1,024
    /// identifiers first.
    fn caveat_names(salt: usize) -> Vec<String> {
        let short = (0..1023).map(|i| format!("s{salt:03}_{i:04}_{}", "x".repeat(6)));
        let long = (0..1023).map(|i| format!("L{salt:03}_{i:04}_{}", "x".repeat(102)));
        short.chain(long).collect()
    }

    /// `caveats` as the session's symbol table walks them, and in name order.
    fn walked_and_sorted(
        session: &ReactiveSession,
        caveats: &[String],
    ) -> (Vec<String>, Vec<String>) {
        let caveats = caveats.iter().map(String::as_str).collect::<BTreeSet<_>>();
        let walked = session
            .symbols
            .keys()
            .filter(|name| caveats.contains(name))
            .map(str::to_owned)
            .collect::<Vec<_>>();
        let mut sorted = walked.clone();
        sorted.sort_unstable();
        (walked, sorted)
    }

    /// The limit `Provenance::from_names` reports for `ahead`, then `names`.
    fn limit(ahead: &[&str], names: &[String]) -> String {
        Provenance::from_names(
            ahead.iter().map(|name| name.to_string()),
            names.iter().cloned(),
        )
        .unwrap_err()
        .message
    }

    fn accepted(session: &mut ReactiveSession, event: &str) {
        let outcome = session.dispatch_outcome_json(event, "{}").unwrap();
        assert_eq!(
            serde_json::to_value(outcome).unwrap()["outcome"],
            "accepted",
            "{event}"
        );
    }

    /// Finding: `qualified(V, E)` listed the caveats past the identifier limit
    /// in the symbol table's order, so whether its refusal named the
    /// identifier limit or the byte limit changed from process to process.
    /// Here the table's order and node order reach the identifier limit and
    /// name order the byte limit, so of the three only name order passes; a
    /// restored session refuses alike.
    #[test]
    fn a_refusal_past_both_provenance_limits_names_the_limit_name_order_reaches_first() {
        for salt in 0..64 {
            let names = caveat_names(salt);
            let mut source = String::from(
                "evidence e from \"tool\";\nstate v = 0;\nevent report;\nevent check;\n\
                 on report reveal e;\non check set v = qualified(1, e);\n",
            );
            for name in &names {
                source.push_str(&format!("caveat {name} consequence low;\n"));
            }
            for name in &names {
                source.push_str(&format!("{name} qualifies e;\n"));
            }
            let mut session = ReactiveSession::from_source(&source).unwrap();
            accepted(&mut session, "report");
            let (walked, sorted) = walked_and_sorted(&session, &names);
            let expected = limit(&["e"], &sorted);
            if limit(&["e"], &walked) == expected {
                // This table's order reaches the same limit: other names.
                continue;
            }
            let message = format!("event check, rule 2: {expected}");
            let mut restored = ReactiveSession::restore(&source, &session.save().unwrap()).unwrap();
            for session in [&mut session, &mut restored] {
                let outcome =
                    serde_json::to_value(session.dispatch_outcome_json("check", "{}").unwrap())
                        .unwrap();
                assert_eq!(outcome["code"], "provenance_limit");
                assert_eq!(outcome["message"], message.as_str());
            }
            return;
        }
        panic!("no names put the symbol table's order on the other limit");
    }

    /// Finding: past 1,024 reached late caveats `read_live` listed them in the
    /// symbol table's order, so which limit its refusal named changed from
    /// process to process. Here the table's order and node order reach the
    /// identifier limit and name order the byte limit.
    #[test]
    fn read_live_past_the_identifier_limit_names_the_limit_name_order_reaches_first() {
        for salt in 0..64 {
            let names = caveat_names(salt);
            let mut source = String::from(
                "evidence e from \"tool\";\nevent report;\nevent flag;\non report reveal e;\n",
            );
            for name in &names {
                source.push_str(&format!("caveat {name} consequence low;\n"));
            }
            for name in &names {
                source.push_str(&format!("on flag qualify e with {name};\n"));
            }
            let mut session = ReactiveSession::from_source(&source).unwrap();
            accepted(&mut session, "report");
            accepted(&mut session, "flag");
            let (walked, sorted) = walked_and_sorted(&session, &names);
            let expected = limit(&[], &sorted);
            if limit(&[], &walked) == expected {
                continue;
            }
            // A value read through a record that lists `e`, without the
            // caveats learned since: every one of them is read live.
            let mut read = Provenance::from_names(["e".to_string()], []).unwrap();
            assert_eq!(session.read_live(&mut read).unwrap_err().message, expected);
            return;
        }
        panic!("no names put the symbol table's order on the other limit");
    }
}
