//! Bounded, typed expressions for source-authored reactive game rules.
//!
//! Expressions can read numeric state and coordinates, and query the host's
//! epistemic graph. They cannot mutate state or invoke arbitrary host code.

use crate::fast_hash::{HashMap, HashSet};
use crate::presentation::Number;
use crate::reactive_archive::ArchiveTrace;
pub(crate) use crate::release_line::Release;
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

const MAX_TOKENS: usize = 1024;
const MAX_NESTING: usize = 64;
const MAX_SOURCE_BYTES: usize = 65_536;
/// Function declarations a program may make; the prelude is not counted.
pub(crate) const MAX_FUNCTIONS: usize = 128;
/// Functions defined by `runtime/prelude.cav`.
pub(crate) const PRELUDE_FUNCTIONS: usize = 10;
/// A registry holds the prelude and at most `MAX_FUNCTIONS` declarations.
const MAX_REGISTRY_FUNCTIONS: usize = MAX_FUNCTIONS + PRELUDE_FUNCTIONS;
const MAX_EXPANDED_NODES: usize = 4096;
const MAX_EVALUATED_NODES: usize = 65_536;
const MAX_FOLD_RECORDS: usize = 256;
const FOLD_ACC: &str = "$fold_acc";
const FOLD_VALUE: &str = "$fold_value";
/// Internal numeric-host request; source identifiers cannot spell this name.
pub(crate) const ELAPSED_READ: &str = "$elapsed";

/// What kind of evaluation failure occurred. Dispatch refuses the classified
/// kinds recoverably; see spec/caveat-dispatch-0.1.md. `Other` stays fatal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EvalFailure {
    DivisionByZero,
    NonFinite,
    HistoryIndex,
    /// `qualified(VALUE, EVIDENCE)` with evidence no event has observed.
    UnobservedEvidence,
    /// A function argument outside its domain, such as a negative `sqrt`.
    Domain,
    Requirement,
    /// A value's lineage would hold more identifiers, or more name bytes,
    /// than a provenance may; refused as `limit/provenance_limit` (D022).
    ProvenanceLimit,
    /// One expression's evaluation would visit more nodes than the budget
    /// allows; refused as `limit/evaluation_limit` (D023).
    EvaluationLimit,
    /// A text value would hold more bytes than a text may; refused as
    /// `limit/text_limit` (D025).
    TextLimit,
    /// A read of a state declared `unset` that has no value; refused as
    /// `evaluation/unset_state`. See spec/caveat-unset-states-0.1.md.
    UnsetState,
    Other,
}

/// An evaluation failure, classified where it occurs: a host cannot recover
/// the kind from the message. Converting from a string is always `Other`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EvalError {
    pub kind: EvalFailure,
    pub message: String,
}

impl EvalError {
    pub fn new(kind: EvalFailure, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }

    pub fn context(mut self, context: impl std::fmt::Display) -> Self {
        self.message = format!("{context}: {}", self.message);
        self
    }
}

impl std::fmt::Display for EvalError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.message.fmt(formatter)
    }
}

impl From<String> for EvalError {
    fn from(message: String) -> Self {
        Self::new(EvalFailure::Other, message)
    }
}

impl From<&str> for EvalError {
    fn from(message: &str) -> Self {
        Self::new(EvalFailure::Other, message)
    }
}

impl From<EvalError> for String {
    fn from(error: EvalError) -> Self {
        error.message
    }
}

/// Read-only requests against one immutable event snapshot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HistoryRead {
    Latest,
    Count,
    At(usize),
    /// `outcome(…)`: of the current revision, or of revision K, 1-based. See
    /// spec/caveat-outcomes-0.1.md.
    Outcome(Option<usize>),
    /// `grounds_of(SERIES)`: the current revision's value, on its frozen
    /// grounds and not its lineage. See spec/caveat-grounds-of-0.1.md.
    Grounds,
}
pub const MAX_PROVENANCE_IDENTIFIERS: usize = 1024;

/// The prefix of a predicate kind asked of `occurrence(EVIDENCE, INDEX)`; the
/// host receives the target as `EVIDENCE#INDEX`. See
/// spec/caveat-earlier-occurrence-0.1.md.
pub const AT_OCCURRENCE: &str = "occurrence:";

/// The prefix of a predicate kind asked of `latest(NAME)`; the host resolves
/// the name to its current reading or occurrence. See
/// spec/caveat-latest-0.1.md.
pub const AT_LATEST: &str = "latest:";

/// The predicate kind asked of `revision(SERIES, INDEX)`, kept whole in the
/// node; the host receives the target as `SERIES#INDEX`. See
/// spec/caveat-past-revisions-0.1.md.
pub const AT_REVISION: &str = "revision:rests_on_withdrawn";

/// The predicate kind of `in_basis(…)`. The host receives the target as
/// `SERIES#K|KIND|NAME#N`, with `K` empty for the current revision, `KIND` one
/// of `named`, `latest` or `at`, and `N` empty unless `KIND` is `at`. In
/// validation it receives `SERIES|R|KIND|NAME`, `R` being `revision` or empty.
/// See spec/caveat-in-basis-0.1.md.
pub const IN_BASIS: &str = "in_basis";

/// The predicate kind of `on_hold(SERIES)`: whether the series' current
/// revision is on hold. See spec/caveat-holds-0.1.md.
pub const ON_HOLD: &str = "on_hold";
/// `is_set(STATE)`: whether a state declared `unset` has a value. See
/// spec/caveat-unset-states-0.1.md.
pub const IS_SET: &str = "is_set";
/// `reinstated(EVIDENCE)`: whether the evidence's current occurrence was made
/// by a reinstatement. See spec/caveat-reinstatement-0.1.md.
pub const REINSTATED: &str = "reinstated";

/// The predicate kind of `resolved(SERIES)`: whether the series' current
/// revision has an outcome. See spec/caveat-outcomes-0.1.md.
pub const RESOLVED: &str = "resolved";

/// The predicate kind asked of `resolved(revision(SERIES, INDEX))`; the host
/// receives the target as `SERIES#INDEX`, as for [`AT_REVISION`].
pub const AT_REVISION_RESOLVED: &str = "revision:resolved";

/// The name of `outcome(…)`, a revision's outcome value. See
/// spec/caveat-outcomes-0.1.md.
pub const OUTCOME: &str = "outcome";

/// The name of `grounds_of(SERIES)`, a revision's value on its grounds
/// alone. See spec/caveat-grounds-of-0.1.md.
pub const GROUNDS_OF: &str = "grounds_of";

/// The name of `only_if(CONDITION, VALUE)`. See spec/caveat-only-if-0.1.md.
pub const ONLY_IF: &str = "only_if";

/// The name of `choose(CONDITION, YES, NO)`. See spec/caveat-choices-0.1.md.
pub const CHOOSE: &str = "choose";

/// The name of `lowest(A, B)`. See spec/caveat-choices-0.1.md.
pub const LOWEST: &str = "lowest";

/// The name of `highest(A, B)`. See spec/caveat-choices-0.1.md.
pub const HIGHEST: &str = "highest";

/// What one evaluation may still do: its node budget and, when it computes
/// grounds, whether the reads of an `only_if` condition are left out of them.
struct Budget {
    nodes: Cell<usize>,
    quiet_conditions: bool,
    quiet: Cell<bool>,
    /// The argument values of each expanded call being evaluated, innermost
    /// last.
    frames: RefCell<Vec<Vec<f64>>>,
    /// The `(acc, value)` pair bound inside an active `ExpandedFold` body.
    fold_vars: Cell<Option<(f64, f64)>>,
}

impl Budget {
    fn get(&self) -> usize {
        self.nodes.get()
    }

    fn set(&self, nodes: usize) {
        self.nodes.set(nodes)
    }
}

/// The name of `carries_any(…)`: whether evidence carries any caveat, or any
/// of consequence at least a level. It reaches the host as a `carries`
/// predicate whose caveat is [`ANY_CAVEAT`], followed by the level when one is
/// given. See spec/caveat-carries-any-0.1.md.
pub const CARRIES_ANY: &str = "carries_any";

/// The caveat part of a `carries` predicate kind that `carries_any(…)` asks:
/// `carries:*` for any caveat, `carries:*material` for one of consequence
/// `material` or above. No declared caveat is spelled with `*`.
pub const ANY_CAVEAT: &str = "*";

/// Whether a predicate kind is one `carries_any(…)` asks, of evidence, of
/// `latest(…)` or of an occurrence or reading.
fn asks_carries_any(kind: &str) -> bool {
    let kind = kind.strip_prefix(AT_OCCURRENCE).unwrap_or(kind);
    let kind = kind.strip_prefix(AT_LATEST).unwrap_or(kind);
    kind.strip_prefix("carries:")
        .is_some_and(|caveat| caveat.starts_with(ANY_CAVEAT))
}

const CONSEQUENCE_WORDS: [&str; 5] = ["negligible", "low", "material", "high", "catastrophic"];

/// `carries_any(TARGET [, LEVEL])` from its arguments as an ordinary call
/// reads them: `TARGET` is evidence, `latest(NAME)`, `occurrence(E, I)` or
/// `reading(STREAM, I)`, and `LEVEL` a consequence word.
fn carries_any_form(arguments: &[Expr]) -> Result<Node, String> {
    let usage = "carries_any expects carries_any(EVIDENCE) or carries_any(EVIDENCE, CONSEQUENCE), where EVIDENCE may be latest(NAME), occurrence(E, I) or reading(STREAM, I)";
    let (target, level) = match arguments {
        [target] => (target, None),
        [target, level] => (target, Some(level)),
        _ => return Err(usage.into()),
    };
    let level = match level.map(|level| &level.node) {
        None => String::new(),
        Some(Node::Variable(word)) if CONSEQUENCE_WORDS.contains(&word.as_str()) => word.clone(),
        Some(_) => {
            return Err(format!(
                "carries_any's second argument is a consequence: one of {}",
                CONSEQUENCE_WORDS.join(", ")
            ))
        }
    };
    let kind = format!("carries:{ANY_CAVEAT}{level}");
    match &target.node {
        Node::Variable(name) if plain_identifier(name) => Ok(Node::Predicate(kind, name.clone())),
        Node::Latest(name) => Ok(Node::Predicate(format!("{AT_LATEST}{kind}"), name.clone())),
        Node::UserCall(selector, parts) if selector == "occurrence" || selector == "reading" => {
            match parts.as_slice() {
                [evidence, index] => match &evidence.node {
                    Node::Variable(evidence) if plain_identifier(evidence) => Ok(
                        Node::AtOccurrence(kind, evidence.clone(), Box::new(index.clone())),
                    ),
                    _ => Err(format!(
                        "{selector}(…) in carries_any names plain evidence first"
                    )),
                },
                _ => Err(format!(
                    "{selector}(…) in carries_any takes evidence and an index"
                )),
            }
        }
        _ => Err(usage.into()),
    }
}

/// What `in_basis(…)` asks about: a revision of a decision series and a
/// reference to evidence. See spec/caveat-in-basis-0.1.md.
#[derive(Debug, Clone, PartialEq, Eq)]
struct InBasis {
    series: String,
    /// `revision(SERIES, K)`: the first child is K. Otherwise the current
    /// revision.
    revision: bool,
    kind: BasisReference,
    name: String,
}

/// `E`, `latest(NAME)`, or `occurrence(E, N)` / `reading(STREAM, N)`, whose
/// index is the last child.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BasisReference {
    Named,
    Latest,
    /// `occurrence` or `reading`, as written.
    At(&'static str),
}

impl BasisReference {
    fn name(self) -> &'static str {
        match self {
            Self::Named => "named",
            Self::Latest => "latest",
            Self::At(_) => "at",
        }
    }
}

impl InBasis {
    /// The call a 1.0 program meant by `in_basis(…)` when it defines a source
    /// function of that name: the same words, read as ordinary arguments.
    fn as_call(&self, children: &[Expr]) -> Result<Node, String> {
        let mut children = children.iter().cloned();
        let mut next = || children.next().ok_or("in_basis lost an index");
        let variable = |name: &str| Expr::new(Node::Variable(name.to_string()));
        let decision = if self.revision {
            Expr::new(Node::UserCall(
                "revision".into(),
                vec![variable(&self.series)?, next()?],
            ))?
        } else {
            variable(&self.series)?
        };
        let reference = match self.kind {
            BasisReference::Named => variable(&self.name)?,
            BasisReference::Latest => Expr::new(Node::Latest(self.name.clone()))?,
            BasisReference::At(word) => Expr::new(Node::UserCall(
                word.into(),
                vec![variable(&self.name)?, next()?],
            ))?,
        };
        Ok(Node::UserCall(IN_BASIS.into(), vec![decision, reference]))
    }
}

/// The kind the host receives for a selector node: an occurrence predicate
/// gains its prefix, and a revision predicate already carries its own.
fn selector_kind(kind: &str) -> String {
    if kind == AT_REVISION || kind == AT_REVISION_RESOLVED {
        kind.to_string()
    } else {
        format!("{AT_OCCURRENCE}{kind}")
    }
}

pub const MAX_PROVENANCE_BYTES: usize = 65_536;
pub const MAX_TEXT_BYTES: usize = 65_536;

/// Dependencies of an evaluated value, not an assertion that evidence is true
/// or that a caveat is discharged. The host resolves and types graph names.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Provenance {
    pub evidence: NameSet,
    pub caveats: NameSet,
    /// Departed records of each windowed history, one marker per history in
    /// place of their names. Absent unless a record has departed. See
    /// spec/caveat-lineage-compaction-0.1.md.
    #[serde(skip_serializing_if = "BTreeMap::is_empty", with = "departure_markers")]
    pub departed: BTreeMap<String, Marker>,
    /// The names of `evidence` this value inherited through a selection or
    /// reopening qualification rather than read itself. A name it also read
    /// is not here. Only a program with a window keeps it, since only
    /// departure consults it; see spec/caveat-lineage-compaction-0.1.md.
    #[serde(default, skip_serializing_if = "NameSet::is_empty")]
    pub inherited: NameSet,
    /// The take-back caveats among `caveats` that this value holds through a
    /// record rather than a live qualification, so no take-back removes them.
    /// Only a program that takes back keeps any; see
    /// spec/caveat-take-back-0.1.md.
    #[serde(default, skip_serializing_if = "NameSet::is_empty")]
    pub kept: NameSet,
}

/// A provenance's set of names, shared between the values that hold it until
/// one of them changes it: a value copies its inputs' lineage far more often
/// than it adds to it. Reads see the set itself; a write copies it first when
/// another value still shares it. An empty set holds nothing.
#[derive(Debug, Clone, Default)]
pub struct NameSet(Option<Arc<Names>>);

/// One graph name in a lineage. Copying it shares the text rather than
/// allocating it: a value copies its inputs' names far more often than a name
/// is made. It orders and compares by its text, so sets of names list in
/// name order exactly as sets of strings do.
#[derive(Debug, Clone)]
pub struct Name(Arc<str>);

/// Copies of one name share its text, so the same text is found without
/// comparing it.
impl PartialEq for Name {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0) || self.0 == other.0
    }
}

impl Eq for Name {}

impl std::hash::Hash for Name {
    fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
        self.0.hash(state)
    }
}

impl PartialOrd for Name {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for Name {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        if Arc::ptr_eq(&self.0, &other.0) {
            std::cmp::Ordering::Equal
        } else {
            self.0.cmp(&other.0)
        }
    }
}

impl Name {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl std::ops::Deref for Name {
    type Target = str;

    fn deref(&self) -> &str {
        &self.0
    }
}

impl std::borrow::Borrow<str> for Name {
    fn borrow(&self) -> &str {
        &self.0
    }
}

impl AsRef<str> for Name {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Display for Name {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl From<String> for Name {
    fn from(name: String) -> Self {
        Self(Arc::from(name))
    }
}

impl From<&String> for Name {
    fn from(name: &String) -> Self {
        Self(Arc::from(name.as_str()))
    }
}

impl From<&str> for Name {
    fn from(name: &str) -> Self {
        Self(Arc::from(name))
    }
}

/// A name the names index already holds: the copy shares its text.
impl From<Arc<str>> for Name {
    fn from(name: Arc<str>) -> Self {
        Self(name)
    }
}

impl From<Name> for String {
    fn from(name: Name) -> Self {
        name.0.to_string()
    }
}

impl PartialEq<str> for Name {
    fn eq(&self, other: &str) -> bool {
        &*self.0 == other
    }
}

impl PartialEq<&str> for Name {
    fn eq(&self, other: &&str) -> bool {
        &*self.0 == *other
    }
}

impl PartialEq<String> for Name {
    fn eq(&self, other: &String) -> bool {
        &*self.0 == other.as_str()
    }
}

impl serde::Serialize for Name {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.0)
    }
}

impl<'de> serde::Deserialize<'de> for Name {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        String::deserialize(deserializer).map(Self::from)
    }
}

/// The names in name order, each once, and their total bytes, counted as
/// the set is built. A lineage holds one to three names far more often than
/// more, so one or two names are held in the set's own allocation, and more
/// in a sorted list, which finds and joins them with less work than a tree.
#[derive(Debug, Clone)]
struct Names {
    bytes: usize,
    store: Store,
}

/// A held set's names: never none, since an empty set holds no `Names`,
/// and in a list only when there are three or more.
#[derive(Debug, Clone)]
enum Store {
    One([Name; 1]),
    Two([Name; 2]),
    Heap(Vec<Name>),
}

impl Store {
    fn as_slice(&self) -> &[Name] {
        match self {
            Self::One(names) => names,
            Self::Two(names) => names,
            Self::Heap(names) => names,
        }
    }

    /// Names already in name order, each once, at least one.
    fn from_sorted(names: Vec<Name>) -> Self {
        let names = match <[Name; 1]>::try_from(names) {
            Ok(one) => return Self::One(one),
            Err(names) => names,
        };
        match <[Name; 2]>::try_from(names) {
            Ok(two) => Self::Two(two),
            Err(names) => Self::Heap(names),
        }
    }

    /// `held` with `name` placed at `at`: a new store at its exact size.
    fn inserted(held: &[Name], at: usize, name: Name) -> Self {
        if let [only] = held {
            let only = only.clone();
            return Self::Two(if at == 0 { [name, only] } else { [only, name] });
        }
        let mut names = Vec::with_capacity(held.len() + 1);
        names.extend_from_slice(&held[..at]);
        names.push(name);
        names.extend_from_slice(&held[at..]);
        Self::Heap(names)
    }

    /// Take out the name at `at`, in this store of two names or more.
    fn remove(&mut self, at: usize) {
        *self = match std::mem::replace(self, Self::Heap(Vec::new())) {
            Self::Two([first, second]) => Self::One([if at == 0 { second } else { first }]),
            // A list left with two names holds them itself again.
            Self::Heap(mut names) => {
                names.remove(at);
                Self::from_sorted(names)
            }
            // A set of one name is emptied instead.
            one @ Self::One(_) => one,
        };
    }

    /// Place `name` at `at`, in this store.
    fn insert(&mut self, at: usize, name: Name) {
        *self = match std::mem::replace(self, Self::Heap(Vec::new())) {
            Self::One([only]) => Self::Two(if at == 0 { [name, only] } else { [only, name] }),
            Self::Two(two) => {
                let mut names = Vec::with_capacity(4);
                names.extend(two);
                names.insert(at, name);
                Self::Heap(names)
            }
            Self::Heap(mut names) => {
                names.insert(at, name);
                Self::Heap(names)
            }
        };
    }
}

impl Names {
    /// Debug builds: a held set is in name order, each name once, and its
    /// byte count is its names' total.
    #[cfg(debug_assertions)]
    fn check(&self) {
        let names = self.store.as_slice();
        assert!(!names.is_empty(), "a held name set is empty");
        assert!(
            !matches!(&self.store, Store::Heap(names) if names.len() < 3),
            "a name set holds fewer than three names in a list"
        );
        assert!(
            names
                .windows(2)
                .all(|pair| pair[0].as_str() < pair[1].as_str()),
            "a name set is out of order or repeats a name"
        );
        assert_eq!(
            self.bytes,
            names.iter().map(|name| name.len()).sum::<usize>(),
            "a name set counts its bytes wrong"
        );
    }
}

impl NameSet {
    /// Whether both hold the very same set, so neither can add to the other.
    fn shares(&self, other: &Self) -> bool {
        match (&self.0, &other.0) {
            (Some(left), Some(right)) => Arc::ptr_eq(left, right),
            _ => false,
        }
    }

    fn names(&self) -> &[Name] {
        self.0.as_ref().map_or(&[], |set| set.store.as_slice())
    }

    fn position(&self, name: &str) -> Result<usize, usize> {
        self.names()
            .binary_search_by(|held| held.as_str().cmp(name))
    }

    /// Where `name` is or would go. A copy of a held name is found without
    /// comparing its text.
    fn find(&self, name: &Name) -> Result<usize, usize> {
        self.names().binary_search_by(|held| held.cmp(name))
    }

    /// This set joined with `theirs`, or `None` when `theirs` adds no name.
    /// Each name it adds is passed to `check` first, in name order, and the
    /// first refusal is returned with nothing joined. One walk finds the
    /// names and builds the join: a name is looked for by halving what is
    /// left of this set when that is more than four names for each name left
    /// of `theirs`, and by stepping through it otherwise.
    fn joined(
        &self,
        theirs: &Self,
        mut check: impl FnMut(&str) -> Result<(), EvalError>,
    ) -> Result<Option<Self>, EvalError> {
        if theirs.is_empty() || self.shares(theirs) {
            return Ok(None);
        }
        let (ours, names) = (self.names(), theirs.names());
        match (ours, names) {
            ([], _) => {
                for name in names {
                    check(name)?;
                }
                return Ok(Some(theirs.clone()));
            }
            ([held], [name]) => {
                let (first, second) = match held.cmp(name) {
                    std::cmp::Ordering::Equal => return Ok(None),
                    std::cmp::Ordering::Less => (held, name),
                    std::cmp::Ordering::Greater => (name, held),
                };
                check(name)?;
                return Ok(Some(Self(Some(Arc::new(Names {
                    bytes: first.len() + second.len(),
                    store: Store::Two([first.clone(), second.clone()]),
                })))));
            }
            _ => {}
        }
        let mut joined: Option<Vec<Name>> = None;
        // How many of ours are passed, and copied when `joined` is started.
        let mut at = 0;
        for (index, name) in names.iter().enumerate() {
            let rest = &ours[at..];
            let found = if rest.len() > 4 * (names.len() - index) {
                rest.binary_search_by(|held| held.cmp(name))
            } else {
                stepped(rest, name)
            };
            match found {
                Ok(offset) => {
                    if let Some(joined) = &mut joined {
                        joined.extend_from_slice(&rest[..=offset]);
                    }
                    at += offset + 1;
                }
                Err(offset) => {
                    check(name)?;
                    let joined = joined.get_or_insert_with(|| {
                        let mut joined = Vec::with_capacity(ours.len() + names.len() - index);
                        joined.extend_from_slice(&ours[..at]);
                        joined
                    });
                    joined.extend_from_slice(&rest[..offset]);
                    joined.push(name.clone());
                    at += offset;
                }
            }
        }
        Ok(joined.map(|mut joined| {
            joined.extend_from_slice(&ours[at..]);
            Self::from_sorted(joined)
        }))
    }

    /// The names' total bytes.
    fn bytes(&self) -> usize {
        self.0.as_ref().map_or(0, |set| {
            #[cfg(debug_assertions)]
            set.check();
            set.bytes
        })
    }

    pub fn from_single(name: Name) -> Self {
        let bytes = name.len();
        Self(Some(Arc::new(Names {
            bytes,
            store: Store::One([name]),
        })))
    }

    pub fn len(&self) -> usize {
        self.names().len()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_none()
    }

    /// The names in name order.
    pub fn iter(&self) -> std::slice::Iter<'_, Name> {
        self.names().iter()
    }

    pub fn first(&self) -> Option<&Name> {
        self.names().first()
    }

    /// The held name with this text.
    pub fn get(&self, name: &str) -> Option<&Name> {
        self.position(name).ok().map(|at| &self.names()[at])
    }

    /// Whether the set holds `name`, given as any text.
    pub fn contains<Q: AsRef<str> + ?Sized>(&self, name: &Q) -> bool {
        self.position(name.as_ref()).is_ok()
    }

    /// Whether the set holds `name`. A copy of a held name is found without
    /// comparing its text.
    pub fn contains_name(&self, name: &Name) -> bool {
        self.find(name).is_ok()
    }

    /// Whether every name here is also in `other`.
    pub fn is_subset(&self, other: &Self) -> bool {
        self.shares(other)
            || (self.len() <= other.len() && self.iter().all(|name| other.find(name).is_ok()))
    }

    /// The names here that `other` lacks, in name order.
    pub fn difference<'a>(&'a self, other: &'a Self) -> impl Iterator<Item = &'a Name> + 'a {
        self.iter().filter(move |name| other.find(name).is_err())
    }

    /// Add `name`; returns whether it was new. A name already held copies
    /// nothing; a set no other value shares grows in place, and a shared one
    /// is copied once, with the name.
    pub fn insert(&mut self, name: impl Into<Name>) -> bool {
        let name = name.into();
        let Err(at) = self.find(&name) else {
            return false;
        };
        let bytes = name.len();
        match &mut self.0 {
            None => {
                self.0 = Some(Arc::new(Names {
                    bytes,
                    store: Store::One([name]),
                }));
            }
            Some(set) => match Arc::get_mut(set) {
                Some(names) => {
                    names.bytes += bytes;
                    names.store.insert(at, name);
                }
                None => {
                    *set = Arc::new(Names {
                        bytes: set.bytes + bytes,
                        store: Store::inserted(set.store.as_slice(), at, name),
                    });
                }
            },
        }
        true
    }

    /// Remove `name`; returns whether it was held. A name not held copies
    /// nothing, and a set no other value shares shrinks in place.
    pub fn remove<Q: AsRef<str> + ?Sized>(&mut self, name: &Q) -> bool {
        let Ok(at) = self.position(name.as_ref()) else {
            return false;
        };
        if self.len() == 1 {
            self.0 = None;
            return true;
        }
        match self.0.as_mut().and_then(Arc::get_mut) {
            Some(names) => {
                names.bytes -= names.store.as_slice()[at].len();
                names.store.remove(at);
            }
            None => {
                let names = self.names();
                let kept = names[..at]
                    .iter()
                    .chain(&names[at + 1..])
                    .cloned()
                    .collect();
                *self = Self::from_sorted(kept);
            }
        }
        true
    }

    /// Keep only the names `keep` accepts.
    pub fn retain(&mut self, mut keep: impl FnMut(&Name) -> bool) {
        if self.iter().all(&mut keep) {
            return;
        }
        let names: Vec<Name> = self.iter().filter(|name| keep(name)).cloned().collect();
        *self = Self::from_sorted(names);
    }

    pub fn extend<N: Into<Name>>(&mut self, names: impl IntoIterator<Item = N>) {
        for name in names {
            self.insert(name);
        }
    }

    /// A set of names already in name order, each once.
    fn from_sorted(names: Vec<Name>) -> Self {
        Self((!names.is_empty()).then(|| {
            Arc::new(Names {
                bytes: names.iter().map(|name| name.len()).sum(),
                store: Store::from_sorted(names),
            })
        }))
    }

    /// Add every name of `other`, sharing its set when this one is empty and
    /// copying nothing when it adds no name.
    fn absorb(&mut self, other: &Self) {
        if let Ok(Some(joined)) = self.joined(other, |_| Ok(())) {
            *self = joined;
        }
    }
}

/// Where `name` is or would go in `names`, found by stepping from the start:
/// the first place that does not hold a lesser name.
fn stepped(names: &[Name], name: &Name) -> Result<usize, usize> {
    for (at, held) in names.iter().enumerate() {
        match held.cmp(name) {
            std::cmp::Ordering::Less => {}
            std::cmp::Ordering::Equal => return Ok(at),
            std::cmp::Ordering::Greater => return Err(at),
        }
    }
    Err(names.len())
}

impl PartialEq for NameSet {
    fn eq(&self, other: &Self) -> bool {
        self.shares(other) || self.names() == other.names()
    }
}

impl Eq for NameSet {}

impl PartialOrd for NameSet {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

/// Orders as sets of names do: by their names in order.
impl Ord for NameSet {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.names().cmp(other.names())
    }
}

impl PartialEq<BTreeSet<String>> for NameSet {
    fn eq(&self, other: &BTreeSet<String>) -> bool {
        self.len() == other.len() && self.iter().zip(other).all(|(left, right)| left == right)
    }
}

impl serde::Serialize for NameSet {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_seq(self.iter())
    }
}

impl<'de> serde::Deserialize<'de> for NameSet {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        BTreeSet::<Name>::deserialize(deserializer).map(Self::from)
    }
}

impl IntoIterator for NameSet {
    type Item = Name;
    type IntoIter = std::vec::IntoIter<Name>;

    fn into_iter(self) -> Self::IntoIter {
        let names = match self.0.map(|set| Arc::unwrap_or_clone(set).store) {
            None => Vec::new(),
            Some(Store::One(names)) => Vec::from(names),
            Some(Store::Two(names)) => Vec::from(names),
            Some(Store::Heap(names)) => names,
        };
        names.into_iter()
    }
}

impl<'a> IntoIterator for &'a NameSet {
    type Item = &'a Name;
    type IntoIter = std::slice::Iter<'a, Name>;

    fn into_iter(self) -> Self::IntoIter {
        self.iter()
    }
}

impl From<BTreeSet<String>> for NameSet {
    fn from(names: BTreeSet<String>) -> Self {
        Self::from_sorted(names.into_iter().map(Name::from).collect())
    }
}

impl From<BTreeSet<Name>> for NameSet {
    fn from(names: BTreeSet<Name>) -> Self {
        Self::from_sorted(names.into_iter().collect())
    }
}

impl FromIterator<Name> for NameSet {
    fn from_iter<I: IntoIterator<Item = Name>>(names: I) -> Self {
        let mut names: Vec<Name> = names.into_iter().collect();
        names.sort_unstable();
        names.dedup();
        Self::from_sorted(names)
    }
}

impl FromIterator<String> for NameSet {
    fn from_iter<I: IntoIterator<Item = String>>(names: I) -> Self {
        names.into_iter().map(Name::from).collect()
    }
}

/// The departed records of one history that a provenance named: at least
/// `read` of those numbered `from` to `through`, the last departing at
/// `departed_at`.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Marker {
    pub read: u64,
    pub from: u64,
    pub through: u64,
    pub departed_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archive_ref: Option<ArchiveTrace>,
}

impl Marker {
    /// The join: order-independent, so a combined provenance does not depend
    /// on evaluation order. The overlap is not recorded, so `read` is the
    /// larger count, "at least".
    pub fn join(&mut self, other: &Self, history: &str) {
        self.archive_ref = match (&self.archive_ref, &other.archive_ref) {
            (Some(left), Some(right)) => Some(left.join(right, history)),
            _ => None,
        };
        self.read = self.read.max(other.read);
        self.from = self.from.min(other.from);
        self.through = self.through.max(other.through);
        self.departed_at = self.departed_at.max(other.departed_at);
    }

    /// Whether `inner` says no more than this marker: within its range, and
    /// departed no later.
    pub fn contains(&self, inner: &Self) -> bool {
        self.from <= inner.from
            && inner.through <= self.through
            && inner.departed_at <= self.departed_at
    }
}

/// Markers serialize as a list, each with its history, in history order.
pub(crate) mod departure_markers {
    use super::Marker;
    use serde::{Deserialize, Deserializer, Serialize, Serializer};
    use std::collections::BTreeMap;

    #[derive(Serialize, Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Named {
        history: String,
        read: u64,
        from: u64,
        through: u64,
        departed_at: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        archive_ref: Option<crate::reactive_archive::ArchiveTrace>,
    }

    pub fn serialize<S: Serializer>(
        markers: &BTreeMap<String, Marker>,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        serializer.collect_seq(markers.iter().map(|(history, marker)| Named {
            history: history.clone(),
            read: marker.read,
            from: marker.from,
            through: marker.through,
            departed_at: marker.departed_at,
            archive_ref: marker.archive_ref.clone(),
        }))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<BTreeMap<String, Marker>, D::Error> {
        let mut markers = BTreeMap::new();
        for named in Vec::<Named>::deserialize(deserializer)? {
            let marker = Marker {
                read: named.read,
                from: named.from,
                through: named.through,
                departed_at: named.departed_at,
                archive_ref: named.archive_ref,
            };
            if markers.insert(named.history, marker).is_some() {
                return Err(serde::de::Error::custom(
                    "a provenance holds two departure markers for one history",
                ));
            }
        }
        Ok(markers)
    }
}

/// Names gathered in the order they are given, held in place while there
/// are one or two, as most lineages have.
#[derive(Default)]
enum Gathered {
    #[default]
    None,
    One(Name),
    Two(Name, Name),
    More(Vec<Name>),
}

impl Gathered {
    fn push(&mut self, name: Name) {
        *self = match std::mem::take(self) {
            Self::None => Self::One(name),
            Self::One(first) => Self::Two(first, name),
            Self::Two(first, second) => Self::More(vec![first, second, name]),
            Self::More(mut names) => {
                names.push(name);
                Self::More(names)
            }
        };
    }

    /// Each name in the order it was given.
    fn walk(&self) -> impl Iterator<Item = &Name> + '_ {
        let (held, more): ([Option<&Name>; 2], &[Name]) = match self {
            Self::None => ([None, None], &[]),
            Self::One(name) => ([Some(name), None], &[]),
            Self::Two(first, second) => ([Some(first), Some(second)], &[]),
            Self::More(names) => ([None, None], names),
        };
        held.into_iter().flatten().chain(more)
    }

    /// The set of these names: in name order, each once.
    fn into_set(self) -> NameSet {
        match self {
            Self::None => NameSet::default(),
            Self::One(name) => NameSet(Some(Arc::new(Names {
                bytes: name.len(),
                store: Store::One([name]),
            }))),
            Self::Two(first, second) => match first.cmp(&second) {
                std::cmp::Ordering::Equal => Self::One(first).into_set(),
                std::cmp::Ordering::Less => NameSet::pair(first, second),
                std::cmp::Ordering::Greater => NameSet::pair(second, first),
            },
            Self::More(mut names) => {
                names.sort_unstable();
                names.dedup();
                NameSet::from_sorted(names)
            }
        }
    }
}

impl NameSet {
    /// Two names in name order.
    fn pair(first: Name, second: Name) -> Self {
        Self(Some(Arc::new(Names {
            bytes: first.len() + second.len(),
            store: Store::Two([first, second]),
        })))
    }
}

impl Provenance {
    /// Construct a sorted, deduplicated trace without truncating dependencies.
    pub fn from_names(
        evidence: impl IntoIterator<Item = String>,
        caveats: impl IntoIterator<Item = String>,
    ) -> Result<Self, EvalError> {
        Self::from_shared(
            evidence.into_iter().map(Name::from),
            caveats.into_iter().map(Name::from),
        )
    }

    /// `from_names` for names already made, such as the names index's own,
    /// which the lineage then shares. When every name given fits within the
    /// limits together, as good as every lineage does, the sets are built
    /// directly; otherwise the names are added one by one, so a lineage past
    /// a limit is refused at the same name, with the same message.
    pub(crate) fn from_shared(
        evidence: impl IntoIterator<Item = Name>,
        caveats: impl IntoIterator<Item = Name>,
    ) -> Result<Self, EvalError> {
        let (mut count, mut bytes) = (0usize, 0usize);
        let mut gather = |names: &mut Gathered, name: Name| {
            count += 1;
            bytes = bytes.saturating_add(name.len());
            names.push(name);
        };
        let mut given_evidence = Gathered::None;
        for name in evidence {
            gather(&mut given_evidence, name);
        }
        let mut given_caveats = Gathered::None;
        for name in caveats {
            gather(&mut given_caveats, name);
        }
        if count <= MAX_PROVENANCE_IDENTIFIERS && bytes <= MAX_PROVENANCE_BYTES {
            // Every name fits, since all of them together do.
            return Ok(Self {
                evidence: given_evidence.into_set(),
                caveats: given_caveats.into_set(),
                ..Self::default()
            });
        }
        Self::added_one_by_one(
            given_evidence
                .walk()
                .map(|name| (true, name.clone()))
                .chain(given_caveats.walk().map(|name| (false, name.clone()))),
        )
    }

    /// What `merge` makes of this lineage and the one `from_shared` makes of
    /// the single name `name`, as evidence or as a caveat, without making
    /// that lineage: the same checks in the same order, so the same refusal,
    /// and the same lineage. Evidence read here is no longer inherited.
    pub(crate) fn merge_name(&mut self, name: Name, is_evidence: bool) -> Result<(), EvalError> {
        // What `from_shared` checks of the one name, then what `merge` checks.
        check_provenance_size(1, 0, name.len())?;
        let (count, bytes) = self.size()?;
        let names = if is_evidence {
            &mut self.evidence
        } else {
            &mut self.caveats
        };
        if names.find(&name).is_err() {
            check_provenance_size(count + 1, bytes, name.len())?;
        }
        if is_evidence {
            self.inherited.remove(&*name);
            self.evidence.insert(name);
        } else {
            self.caveats.insert(name);
        }
        Ok(())
    }

    /// The names added in turn, each set's repeats skipped, refused at the
    /// first name past a limit.
    fn added_one_by_one(names: impl Iterator<Item = (bool, Name)>) -> Result<Self, EvalError> {
        let mut result = Self::default();
        let mut count = 0;
        let mut bytes = 0;
        for (is_evidence, name) in names {
            let names = if is_evidence {
                &mut result.evidence
            } else {
                &mut result.caveats
            };
            if names.contains(&name) {
                continue;
            }
            check_provenance_size(count + 1, bytes, name.len())?;
            count += 1;
            bytes += name.len();
            names.insert(name);
        }
        Ok(result)
    }

    /// Fast constructor for one evidence name with no caveats.
    pub fn from_single_evidence(evidence: Name) -> Result<Self, EvalError> {
        check_provenance_size(1, 0, evidence.len())?;
        Ok(Self {
            evidence: NameSet::from_single(evidence),
            ..Self::default()
        })
    }

    /// Fast constructor for one evidence name and one caveat name.
    pub fn from_evidence_and_caveat(evidence: Name, caveat: Name) -> Result<Self, EvalError> {
        let ev_len = evidence.len();
        check_provenance_size(1, 0, ev_len)?;
        check_provenance_size(2, ev_len, caveat.len())?;
        Ok(Self {
            evidence: NameSet::from_single(evidence),
            caveats: NameSet::from_single(caveat),
            ..Self::default()
        })
    }

    pub fn is_empty(&self) -> bool {
        self.evidence.is_empty() && self.caveats.is_empty() && self.departed.is_empty()
    }

    /// Whether this lineage holds nothing at all, inherited and kept names
    /// included: merging it changes nothing, and merging into it gives the
    /// other lineage, once checked.
    pub(crate) fn holds_nothing(&self) -> bool {
        self.is_empty() && self.inherited.is_empty() && self.kept.is_empty()
    }

    /// The names this value read itself: `evidence` less `inherited`.
    pub fn own_evidence(&self) -> impl Iterator<Item = &Name> {
        self.evidence
            .iter()
            .filter(|name| !self.inherited.contains(*name))
    }

    /// Merge `other` as inherited through a qualification: its names are
    /// inherited here unless this value read them itself.
    pub fn merge_inherited(&mut self, other: &Self) -> Result<(), EvalError> {
        let mut inherited = other.clone();
        inherited.inherited = inherited.evidence.clone();
        self.merge(&inherited)
    }

    /// A record of `history` numbered `number` departs at `sequence`: if this
    /// provenance names it, the name leaves `evidence` and `inherited` and
    /// joins the history's marker. Returns whether it named it.
    pub fn depart(
        &mut self,
        record: &str,
        history: &str,
        number: u64,
        sequence: u64,
        source_id: &str,
    ) -> bool {
        if !self.evidence.remove(record) {
            return false;
        }
        self.inherited.remove(record);
        let trace = ArchiveTrace::record(source_id, history, record, sequence);
        self.departed
            .entry(history.to_string())
            .and_modify(|marker| {
                marker.archive_ref = marker
                    .archive_ref
                    .as_ref()
                    .map(|root| root.join(&trace, history));
                marker.read += 1;
                marker.from = marker.from.min(number);
                marker.through = marker.through.max(number);
                marker.departed_at = sequence;
            })
            .or_insert(Marker {
                read: 1,
                from: number,
                through: number,
                departed_at: sequence,
                archive_ref: Some(trace),
            });
        true
    }

    /// Keep each of `caveats` this value carries: a record holds it now.
    pub fn keep<'a>(&mut self, caveats: impl IntoIterator<Item = &'a String>) {
        for caveat in caveats {
            if self.caveats.contains(caveat) && !self.kept.contains(caveat) {
                self.kept.insert(caveat.clone());
            }
        }
    }

    /// A marker counts as one identifier, its history's name as its bytes.
    fn size(&self) -> Result<(usize, usize), EvalError> {
        let count = self
            .evidence
            .len()
            .checked_add(self.caveats.len())
            .and_then(|count| count.checked_add(self.departed.len()))
            .ok_or_else(provenance_identifier_error)?;
        check_provenance_size(count, 0, 0)?;
        let mut bytes = self.evidence.bytes() + self.caveats.bytes();
        if !self.departed.is_empty() {
            bytes += self.departed.keys().map(String::len).sum::<usize>();
        }
        check_provenance_size(count, 0, bytes)?;
        Ok((count, bytes))
    }

    /// Recheck public fields at a trust boundary before accepting host metadata.
    pub fn validate(&self) -> Result<(), EvalError> {
        self.size().map(|_| ())
    }

    /// Union is deterministic and preserves both dependency categories.
    pub fn union(&self, other: &Self) -> Result<Self, EvalError> {
        // merge checks both sides, this one first.
        let mut result = self.clone();
        result.merge(other)?;
        Ok(result)
    }

    /// An overflow leaves `self` unchanged. No identifier is silently dropped.
    /// A name either side read itself is read here, so `inherited` keeps only
    /// names neither side read; markers for one history join.
    pub fn merge(&mut self, other: &Self) -> Result<(), EvalError> {
        if self.holds_nothing() {
            if other.holds_nothing() {
                return Ok(());
            }
            other.validate()?;
            *self = other.clone();
            return Ok(());
        }
        if other.holds_nothing() {
            self.validate()?;
            return Ok(());
        }
        let (mut count, mut bytes) = self.size()?;
        other.validate()?;
        let mut check = |name: &str| {
            check_provenance_size(count + 1, bytes, name.len())?;
            count += 1;
            bytes += name.len();
            Ok::<(), EvalError>(())
        };
        let evidence = self.evidence.joined(&other.evidence, &mut check)?;
        let caveats = self.caveats.joined(&other.caveats, &mut check)?;
        for history in other.departed.keys() {
            if !self.departed.contains_key(history) {
                check(history)?;
            }
        }
        if !self.inherited.is_empty() || !other.inherited.is_empty() {
            let inherited = self
                .inherited
                .iter()
                .filter(|name| !other.evidence.contains(*name) || other.inherited.contains(*name))
                .chain(other.inherited.iter().filter(|name| {
                    !self.evidence.contains(*name) || self.inherited.contains(*name)
                }))
                .cloned()
                .collect();
            self.inherited = inherited;
        }
        if let Some(evidence) = evidence {
            self.evidence = evidence;
        }
        if let Some(caveats) = caveats {
            self.caveats = caveats;
        }
        self.kept.absorb(&other.kept);
        for (history, marker) in &other.departed {
            self.departed
                .entry(history.clone())
                .and_modify(|joined| joined.join(marker, history))
                .or_insert_with(|| marker.clone());
        }
        Ok(())
    }

    /// What `merge` would make of this value, or `None` when it would make
    /// the same value: a record that already holds all of `other` is left
    /// as it is, so a map that shares it is not copied to write it back.
    /// Fails exactly as `merge` does.
    pub(crate) fn merged(&self, other: &Self) -> Result<Option<Self>, EvalError> {
        let mut merged = self.clone();
        merged.merge(other)?;
        Ok((merged != *self).then_some(merged))
    }

    /// Merge each of `others` in turn: what `merge` makes of this lineage
    /// and the first, then of that and the second, and so on, refused where
    /// one of those merges is, with the same message. A count of a history's
    /// records gathers every record's lineage this way, and merged in turn
    /// each merge copies all the names gathered before it, so
    /// `Self::AT_ONCE` lineages or more are joined in one pass where they
    /// can be (`merged_at_once`).
    #[inline]
    pub(crate) fn merge_each<'a>(
        &mut self,
        others: impl ExactSizeIterator<Item = &'a Self>,
    ) -> Result<(), EvalError> {
        if others.len() < Self::AT_ONCE {
            for other in others {
                self.merge(other)?;
            }
            return Ok(());
        }
        self.merge_many(&others.collect::<Vec<_>>())
    }

    /// The fewest lineages `merge_each` joins in one pass.
    const AT_ONCE: usize = 3;

    /// `merge_each`, for lineages listed once: in one pass if they can be
    /// joined so, and in turn otherwise.
    fn merge_many(&mut self, others: &[&Self]) -> Result<(), EvalError> {
        if self.merged_at_once(others) {
            return Ok(());
        }
        for other in others {
            self.merge(other)?;
        }
        Ok(())
    }

    /// `merge_each` in one pass, for lineages with no marker and no
    /// inherited evidence, as nearly all are, whose names fit the limits
    /// together. Merged in turn, none of them could be refused, since no
    /// merge holds more than all of them do; and with no marker and nothing
    /// inherited on either side, `merge` joins the evidence, the caveats and
    /// the kept caveats and does nothing else, so their joins are the
    /// lineage. Returns whether it was done; if not, this lineage is as it
    /// was.
    fn merged_at_once(&mut self, others: &[&Self]) -> bool {
        let joins = |lineage: &Self| lineage.departed.is_empty() && lineage.inherited.is_empty();
        if !joins(self) || !others.iter().all(|other| joins(other)) {
            return false;
        }
        let mut evidence = Joiner::of(&self.evidence);
        let mut caveats = Joiner::of(&self.caveats);
        let mut kept = Joiner::of(&self.kept);
        for other in others {
            // More names in one set than a lineage may hold: merged in turn,
            // a merge is refused.
            if !evidence.take(&other.evidence)
                || !caveats.take(&other.caveats)
                || !kept.take(&other.kept)
            {
                return false;
            }
        }
        let (evidence, caveats) = (evidence.joined(), caveats.joined());
        // As `size` checks a lineage that holds no marker.
        let count = evidence.len() + caveats.len();
        let bytes = evidence.bytes() + caveats.bytes();
        if check_provenance_size(count, 0, bytes).is_err() {
            return false;
        }
        self.evidence = evidence;
        self.caveats = caveats;
        self.kept = kept.joined();
        true
    }
}

/// One name set of each of many lineages, joined in one pass
/// (`Provenance::merged_at_once`).
struct Joiner<'a> {
    /// The set taken last: one that shares it adds no name.
    last: Option<&'a NameSet>,
    /// The set with the most names of those taken: the join itself, if no
    /// other set has a name it lacks, and then the join shares it.
    widest: Option<&'a NameSet>,
    /// The names of the sets taken, in name order, each once, from the
    /// second set on: a set alone is not listed.
    names: Vec<&'a Name>,
}

impl<'a> Joiner<'a> {
    fn of(set: &'a NameSet) -> Self {
        let set = (!set.is_empty()).then_some(set);
        Self {
            last: set,
            widest: set,
            names: Vec::new(),
        }
    }

    /// Take `set` too: its names are walked through the names taken, as
    /// `NameSet::joined` walks one set's through another's, and each new one
    /// is placed among them. Returns whether the names taken are still no
    /// more than a lineage may hold.
    fn take(&mut self, set: &'a NameSet) -> bool {
        if set.is_empty() {
            return true;
        }
        let Some(last) = self.last.replace(set) else {
            self.widest = Some(set);
            return true;
        };
        if last.shares(set) {
            return true;
        }
        if self.widest.is_none_or(|widest| widest.len() < set.len()) {
            self.widest = Some(set);
        }
        let names = set.names();
        if self.names.is_empty() {
            // Room for both sets, and for a name of each set to come.
            self.names.reserve(2 * (last.len() + names.len()));
            self.names.extend(last);
        }
        // How many of the names taken are passed.
        let mut at = 0;
        for (index, name) in names.iter().enumerate() {
            match Self::find(&self.names[at..], name, names.len() - index) {
                Ok(offset) => at += offset + 1,
                Err(offset) => {
                    at += offset;
                    self.names.insert(at, name);
                    at += 1;
                }
            }
        }
        self.names.len() <= MAX_PROVENANCE_IDENTIFIERS
    }

    /// Where `name` is or would go in `rest`, what a walk has left of the
    /// names taken, with `left` names left to look for, this one counted:
    /// found by halving `rest` or by stepping through it, as
    /// `NameSet::joined` chooses.
    fn find(rest: &[&Name], name: &Name, left: usize) -> Result<usize, usize> {
        if rest.len() > 4 * left {
            return rest.binary_search_by(|held| (*held).cmp(name));
        }
        for (at, held) in rest.iter().enumerate() {
            match (*held).cmp(name) {
                std::cmp::Ordering::Less => {}
                std::cmp::Ordering::Equal => return Ok(at),
                std::cmp::Ordering::Greater => return Err(at),
            }
        }
        Err(rest.len())
    }

    /// The join of the sets taken.
    fn joined(self) -> NameSet {
        match self.widest {
            // No set, or sets that all share one.
            widest if self.names.is_empty() => widest.cloned().unwrap_or_default(),
            // Every name taken is the widest set's: no other added one.
            Some(widest) if widest.len() == self.names.len() => widest.clone(),
            _ => NameSet::from_sorted(self.names.into_iter().cloned().collect()),
        }
    }
}

/// Add what one read rests on to an evaluation's provenance, which only
/// reads have built: a read resting on nothing changes nothing, and the
/// first read's provenance, once checked, is the whole of it.
fn read_into(provenance: &RefCell<Provenance>, read: Provenance) -> Result<(), EvalError> {
    if read.holds_nothing() {
        return Ok(());
    }
    let mut provenance = provenance.borrow_mut();
    if provenance.holds_nothing() {
        read.validate()?;
        *provenance = read;
        return Ok(());
    }
    provenance.merge(&read)
}

/// Both provenance bounds are the same resource, a value's lineage, so both
/// are refused as `limit/provenance_limit`. The texts are unchanged from
/// when they were fatal.
fn provenance_identifier_error() -> EvalError {
    EvalError::new(
        EvalFailure::ProvenanceLimit,
        format!("value provenance exceeds limit {MAX_PROVENANCE_IDENTIFIERS} identifiers"),
    )
}

fn check_provenance_size(count: usize, bytes: usize, additional: usize) -> Result<(), EvalError> {
    if count > MAX_PROVENANCE_IDENTIFIERS {
        return Err(provenance_identifier_error());
    }
    if bytes
        .checked_add(additional)
        .is_none_or(|total| total > MAX_PROVENANCE_BYTES)
    {
        return Err(EvalError::new(
            EvalFailure::ProvenanceLimit,
            format!("value provenance exceeds limit {MAX_PROVENANCE_BYTES} name bytes"),
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
pub struct Tracked<T> {
    pub value: T,
    pub provenance: Provenance,
}

impl<T> Tracked<T> {
    pub fn plain(value: T) -> Self {
        Self {
            value,
            provenance: Provenance::default(),
        }
    }

    /// Numeric finiteness is checked by expression evaluation; this generic
    /// constructor checks only the dependency metadata.
    pub fn new(value: T, provenance: Provenance) -> Result<Self, EvalError> {
        provenance.validate()?;
        Ok(Self { value, provenance })
    }
}

/// What an expression may read. See `Expr::collect_reads`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Reads {
    /// Numeric names looked up: states, constants, parameters or locals.
    pub names: BTreeSet<String>,
    /// Queries the epistemic graph, a reading stream or a decision series.
    pub graph: bool,
    /// Reads the session clock independently of numeric state and the graph.
    pub clock: bool,
    /// Could read anything; never skip it.
    pub anything: bool,
    /// Evidence named by `observed(...)`.
    pub observed: BTreeSet<String>,
    /// Every name a graph or history read names: the history, evidence,
    /// commitment or caveat it asks about.
    pub graph_names: BTreeSet<String>,
    /// A graph read that names nothing it could be scoped to.
    pub graph_unnamed: bool,
}

/// What a read takes of the thing it names, for the bound of finding D054.
/// Evidence and a caveat are read through their records by every read but
/// a withdrawal predicate, and a stream's readings by every read but a
/// value read and `has_sample`, which take the readings as they were taken
/// (D100), and a withdrawal predicate. A decision's parts have bounds of
/// their own, so each read of one takes only the parts the runtime reads
/// for it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Read {
    /// `observed`, `carries`, `examined` and `qualified`: the records of the
    /// evidence, of the stream's readings or of the caveat.
    Records,
    /// `latest`, `history_at`, `history_count`, a fold and `has_sample`: a
    /// stream's readings with its selection, or a series' bases with its
    /// selection.
    Value,
    /// `grounds_of`: a revision's grounds, with the series' selection.
    Grounds,
    /// `outcome` and `resolved`: a revision's outcome, or, for `resolved`,
    /// the series' selection where it has none.
    Outcome,
    /// `committed` and `in_basis`: a revision's basis and its reopening
    /// record, its `committed` record and, for `committed`, the series'
    /// selection. `in_basis` asks about one revision and reads no
    /// selection; the bound gives it the selection all the same, which
    /// widens nothing, since the bases take what a selection holds.
    Committed,
    /// `reopened` and `on_hold`: what `committed` takes, the `reopened`
    /// record, and each cause of the reopening through its records.
    Reopened,
    /// `withdrawn`, `rests_on_withdrawn` and `permission_withdrawn`: the
    /// `withdrawn` record of what the predicate asks about, and the reason
    /// of each withdrawal it finds through its records. Nothing else of the
    /// evidence or the decision it asks about.
    Withdrawn,
    /// `reinstated`: the `reinstated` record of what the predicate asks about,
    /// and the reason of each reinstatement of it through its records.
    Reinstated,
}

/// What an expression's value can carry the lineage of (finding D054): the
/// states it reads, and every graph or history name it asks about with what
/// the read takes of it. See `Expr::collect_carried`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Carried {
    /// Numeric names looked up, and the states `has_caveat` and `is_set`
    /// ask about. Parameters and constants carry nothing of their own.
    pub states: BTreeSet<String>,
    /// The evidence, stream, series, commitment or caveat each graph or
    /// history read names, and what the read takes of it.
    pub graph: BTreeSet<(Read, String)>,
    /// Could read anything.
    pub anything: bool,
}

impl Carried {
    /// What a predicate `kind` asked of `name` reads, as `predicate_tracked`
    /// answers it. An occurrence or a `latest` asks the same of the record
    /// it names.
    fn predicate(&mut self, kind: &str, name: &str) {
        let read = match kind {
            IS_SET => {
                self.states.insert(name.into());
                return;
            }
            _ if kind.starts_with("has_caveat:") => {
                self.states.insert(name.into());
                return;
            }
            "committed" => Read::Committed,
            "reopened" | ON_HOLD => Read::Reopened,
            RESOLVED | AT_REVISION_RESOLVED => Read::Outcome,
            "withdrawn"
            | "withdrawn_latest"
            | "permission_withdrawn"
            | "rests_on_withdrawn"
            | AT_REVISION => Read::Withdrawn,
            REINSTATED => Read::Reinstated,
            // What `latest` reads, or the selection alone.
            "has_sample" => Read::Value,
            // `observed`, `carries`, `examined` and the rest.
            _ => Read::Records,
        };
        self.graph.insert((read, name.into()));
    }
}

/// What an expression's grounds can carry from (finding D054): what each
/// read gives a value's grounds as `evaluate_grounds` reads it, which is
/// less than its lineage. See `Expr::collect_grounded`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Grounded {
    /// The states whose grounds it reads: a numeric name, and the states
    /// `has_caveat` and `is_set` ask about.
    pub states: BTreeSet<String>,
    /// The decisions whose grounds `committed`, `reopened` and `in_basis`
    /// read.
    pub decisions: BTreeSet<String>,
    /// The decisions whose reopening causes `reopened` names.
    pub causes: BTreeSet<String>,
    /// The decisions whose hold reasons `on_hold` names.
    pub holds: BTreeSet<String>,
    /// Asks a withdrawal predicate, whose grounds name the reasons of the
    /// withdrawals it finds.
    pub withdrawals: bool,
    /// Evidence asked by `reinstated(E)`, whose grounds name the reasons of
    /// its reinstatements.
    pub reinstated: BTreeSet<String>,
    /// The evidence or stream `qualified`, `observed` and `carries` name,
    /// with its caveats and without what its records hold.
    pub named: BTreeSet<String>,
    /// The names read as the lineage reads them, with what the read takes:
    /// through a history or an outcome, and `has_sample` and `resolved`.
    pub graph: BTreeSet<(Read, String)>,
    /// Could read anything.
    pub anything: bool,
}

impl Grounded {
    /// What a predicate `kind` asked of `name` gives grounds, as
    /// `predicate_grounds` answers it. An occurrence or a `latest` asks the
    /// same of the record it names.
    fn predicate(&mut self, kind: &str, name: &str) {
        match kind {
            IS_SET => {
                self.states.insert(name.into());
            }
            _ if kind.starts_with("has_caveat:") => {
                self.states.insert(name.into());
            }
            "committed" => {
                self.decisions.insert(name.into());
            }
            "reopened" => {
                self.decisions.insert(name.into());
                self.causes.insert(name.into());
            }
            ON_HOLD => {
                self.holds.insert(name.into());
            }
            "withdrawn"
            | "withdrawn_latest"
            | "permission_withdrawn"
            | "rests_on_withdrawn"
            | AT_REVISION => self.withdrawals = true,
            REINSTATED => {
                self.reinstated.insert(name.into());
            }
            "observed" => {
                self.named.insert(name.into());
            }
            _ if kind.starts_with("carries:") => {
                self.named.insert(name.into());
            }
            // The caveat and those that qualify it, no evidence.
            "examined" => {}
            // The outcome's lineage, as the lineage reads it.
            RESOLVED | AT_REVISION_RESOLVED => {
                self.graph.insert((Read::Outcome, name.into()));
            }
            // What `latest` reads, as the lineage reads it.
            "has_sample" => {
                self.graph.insert((Read::Value, name.into()));
            }
            // The rest: as the lineage reads.
            _ => {
                self.graph.insert((Read::Records, name.into()));
            }
        }
    }
}

/// What a route term compares its name with: a number in the source, or a
/// name, which the host reads at load if it names a fixed value. See
/// [`Expr::compile_route_expr`].
#[derive(Debug, Clone, PartialEq)]
pub enum RouteValue {
    Number(f64),
    Name(String),
}

/// How a guard's route reads a `true` in its leading `and` chain, whether it
/// is written out, in parentheses or named by a define (finding D116).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrueInRoute {
    /// The run ends at a `true`, as at any term other than `NAME == VALUE`
    /// (spec/caveat-routed-work-0.1.md, "Routes").
    Ends,
    /// As 1.5.0 read it: a `true` neither joins the route nor ends it.
    ReadPast,
}

/// A parsed expression with finite, canonical number literals.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Expr {
    node: Node,
    depth: usize,
}

// Keep `Node` and `Expr` compact on both 32-bit WebAssembly (32 / 36 bytes)
// and 64-bit native targets (64 / 72 bytes). Storing parsed numbers must not
// bump `Node`'s alignment to 8 bytes on wasm32 (which would grow `Expr` to 48).
const _: () = {
    assert!(std::mem::align_of::<Number>() <= 4);
    #[cfg(target_pointer_width = "32")]
    {
        assert!(std::mem::size_of::<Node>() == 32);
        assert!(std::mem::size_of::<Expr>() == 36);
    }
    #[cfg(target_pointer_width = "64")]
    {
        assert!(std::mem::size_of::<Node>() == 64);
        assert!(std::mem::size_of::<Expr>() == 72);
    }
};

/// A pure source function with numeric parameters. Definitions may refer to other functions
/// in any declaration order, but cannot capture state or graph predicates.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FunctionDef {
    pub name: String,
    pub parameters: Vec<String>,
    pub body: Expr,
    /// Set only for the standard `min` and `max` of a session under Caveat
    /// 2's defaults (spec/caveat-defaults-0.1.md): a call of the function
    /// that a program writes outside a function body is marked as this
    /// choice (`Node::ChosenCall`), and rests on the argument it returns, as
    /// `lowest` and `highest` do (spec/caveat-choices-0.1.md). A call inside
    /// a function body and a fold's reducer are not marked: their operands
    /// are plain values, with no grounds to choose between.
    pub choice: Option<Extremum>,
}

/// Which of its two arguments a call of a standard function returns, and so
/// rests on, where it is read as a choice (`FunctionDef::choice`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Extremum {
    /// `min(A, B)`: the smaller, as `lowest(A, B)` chooses.
    Lowest,
    /// `max(A, B)`: the larger, as `highest(A, B)` chooses.
    Highest,
}

impl Extremum {
    /// Whether the left argument is the one returned: the smaller for
    /// `Lowest`, the larger for `Highest`, and never on a tie, where the
    /// right one is. This is the test of the standard bodies,
    /// `if(left < right, left, right)` and `if(left > right, left, right)`,
    /// and of `lowest` and `highest`.
    fn takes_left(self, left: f64, right: f64) -> bool {
        match self {
            Self::Lowest => left < right,
            Self::Highest => left > right,
        }
    }

    /// Whether `value`, what the call's body came to, is the argument
    /// `takes_left` names, bit for bit. An evaluation that failed has no
    /// value to compare.
    fn returns(self, left: f64, right: f64, value: &Result<Value, EvalError>) -> bool {
        let chosen = if self.takes_left(left, right) {
            left
        } else {
            right
        };
        match value {
            Ok(Value::Number(value)) => value.to_bits() == chosen.to_bits(),
            Ok(_) => false,
            Err(_) => true,
        }
    }
}

thread_local! {
    /// Set when an expansion reads a call of a standard function as its
    /// choice (`FunctionDef::choice`). The loader clears it before it expands
    /// a program's expressions and takes it after them (`take_choice_read`),
    /// which is how a session knows that Caveat 2's defaults read its program
    /// otherwise than Caveat 1's do.
    static CHOICE_READ: Cell<bool> = const { Cell::new(false) };
}

/// Whether an expansion on this thread read a call as a choice since the
/// last call of this function, which clears the answer.
pub(crate) fn take_choice_read() -> bool {
    CHOICE_READ.replace(false)
}

/// Caveat 2's defaults: a call of the standard `min` or `max` of
/// `functions` that a program writes outside a function body rests on the
/// argument it returns (`FunctionDef::choice`). Call it once the registry is
/// validated: the function bodies are checked as they stand, and stay what
/// every call evaluates.
pub(crate) fn read_min_and_max_as_choices(functions: &mut BTreeMap<String, FunctionDef>) {
    for (name, choice) in [("min", Extremum::Lowest), ("max", Extremum::Highest)] {
        if let Some(definition) = functions.get_mut(name) {
            debug_assert_eq!(definition.parameters.len(), 2);
            definition.choice = Some(choice);
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Node {
    Number(Number),
    /// A `threshold NAME = NUMBER;` read: its value, kept with its name so
    /// that a commitment can list it. See spec/caveat-thresholds-0.1.md.
    Threshold(String, Number),
    Elapsed,
    Bool(bool),
    Text(String),
    Variable(String),
    Unary(Unary, Box<Expr>),
    Binary(Binary, Box<Expr>, Box<Expr>),
    Function(Function, Vec<Expr>),
    UserCall(String, Vec<Expr>),
    // Keep arguments even when the body ignores them: function arguments are
    // numeric and evaluated eagerly, so `constant(1 / 0)` must still fail.
    ExpandedCall(Vec<Expr>, Box<Expr>),
    /// A parameter read inside an expanded call's body: the position of the
    /// argument in the innermost enclosing `ExpandedCall`, whose arguments
    /// are evaluated once before its body. The body refers to the argument
    /// instead of holding a copy, so a parameter read twice does not double
    /// the expansion (finding D034: nested `min` over eight values).
    Argument(usize),
    Predicate(String, String),
    /// `observed`, `withdrawn` or `carries` asked of `occurrence(EVIDENCE,
    /// INDEX)`: the predicate's kind, the renewable evidence and the index.
    /// See spec/caveat-earlier-occurrence-0.1.md. Also
    /// `rests_on_withdrawn(revision(SERIES, INDEX))`, with kind
    /// [`AT_REVISION`] and the series in place of the evidence. See
    /// spec/caveat-past-revisions-0.1.md.
    AtOccurrence(String, String, Box<Expr>),
    /// `in_basis(SERIES | revision(SERIES, K), REFERENCE)`: its children are
    /// K, if any, then the reference's index, if any.
    InBasis(Box<InBasis>, Vec<Expr>),
    /// `outcome(SERIES)`, or `outcome(revision(SERIES, INDEX))` with the
    /// index. See spec/caveat-outcomes-0.1.md.
    Outcome(String, Option<Box<Expr>>),
    Latest(String),
    /// `grounds_of(SERIES)`: the current revision's value, with its frozen
    /// grounds as basis. See spec/caveat-grounds-of-0.1.md.
    GroundsOf(String),
    HistoryCount(String),
    HistoryAt(String, Box<Expr>),
    Fold(String, Box<Expr>, String),
    ExpandedFold(String, Box<Expr>, Box<Expr>),
    Qualified(Box<Expr>, String, Vec<String>),
    If(Box<Expr>, Box<Expr>, Box<Expr>),
    Require(Box<Expr>, Box<Expr>),
    /// `only_if(CONDITION, VALUE)`: VALUE when CONDITION holds, else 0. The
    /// condition is lineage, not grounds (spec/caveat-only-if-0.1.md).
    OnlyIf(Box<Expr>, Box<Expr>),
    /// `choose(CONDITION, YES, NO)`: YES when CONDITION holds, else NO. The
    /// condition is lineage, not grounds (spec/caveat-choices-0.1.md).
    Choose(Box<Expr>, Box<Expr>, Box<Expr>),
    /// `lowest(A, B)`: the smaller of A and B (B on a tie). Both arguments are
    /// lineage; only the returned argument is grounds (spec/caveat-choices-0.1.md).
    Lowest(Box<Expr>, Box<Expr>),
    /// `highest(A, B)`: the larger of A and B (B on a tie). Both arguments are
    /// lineage; only the returned argument is grounds (spec/caveat-choices-0.1.md).
    Highest(Box<Expr>, Box<Expr>),
    /// A call of the standard `min` or `max` as Caveat 2's defaults read it
    /// (spec/caveat-defaults-0.1.md): the call as every release expands it,
    /// an `ExpandedCall` of two arguments, whose grounds are those of the
    /// argument it returns, as `lowest` and `highest` choose them. Only what
    /// the value rests on differs from the call inside. Its value, its size
    /// and depth, what it reads, what an evaluation charges for it and the
    /// releases that read it are the call's, so the same programs load and
    /// link the same way under either defaults.
    ChosenCall(Extremum, Box<Expr>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Unary {
    Positive,
    Negative,
    Not,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Binary {
    Add,
    Subtract,
    Multiply,
    Divide,
    Equal,
    NotEqual,
    Less,
    LessEqual,
    Greater,
    GreaterEqual,
    And,
    Or,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Function {
    Sin,
    Cos,
    Sqrt,
    Atan2,
    Floor,
    Ceil,
    Round,
    Text,
    IdText,
}

impl Function {
    fn named(name: &str) -> Option<Self> {
        match name {
            "sin" => Some(Self::Sin),
            "cos" => Some(Self::Cos),
            "sqrt" => Some(Self::Sqrt),
            "atan2" => Some(Self::Atan2),
            "floor" => Some(Self::Floor),
            "ceil" => Some(Self::Ceil),
            "round" => Some(Self::Round),
            "text" => Some(Self::Text),
            "id_text" => Some(Self::IdText),
            _ => None,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Sin => "sin",
            Self::Cos => "cos",
            Self::Sqrt => "sqrt",
            Self::Atan2 => "atan2",
            Self::Floor => "floor",
            Self::Ceil => "ceil",
            Self::Round => "round",
            Self::Text => "text",
            Self::IdText => "id_text",
        }
    }

    fn arity(self) -> usize {
        match self {
            Self::Atan2 => 2,
            _ => 1,
        }
    }
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(untagged)]
pub enum Value {
    Number(f64),
    Bool(bool),
    Text(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ValueType {
    Number,
    Bool,
    Text,
}

impl ValueType {
    fn name(self) -> &'static str {
        match self {
            Self::Number => "number",
            Self::Bool => "boolean",
            Self::Text => "text",
        }
    }

    fn require(self, expected: Self) -> Result<(), String> {
        if self == expected {
            Ok(())
        } else {
            Err(format!(
                "expression requires {}, found {}",
                expected.name(),
                self.name()
            ))
        }
    }
}

impl Value {
    fn number(&self) -> Result<f64, EvalError> {
        match self {
            Self::Number(value) => finite(*value),
            Self::Bool(_) => Err("expression requires number, found boolean".into()),
            Self::Text(_) => Err("expression requires number, found text".into()),
        }
    }

    fn boolean(&self) -> Result<bool, String> {
        match self {
            Self::Bool(value) => Ok(*value),
            Self::Number(_) => Err("expression requires boolean, found number".into()),
            Self::Text(_) => Err("expression requires boolean, found text".into()),
        }
    }
}

fn finite(value: f64) -> Result<f64, EvalError> {
    if value.is_finite() {
        Ok(value)
    } else {
        Err(EvalError::new(
            EvalFailure::NonFinite,
            "expression produced a non-finite number",
        ))
    }
}

/// A text past its byte limit is classified (D025): at evaluation it is
/// refused as `limit/text_limit`; at load the kind is dropped with the
/// message, as for every load error.
fn check_text_size(bytes: usize) -> Result<(), EvalError> {
    if bytes > MAX_TEXT_BYTES {
        Err(EvalError::new(
            EvalFailure::TextLimit,
            format!("expression text exceeds limit {MAX_TEXT_BYTES} bytes"),
        ))
    } else {
        Ok(())
    }
}

impl Expr {
    /// Count retained AST nodes and owned string bytes after expansion. The
    /// shared source library uses this in addition to per-expression bounds.
    pub(crate) fn storage_usage(&self) -> (usize, usize) {
        // The mark on a chosen call is no node: the call inside is counted.
        if let Node::ChosenCall(_, call) = &self.node {
            return call.storage_usage();
        }
        let mut nodes = 1;
        let mut bytes = 0;
        let mut visit = |child: &Expr| {
            let (child_nodes, child_bytes) = child.storage_usage();
            nodes += child_nodes;
            bytes += child_bytes;
        };
        match &self.node {
            Node::Unary(_, child) | Node::HistoryAt(_, child) | Node::AtOccurrence(_, _, child) => {
                visit(child)
            }
            Node::Binary(_, left, right)
            | Node::Require(left, right)
            | Node::OnlyIf(left, right)
            | Node::Lowest(left, right)
            | Node::Highest(left, right) => {
                visit(left);
                visit(right);
            }
            Node::If(condition, yes, no) | Node::Choose(condition, yes, no) => {
                visit(condition);
                visit(yes);
                visit(no);
            }
            Node::Function(_, arguments) | Node::UserCall(_, arguments) => {
                for argument in arguments {
                    visit(argument);
                }
            }
            Node::ExpandedCall(arguments, body) => {
                for argument in arguments {
                    visit(argument);
                }
                visit(body);
            }
            Node::Fold(_, initial, _) => visit(initial),
            Node::ExpandedFold(_, initial, body) => {
                visit(initial);
                visit(body);
            }
            Node::Qualified(value, _, _) => visit(value),
            Node::InBasis(_, children) => {
                for child in children {
                    visit(child);
                }
            }
            _ => {}
        }
        match &self.node {
            Node::Number(number) => bytes += number.value().to_string().len(),
            Node::Threshold(name, _) => bytes += name.len(),
            Node::Text(text)
            | Node::Variable(text)
            | Node::Latest(text)
            | Node::GroundsOf(text)
            | Node::HistoryCount(text)
            | Node::UserCall(text, _)
            | Node::HistoryAt(text, _)
            | Node::ExpandedFold(text, _, _) => bytes += text.len(),
            Node::Predicate(kind, name)
            | Node::Fold(kind, _, name)
            | Node::AtOccurrence(kind, name, _) => bytes += kind.len() + name.len(),
            Node::InBasis(basis, _) => bytes += basis.series.len() + basis.name.len(),
            Node::Qualified(_, evidence, caveats) => {
                bytes += evidence.len() + caveats.iter().map(String::len).sum::<usize>();
            }
            _ => {}
        }
        (nodes, bytes)
    }

    /// Whether this expanded expression would have exceeded the
    /// `MAX_EXPANDED_NODES` (4,096) expansion limit on releases before 1.5.0
    /// (finding D034, finding D089), when each parameter reference inside a
    /// source function's body copied the expanded argument instead of reading
    /// it by position (`Node::Argument`).
    pub(crate) fn exceeds_pre_d034_expansion(&self) -> bool {
        self.pre_d034_nodes(None) > MAX_EXPANDED_NODES
    }

    /// Exact node count that `Expander::walk` built before D034, capped at
    /// `MAX_EXPANDED_NODES + 1` so exponential nesting cannot overflow.
    fn pre_d034_nodes(&self, frame: Option<&[usize]>) -> usize {
        const CAP: usize = MAX_EXPANDED_NODES + 1;
        let add = |a: usize, b: usize| a.saturating_add(b).min(CAP);
        match &self.node {
            Node::Argument(index) => frame
                .and_then(|arguments| arguments.get(*index))
                .copied()
                .unwrap_or(1)
                .min(CAP),
            Node::ExpandedCall(arguments, body) => {
                let mut arg_sizes = Vec::with_capacity(arguments.len());
                let mut total = 1usize;
                for argument in arguments {
                    let size = argument.pre_d034_nodes(frame);
                    arg_sizes.push(size);
                    total = add(total, size);
                }
                add(total, body.pre_d034_nodes(Some(&arg_sizes)))
            }
            Node::ChosenCall(_, call) => call.pre_d034_nodes(frame),
            Node::Number(_)
            | Node::Threshold(..)
            | Node::Elapsed
            | Node::Bool(_)
            | Node::Text(_)
            | Node::Variable(_)
            | Node::Predicate(..)
            | Node::Latest(_)
            | Node::GroundsOf(_)
            | Node::HistoryCount(_) => 1,
            Node::Unary(_, child)
            | Node::HistoryAt(_, child)
            | Node::AtOccurrence(_, _, child)
            | Node::Qualified(child, _, _)
            | Node::Fold(_, child, _) => add(1, child.pre_d034_nodes(frame)),
            Node::Outcome(_, index) => match index {
                Some(child) => add(1, child.pre_d034_nodes(frame)),
                None => 1,
            },
            Node::Binary(_, left, right)
            | Node::Require(left, right)
            | Node::OnlyIf(left, right)
            | Node::Lowest(left, right)
            | Node::Highest(left, right)
            | Node::ExpandedFold(_, left, right) => add(
                add(1, left.pre_d034_nodes(frame)),
                right.pre_d034_nodes(frame),
            ),
            Node::If(condition, yes, no) | Node::Choose(condition, yes, no) => add(
                add(
                    add(1, condition.pre_d034_nodes(frame)),
                    yes.pre_d034_nodes(frame),
                ),
                no.pre_d034_nodes(frame),
            ),
            Node::Function(_, arguments)
            | Node::UserCall(_, arguments)
            | Node::InBasis(_, arguments) => {
                let mut total = 1usize;
                for argument in arguments {
                    total = add(total, argument.pre_d034_nodes(frame));
                }
                total
            }
        }
    }

    /// Whether this expression, as the program loaded it, holds a form that
    /// no release before rc.12 reads (finding D083), or an expansion larger
    /// than releases before 1.5.0 allowed (finding D034, finding D089):
    /// `in_basis`, `grounds_of`, `outcome`, `resolved`, `on_hold`, `is_set`,
    /// a threshold's value, `choose`, `lowest`, `highest`, `carries_any`,
    /// `carries` asked of `latest(…)`, `occurrence(…)`, `reading(…)` or
    /// `revision(…)`, and `only_if` when `only_if` is true. Ask it only after
    /// `expand_with`, which turns a call of a function the program names like
    /// one of these into that function's body. The match is exhaustive, so a
    /// new kind of node must say whether those releases read it.
    pub(crate) fn has_form_after_rc11(&self, only_if: bool) -> bool {
        self.exceeds_pre_d034_expansion() || self.has_form_after_rc11_inner(only_if)
    }

    fn has_form_after_rc11_inner(&self, only_if: bool) -> bool {
        let any = |children: &[Self]| {
            children
                .iter()
                .any(|child| child.has_form_after_rc11_inner(only_if))
        };
        match &self.node {
            Node::Threshold(..)
            | Node::AtOccurrence(..)
            | Node::InBasis(..)
            | Node::Outcome(..)
            | Node::GroundsOf(_)
            | Node::Choose(..)
            | Node::Lowest(..)
            | Node::Highest(..) => true,
            Node::Predicate(kind, _) => {
                kind == RESOLVED
                    || kind == ON_HOLD
                    || kind == IS_SET
                    || kind == REINSTATED
                    || kind.starts_with(AT_LATEST)
                    || kind
                        .strip_prefix("carries:")
                        .is_some_and(|caveat| caveat.starts_with(ANY_CAVEAT))
            }
            Node::OnlyIf(condition, value) => {
                only_if
                    || condition.has_form_after_rc11_inner(only_if)
                    || value.has_form_after_rc11_inner(only_if)
            }
            Node::Number(_)
            | Node::Elapsed
            | Node::Bool(_)
            | Node::Text(_)
            | Node::Variable(_)
            | Node::Argument(_)
            | Node::Latest(_)
            | Node::HistoryCount(_) => false,
            Node::Unary(_, child) | Node::HistoryAt(_, child) | Node::Fold(_, child, _) => {
                child.has_form_after_rc11_inner(only_if)
            }
            Node::Qualified(value, _, _) => value.has_form_after_rc11_inner(only_if),
            Node::Binary(_, left, right) | Node::Require(left, right) => {
                left.has_form_after_rc11_inner(only_if) || right.has_form_after_rc11_inner(only_if)
            }
            Node::If(condition, yes, no) => {
                condition.has_form_after_rc11_inner(only_if)
                    || yes.has_form_after_rc11_inner(only_if)
                    || no.has_form_after_rc11_inner(only_if)
            }
            Node::Function(_, arguments) | Node::UserCall(_, arguments) => any(arguments),
            Node::ExpandedCall(arguments, body) => {
                any(arguments) || body.has_form_after_rc11_inner(only_if)
            }
            // The call every release reads, whatever its value rests on.
            Node::ChosenCall(_, call) => call.has_form_after_rc11_inner(only_if),
            Node::ExpandedFold(_, initial, body) => {
                initial.has_form_after_rc11_inner(only_if)
                    || body.has_form_after_rc11_inner(only_if)
            }
        }
    }

    /// The first release that reads every form this expression, as the
    /// program loaded it, holds (finding D088): `occurrence(…)`,
    /// `reading(…)`, `revision(…)` and `latest(…)` as targets and
    /// `in_basis` from 1.1.0, `on_hold` from 1.2.0, `resolved` and `outcome`
    /// from 1.3.0, `only_if` and `carries_any` from 1.4.0, and a threshold's
    /// value, `grounds_of` and `is_set` only after 1.4.1. Ask it only after
    /// `expand_with`, which turns a call of a function the program names like
    /// one of these into that function's body. The match is exhaustive, so a
    /// new kind of node must say which release first read it.
    pub(crate) fn first_release(&self) -> Release {
        let all = |children: &[Self]| {
            children
                .iter()
                .map(Self::first_release)
                .max()
                .unwrap_or(Release::Before1_1)
        };
        match &self.node {
            Node::Threshold(..)
            | Node::GroundsOf(_)
            | Node::Choose(..)
            | Node::Lowest(..)
            | Node::Highest(..) => Release::Later,
            Node::AtOccurrence(kind, _, index) => {
                let form = if kind == AT_REVISION_RESOLVED {
                    Release::V1_3
                } else if asks_carries_any(kind) {
                    Release::V1_4
                } else {
                    Release::V1_1
                };
                form.max(index.first_release())
            }
            Node::InBasis(_, children) => Release::V1_1.max(all(children)),
            Node::Outcome(_, index) => index.as_deref().map_or(Release::V1_3, |index| {
                Release::V1_3.max(index.first_release())
            }),
            Node::Predicate(kind, _) => {
                if kind == IS_SET || kind == REINSTATED {
                    Release::Later
                } else if asks_carries_any(kind) {
                    Release::V1_4
                } else if kind == RESOLVED {
                    Release::V1_3
                } else if kind == ON_HOLD {
                    Release::V1_2
                } else if kind.starts_with(AT_LATEST) {
                    Release::V1_1
                } else {
                    Release::Before1_1
                }
            }
            Node::OnlyIf(condition, value) => Release::V1_4
                .max(condition.first_release())
                .max(value.first_release()),
            Node::Number(_)
            | Node::Elapsed
            | Node::Bool(_)
            | Node::Text(_)
            | Node::Variable(_)
            | Node::Argument(_)
            | Node::Latest(_)
            | Node::HistoryCount(_) => Release::Before1_1,
            Node::Unary(_, child) | Node::HistoryAt(_, child) | Node::Fold(_, child, _) => {
                child.first_release()
            }
            Node::Qualified(value, _, _) => value.first_release(),
            Node::Binary(_, left, right) | Node::Require(left, right) => {
                left.first_release().max(right.first_release())
            }
            Node::If(condition, yes, no) => condition
                .first_release()
                .max(yes.first_release())
                .max(no.first_release()),
            Node::Function(_, arguments) | Node::UserCall(_, arguments) => all(arguments),
            Node::ExpandedCall(arguments, body) => all(arguments).max(body.first_release()),
            // The call every release reads, whatever its value rests on.
            Node::ChosenCall(_, call) => call.first_release(),
            Node::ExpandedFold(_, initial, body) => {
                initial.first_release().max(body.first_release())
            }
        }
    }

    /// Whether this expression holds `only_if(…)` as it was written, before
    /// any function of that name is called for it.
    fn writes_only_if(&self) -> bool {
        let any = |children: &[Self]| children.iter().any(Self::writes_only_if);
        match &self.node {
            Node::OnlyIf(..) => true,
            Node::Number(_)
            | Node::Threshold(..)
            | Node::Elapsed
            | Node::Bool(_)
            | Node::Text(_)
            | Node::Variable(_)
            | Node::Argument(_)
            | Node::Predicate(..)
            | Node::Latest(_)
            | Node::GroundsOf(_)
            | Node::HistoryCount(_) => false,
            Node::Unary(_, child)
            | Node::Qualified(child, _, _)
            | Node::HistoryAt(_, child)
            | Node::Fold(_, child, _)
            | Node::AtOccurrence(_, _, child) => child.writes_only_if(),
            Node::Outcome(_, index) => index.as_deref().is_some_and(Self::writes_only_if),
            Node::InBasis(_, children)
            | Node::Function(_, children)
            | Node::UserCall(_, children) => any(children),
            Node::Binary(_, left, right)
            | Node::Require(left, right)
            | Node::Lowest(left, right)
            | Node::Highest(left, right) => left.writes_only_if() || right.writes_only_if(),
            Node::If(condition, yes, no) | Node::Choose(condition, yes, no) => {
                condition.writes_only_if() || yes.writes_only_if() || no.writes_only_if()
            }
            Node::ExpandedCall(arguments, body) => any(arguments) || body.writes_only_if(),
            Node::ChosenCall(_, call) => call.writes_only_if(),
            Node::ExpandedFold(_, initial, body) => {
                initial.writes_only_if() || body.writes_only_if()
            }
        }
    }

    /// Everything evaluating this expression can read: the numeric names it
    /// looks up, and whether it queries the graph or a history. Every branch
    /// is included, taken or not, so this over-approximates and never misses
    /// a read. The match is exhaustive on purpose: a new kind of node must say
    /// what it reads before it compiles.
    pub fn collect_reads(&self, reads: &mut Reads) {
        match &self.node {
            Node::Outcome(name, index) => {
                reads.graph = true;
                reads.graph_names.insert(name.clone());
                if let Some(index) = index {
                    index.collect_reads(reads);
                }
            }
            Node::Number(_)
            | Node::Threshold(..)
            | Node::Bool(_)
            | Node::Text(_)
            | Node::Argument(_) => {}
            Node::Elapsed => reads.clock = true,
            Node::Variable(name) => {
                reads.names.insert(name.clone());
            }
            Node::Predicate(kind, name) => {
                if kind.starts_with("has_caveat:") || kind == IS_SET {
                    // This reads a live state's grounds, or whether it has a
                    // value. An assignment can change either without
                    // changing the graph.
                    reads.names.insert(name.clone());
                } else {
                    reads.graph = true;
                    reads.graph_names.insert(name.clone());
                }
                if kind == "observed" {
                    reads.observed.insert(name.clone());
                }
            }
            Node::Latest(name) | Node::GroundsOf(name) | Node::HistoryCount(name) => {
                reads.graph = true;
                reads.graph_names.insert(name.clone());
            }
            // Not an observation of the current occurrence, so it guards
            // nothing that names the evidence.
            Node::HistoryAt(name, index) | Node::AtOccurrence(_, name, index) => {
                reads.graph = true;
                reads.graph_names.insert(name.clone());
                index.collect_reads(reads);
            }
            Node::InBasis(basis, children) => {
                reads.graph = true;
                reads.graph_names.insert(basis.series.clone());
                reads.graph_names.insert(basis.name.clone());
                for child in children {
                    child.collect_reads(reads);
                }
            }
            Node::Fold(name, initial, _) => {
                reads.graph = true;
                reads.graph_names.insert(name.clone());
                initial.collect_reads(reads);
            }
            Node::ExpandedFold(name, initial, body) => {
                reads.graph = true;
                reads.graph_names.insert(name.clone());
                initial.collect_reads(reads);
                body.collect_reads(reads);
            }
            Node::Qualified(value, _, _) => {
                reads.graph = true;
                reads.graph_unnamed = true;
                value.collect_reads(reads);
            }
            Node::Unary(_, child) => child.collect_reads(reads),
            Node::Binary(_, left, right)
            | Node::Require(left, right)
            | Node::OnlyIf(left, right)
            | Node::Lowest(left, right)
            | Node::Highest(left, right) => {
                left.collect_reads(reads);
                right.collect_reads(reads);
            }
            Node::If(condition, yes, no) | Node::Choose(condition, yes, no) => {
                condition.collect_reads(reads);
                yes.collect_reads(reads);
                no.collect_reads(reads);
            }
            Node::Function(_, arguments) => {
                for argument in arguments {
                    argument.collect_reads(reads);
                }
            }
            // An unexpanded call's body is unknown here, so it could read
            // anything. Sessions expand every call before evaluating.
            Node::UserCall(_, arguments) => {
                reads.anything = true;
                for argument in arguments {
                    argument.collect_reads(reads);
                }
            }
            // The body has the arguments inlined, so its reads are the call's.
            Node::ExpandedCall(arguments, body) => {
                for argument in arguments {
                    argument.collect_reads(reads);
                }
                body.collect_reads(reads);
            }
            Node::ChosenCall(_, call) => call.collect_reads(reads),
        }
    }

    /// Every source this expression names, taken or not: states and
    /// constants by name, the evidence, caveat, commitment or history a
    /// predicate, history read or `qualified` names, and `elapsed()`. Used by
    /// `caveat check`'s C006 to compare a citation with what its binding reads
    /// (spec/caveat-check-0.1.md).
    pub fn collect_sources(&self, sources: &mut BTreeSet<String>) {
        match &self.node {
            Node::Outcome(name, index) => {
                sources.insert(name.clone());
                if let Some(index) = index {
                    index.collect_sources(sources);
                }
            }
            Node::Number(_)
            | Node::Threshold(..)
            | Node::Bool(_)
            | Node::Text(_)
            | Node::Argument(_) => {}
            Node::Elapsed => {
                sources.insert("elapsed()".into());
            }
            Node::Variable(name)
            | Node::Predicate(_, name)
            | Node::Latest(name)
            | Node::GroundsOf(name)
            | Node::HistoryCount(name) => {
                sources.insert(name.clone());
            }
            Node::HistoryAt(name, index) | Node::AtOccurrence(_, name, index) => {
                sources.insert(name.clone());
                index.collect_sources(sources);
            }
            Node::InBasis(basis, children) => {
                sources.insert(basis.series.clone());
                sources.insert(basis.name.clone());
                for child in children {
                    child.collect_sources(sources);
                }
            }
            Node::Fold(history, initial, _) => {
                sources.insert(history.clone());
                initial.collect_sources(sources);
            }
            Node::ExpandedFold(name, initial, body) => {
                sources.insert(name.clone());
                initial.collect_sources(sources);
                body.collect_sources(sources);
            }
            Node::Qualified(value, evidence, caveats) => {
                sources.insert(evidence.clone());
                sources.extend(caveats.iter().cloned());
                value.collect_sources(sources);
            }
            Node::Unary(_, value) => value.collect_sources(sources),
            Node::Binary(_, left, right)
            | Node::Require(left, right)
            | Node::OnlyIf(left, right)
            | Node::Lowest(left, right)
            | Node::Highest(left, right) => {
                left.collect_sources(sources);
                right.collect_sources(sources);
            }
            Node::If(condition, yes, no) | Node::Choose(condition, yes, no) => {
                condition.collect_sources(sources);
                yes.collect_sources(sources);
                no.collect_sources(sources);
            }
            Node::Function(_, arguments) | Node::UserCall(_, arguments) => {
                for argument in arguments {
                    argument.collect_sources(sources);
                }
            }
            Node::ExpandedCall(arguments, body) => {
                for argument in arguments {
                    argument.collect_sources(sources);
                }
                body.collect_sources(sources);
            }
            Node::ChosenCall(_, call) => call.collect_sources(sources),
        }
    }

    /// Everything this expression's lineage can carry from, taken or not:
    /// what restore bounds a saved provenance by (finding D054). Each read
    /// is kept with what it takes of the thing it names, as `evaluate` reads
    /// it: `in_basis` takes the revision's records and nothing of the
    /// evidence it looks for, and `qualified` the evidence's records and
    /// nothing of the caveats it attaches by name. Every branch is included,
    /// so this over-approximates. Exhaustive for the same reason as
    /// `collect_reads`.
    pub fn collect_carried(&self, carried: &mut Carried) {
        match &self.node {
            Node::Number(_)
            | Node::Threshold(..)
            | Node::Bool(_)
            | Node::Text(_)
            | Node::Argument(_)
            | Node::Elapsed => {}
            Node::Variable(name) => {
                carried.states.insert(name.clone());
            }
            Node::Predicate(kind, name) => {
                let kind = kind.strip_prefix(AT_LATEST).unwrap_or(kind);
                carried.predicate(kind, name);
            }
            Node::AtOccurrence(kind, name, index) => {
                carried.predicate(kind, name);
                index.collect_carried(carried);
            }
            // The revision's records, as `committed` asked of it reads them.
            // The evidence is only looked for in its grounds.
            Node::InBasis(basis, children) => {
                carried
                    .graph
                    .insert((Read::Committed, basis.series.clone()));
                for child in children {
                    child.collect_carried(carried);
                }
            }
            Node::Outcome(name, index) => {
                carried.graph.insert((Read::Outcome, name.clone()));
                if let Some(index) = index {
                    index.collect_carried(carried);
                }
            }
            Node::Latest(name) | Node::HistoryCount(name) => {
                carried.graph.insert((Read::Value, name.clone()));
            }
            Node::GroundsOf(name) => {
                carried.graph.insert((Read::Grounds, name.clone()));
            }
            Node::HistoryAt(name, index) => {
                carried.graph.insert((Read::Value, name.clone()));
                index.collect_carried(carried);
            }
            Node::Fold(name, initial, _) => {
                carried.graph.insert((Read::Value, name.clone()));
                initial.collect_carried(carried);
            }
            Node::ExpandedFold(name, initial, body) => {
                carried.graph.insert((Read::Value, name.clone()));
                initial.collect_carried(carried);
                body.collect_carried(carried);
            }
            // The evidence through its records. The caveats are attached by
            // name: nothing reads their examination records.
            Node::Qualified(value, evidence, _) => {
                carried.graph.insert((Read::Records, evidence.clone()));
                value.collect_carried(carried);
            }
            Node::Unary(_, value) => value.collect_carried(carried),
            Node::Binary(_, left, right)
            | Node::Require(left, right)
            | Node::OnlyIf(left, right)
            | Node::Lowest(left, right)
            | Node::Highest(left, right) => {
                left.collect_carried(carried);
                right.collect_carried(carried);
            }
            Node::If(condition, yes, no) | Node::Choose(condition, yes, no) => {
                condition.collect_carried(carried);
                yes.collect_carried(carried);
                no.collect_carried(carried);
            }
            Node::Function(_, arguments) => {
                for argument in arguments {
                    argument.collect_carried(carried);
                }
            }
            // An unexpanded call's body is unknown here. Sessions expand
            // every call before evaluating.
            Node::UserCall(_, arguments) => {
                carried.anything = true;
                for argument in arguments {
                    argument.collect_carried(carried);
                }
            }
            Node::ExpandedCall(arguments, body) => {
                for argument in arguments {
                    argument.collect_carried(carried);
                }
                body.collect_carried(carried);
            }
            Node::ChosenCall(_, call) => call.collect_carried(carried),
        }
    }

    /// Everything this expression's grounds can carry from, taken or not, as
    /// `evaluate_grounds` reads each node (finding D054): a state gives its
    /// grounds, `committed` and `in_basis` the commitment's grounds,
    /// `reopened` those and the names of what reopened it, `on_hold` the
    /// names of the reasons it is held for, a withdrawal predicate the names
    /// of its reasons, `qualified`, `observed` and `carries` the name of the
    /// evidence alone, and an `only_if` condition nothing. A read through a
    /// history or an outcome gives what the lineage would. Every branch is
    /// included, so this over-approximates. Exhaustive for the same reason
    /// as `collect_reads`.
    pub fn collect_grounded(&self, grounded: &mut Grounded) {
        match &self.node {
            Node::Number(_)
            | Node::Threshold(..)
            | Node::Bool(_)
            | Node::Text(_)
            | Node::Argument(_)
            | Node::Elapsed => {}
            Node::Variable(name) => {
                grounded.states.insert(name.clone());
            }
            Node::Predicate(kind, name) => {
                let kind = kind.strip_prefix(AT_LATEST).unwrap_or(kind);
                grounded.predicate(kind, name);
            }
            Node::AtOccurrence(kind, name, index) => {
                grounded.predicate(kind, name);
                index.collect_grounded(grounded);
            }
            // The revision's grounds; the evidence is only looked for there.
            Node::InBasis(basis, children) => {
                grounded.decisions.insert(basis.series.clone());
                for child in children {
                    child.collect_grounded(grounded);
                }
            }
            Node::Outcome(name, index) => {
                grounded.graph.insert((Read::Outcome, name.clone()));
                if let Some(index) = index {
                    index.collect_grounded(grounded);
                }
            }
            Node::Latest(name) | Node::HistoryCount(name) => {
                grounded.graph.insert((Read::Value, name.clone()));
            }
            Node::GroundsOf(name) => {
                grounded.graph.insert((Read::Grounds, name.clone()));
            }
            Node::HistoryAt(name, index) => {
                grounded.graph.insert((Read::Value, name.clone()));
                index.collect_grounded(grounded);
            }
            Node::Fold(name, initial, _) => {
                grounded.graph.insert((Read::Value, name.clone()));
                initial.collect_grounded(grounded);
            }
            Node::ExpandedFold(name, initial, body) => {
                grounded.graph.insert((Read::Value, name.clone()));
                initial.collect_grounded(grounded);
                body.collect_grounded(grounded);
            }
            // The evidence and the caveats that qualify it, not its records.
            Node::Qualified(value, evidence, _) => {
                grounded.named.insert(evidence.clone());
                value.collect_grounded(grounded);
            }
            Node::Unary(_, value) => value.collect_grounded(grounded),
            Node::Binary(_, left, right)
            | Node::Require(left, right)
            | Node::Lowest(left, right)
            | Node::Highest(left, right) => {
                left.collect_grounded(grounded);
                right.collect_grounded(grounded);
            }
            // The condition's reads are left out of grounds.
            Node::OnlyIf(_, value) => value.collect_grounded(grounded),
            Node::Choose(_, yes, no) => {
                yes.collect_grounded(grounded);
                no.collect_grounded(grounded);
            }
            Node::If(condition, yes, no) => {
                condition.collect_grounded(grounded);
                yes.collect_grounded(grounded);
                no.collect_grounded(grounded);
            }
            Node::Function(_, arguments) => {
                for argument in arguments {
                    argument.collect_grounded(grounded);
                }
            }
            Node::UserCall(_, arguments) => {
                grounded.anything = true;
                for argument in arguments {
                    argument.collect_grounded(grounded);
                }
            }
            Node::ExpandedCall(arguments, body) => {
                for argument in arguments {
                    argument.collect_grounded(grounded);
                }
                body.collect_grounded(grounded);
            }
            Node::ChosenCall(_, call) => call.collect_grounded(grounded),
        }
    }

    /// Every record this expression reads, as (form, name), taken or not:
    /// `committed(D)` and `reopened(D)`, and `latest`, `history_count`,
    /// `history_at` and a fold of a history. Whether the name is a decision
    /// is for the caller. Used by `caveat check`'s C008
    /// (spec/caveat-check-0.1.md). Exhaustive for the same reason as
    /// `collect_reads`.
    pub fn collect_record_reads(&self, records: &mut BTreeSet<(&'static str, String)>) {
        match &self.node {
            // New in 1.3, so no 1.0.x runtime read a record through it.
            Node::Outcome(_, index) => {
                if let Some(index) = index {
                    index.collect_record_reads(records);
                }
            }
            Node::Number(_)
            | Node::Threshold(..)
            | Node::Bool(_)
            | Node::Text(_)
            | Node::Elapsed
            | Node::Variable(_)
            | Node::Argument(_) => {}
            Node::Predicate(kind, name) => match kind.as_str() {
                "committed" => {
                    records.insert(("committed", name.clone()));
                }
                "reopened" => {
                    records.insert(("reopened", name.clone()));
                }
                _ => {}
            },
            Node::Latest(name) => {
                records.insert(("latest", name.clone()));
            }
            // New in 1.5, so no 1.0.x runtime read a record through it.
            Node::GroundsOf(name) => {
                records.insert(("grounds_of", name.clone()));
            }
            Node::HistoryCount(name) => {
                records.insert(("history_count", name.clone()));
            }
            Node::HistoryAt(name, index) => {
                records.insert(("history_at", name.clone()));
                index.collect_record_reads(records);
            }
            Node::AtOccurrence(_, _, index) => index.collect_record_reads(records),
            // New in 1.1, so no 1.0.x runtime read a record through it.
            Node::InBasis(_, children) => {
                for child in children {
                    child.collect_record_reads(records);
                }
            }
            Node::Fold(history, initial, _) => {
                records.insert(("fold", history.clone()));
                initial.collect_record_reads(records);
            }
            Node::ExpandedFold(history, initial, body) => {
                records.insert(("fold", history.clone()));
                initial.collect_record_reads(records);
                body.collect_record_reads(records);
            }
            Node::Qualified(value, _, _) | Node::Unary(_, value) => {
                value.collect_record_reads(records)
            }
            Node::Binary(_, left, right)
            | Node::Require(left, right)
            | Node::OnlyIf(left, right)
            | Node::Lowest(left, right)
            | Node::Highest(left, right) => {
                left.collect_record_reads(records);
                right.collect_record_reads(records);
            }
            Node::If(condition, yes, no) | Node::Choose(condition, yes, no) => {
                condition.collect_record_reads(records);
                yes.collect_record_reads(records);
                no.collect_record_reads(records);
            }
            Node::Function(_, arguments) | Node::UserCall(_, arguments) => {
                for argument in arguments {
                    argument.collect_record_reads(records);
                }
            }
            Node::ExpandedCall(arguments, body) => {
                for argument in arguments {
                    argument.collect_record_reads(records);
                }
                body.collect_record_reads(records);
            }
            Node::ChosenCall(_, call) => call.collect_record_reads(records),
        }
    }

    /// Every history this expression names: reading streams and decision
    /// series read by `latest`, `history_count`, `history_at`, a fold,
    /// `has_sample` or `withdrawn(latest(...))`, taken or not. Used by
    /// `caveat check` (spec/caveat-check-0.1.md). Exhaustive for the same
    /// reason as `collect_reads`.
    pub fn collect_histories(&self, histories: &mut BTreeSet<String>) {
        match &self.node {
            Node::Outcome(name, index) => {
                histories.insert(name.clone());
                if let Some(index) = index {
                    index.collect_histories(histories);
                }
            }
            Node::Number(_)
            | Node::Threshold(..)
            | Node::Bool(_)
            | Node::Text(_)
            | Node::Elapsed
            | Node::Variable(_)
            | Node::Argument(_) => {}
            Node::Predicate(kind, name) => {
                if kind == "has_sample" || kind == "withdrawn_latest" {
                    histories.insert(name.clone());
                }
            }
            Node::Latest(name) | Node::GroundsOf(name) | Node::HistoryCount(name) => {
                histories.insert(name.clone());
            }
            Node::HistoryAt(name, index) => {
                histories.insert(name.clone());
                index.collect_histories(histories);
            }
            Node::AtOccurrence(_, _, index) => index.collect_histories(histories),
            Node::InBasis(basis, children) => {
                histories.insert(basis.series.clone());
                for child in children {
                    child.collect_histories(histories);
                }
            }
            Node::Fold(_, initial, name) => {
                histories.insert(name.clone());
                initial.collect_histories(histories);
            }
            Node::ExpandedFold(name, initial, body) => {
                histories.insert(name.clone());
                initial.collect_histories(histories);
                body.collect_histories(histories);
            }
            Node::Qualified(value, _, _) | Node::Unary(_, value) => {
                value.collect_histories(histories)
            }
            Node::Binary(_, left, right)
            | Node::Require(left, right)
            | Node::OnlyIf(left, right)
            | Node::Lowest(left, right)
            | Node::Highest(left, right) => {
                left.collect_histories(histories);
                right.collect_histories(histories);
            }
            Node::If(condition, yes, no) | Node::Choose(condition, yes, no) => {
                condition.collect_histories(histories);
                yes.collect_histories(histories);
                no.collect_histories(histories);
            }
            Node::Function(_, arguments) | Node::UserCall(_, arguments) => {
                for argument in arguments {
                    argument.collect_histories(histories);
                }
            }
            Node::ExpandedCall(arguments, body) => {
                for argument in arguments {
                    argument.collect_histories(histories);
                }
                body.collect_histories(histories);
            }
            Node::ChosenCall(_, call) => call.collect_histories(histories),
        }
    }

    /// What this expression asks about withdrawal, taken or not. `tested`
    /// gets each name it asks is withdrawn: `withdrawn(E)`,
    /// `withdrawn(latest(S))`, `withdrawn(occurrence(E, N))` or
    /// `withdrawn(reading(S, N))`, `carries(…, withdrawn)` and
    /// `has_caveat(STATE, withdrawn)`. `bases` gets each decision series whose
    /// basis it asks about: `rests_on_withdrawn(D)`, of a revision of D, and
    /// `in_basis(D, …)`. Used by `caveat check`'s C010 and C011
    /// (spec/caveat-check-0.1.md). Exhaustive for the same reason as
    /// `collect_reads`.
    pub fn collect_withdrawal_reads(
        &self,
        tested: &mut BTreeSet<String>,
        bases: &mut BTreeSet<String>,
    ) {
        match &self.node {
            Node::Outcome(_, index) => {
                if let Some(index) = index {
                    index.collect_withdrawal_reads(tested, bases);
                }
            }
            Node::Number(_)
            | Node::Threshold(..)
            | Node::Bool(_)
            | Node::Text(_)
            | Node::Elapsed
            | Node::Variable(_)
            | Node::Argument(_) => {}
            Node::Predicate(kind, name) => match kind.as_str() {
                "withdrawn" | "withdrawn_latest" => {
                    tested.insert(name.clone());
                }
                "rests_on_withdrawn" => {
                    bases.insert(name.clone());
                }
                kind if kind.ends_with("carries:withdrawn") || kind == "has_caveat:withdrawn" => {
                    tested.insert(name.clone());
                }
                _ => {}
            },
            Node::AtOccurrence(kind, name, index) => {
                if kind == "withdrawn" || kind == "carries:withdrawn" {
                    tested.insert(name.clone());
                } else if kind == AT_REVISION {
                    bases.insert(name.clone());
                }
                index.collect_withdrawal_reads(tested, bases);
            }
            Node::InBasis(basis, children) => {
                bases.insert(basis.series.clone());
                for child in children {
                    child.collect_withdrawal_reads(tested, bases);
                }
            }
            Node::Latest(_) | Node::GroundsOf(_) | Node::HistoryCount(_) => {}
            Node::HistoryAt(_, index) | Node::Fold(_, index, _) => {
                index.collect_withdrawal_reads(tested, bases)
            }
            Node::ExpandedFold(_, initial, body) => {
                initial.collect_withdrawal_reads(tested, bases);
                body.collect_withdrawal_reads(tested, bases);
            }
            Node::Qualified(value, _, _) | Node::Unary(_, value) => {
                value.collect_withdrawal_reads(tested, bases)
            }
            Node::Binary(_, left, right)
            | Node::Require(left, right)
            | Node::OnlyIf(left, right)
            | Node::Lowest(left, right)
            | Node::Highest(left, right) => {
                left.collect_withdrawal_reads(tested, bases);
                right.collect_withdrawal_reads(tested, bases);
            }
            Node::If(condition, yes, no) | Node::Choose(condition, yes, no) => {
                condition.collect_withdrawal_reads(tested, bases);
                yes.collect_withdrawal_reads(tested, bases);
                no.collect_withdrawal_reads(tested, bases);
            }
            Node::Function(_, arguments) | Node::UserCall(_, arguments) => {
                for argument in arguments {
                    argument.collect_withdrawal_reads(tested, bases);
                }
            }
            Node::ExpandedCall(arguments, body) => {
                for argument in arguments {
                    argument.collect_withdrawal_reads(tested, bases);
                }
                body.collect_withdrawal_reads(tested, bases);
            }
            Node::ChosenCall(_, call) => call.collect_withdrawal_reads(tested, bases),
        }
    }

    /// A `threshold NAME = NUMBER;` read, as a define expands it. See
    /// spec/caveat-thresholds-0.1.md.
    pub fn threshold(name: &str, value: Number) -> Result<Self, String> {
        Self::new(Node::Threshold(name.into(), value))
    }

    /// The threshold this expression is, if it is one.
    pub fn as_threshold(&self) -> Option<(&str, f64)> {
        match &self.node {
            Node::Threshold(name, number) => Some((name, number.value())),
            _ => None,
        }
    }

    /// The route of a guard: the `NAME == VALUE` terms its `and` chain
    /// evaluates first, in evaluation order, up to the first term of any
    /// other shape, where VALUE is a number literal, signed or not, a
    /// threshold, or a name. A routed copy's guard starts with them
    /// (spec/caveat-routed-repetition-0.1.md). The host decides which names
    /// it can read at load; a term whose name reads a plain number unequal to
    /// its value makes the guard false with no dependency, exactly as
    /// evaluating it would find (spec/caveat-routed-work-0.1.md).
    /// Leading `PARAM == CONST` conjunctions accepted by `accept`, together
    /// with the remaining condition (`None` when the entire expression was
    /// consumed by the route or is trivially `true`) and the exact number of
    /// AST nodes stripped from the front.
    ///
    /// With [`TrueInRoute::Ends`] a `true` in the chain is a term of another
    /// shape, so the terms are those of `route_terms()` (including thresholds
    /// and signed literals for `spec/caveat-routed-work-0.1.md`) up to the
    /// first that `accept` refuses. With
    /// [`TrueInRoute::ReadPast`], 1.5.0's reading, a `true` is stripped and
    /// the run goes on (finding D116). The two readings find the same terms
    /// up to the first `true`, so the terms of the first are a prefix of the
    /// second's. A guard that is only `true` has no terms and nothing left to
    /// evaluate under either. If any matched term contains a
    /// `Node::Threshold`, or if stripping would exceed `MAX_EVALUATED_NODES`,
    /// the compiled `terms` are still returned for routed-elsewhere skipping
    /// while the full expression is kept for matching-route evaluation so
    /// threshold collection and node budgets stay exact.
    pub fn compile_route_expr(
        &self,
        accept: &impl Fn(&str, &RouteValue) -> Option<(usize, f64)>,
        true_in_route: TrueInRoute,
    ) -> (Vec<(usize, f64)>, Option<Expr>, usize) {
        fn route_literal(expr: &Expr) -> Option<(f64, usize, bool)> {
            match &expr.node {
                Node::Number(number) => Some((number.value(), 1, false)),
                Node::Threshold(_, number) => Some((number.value(), 1, true)),
                Node::Unary(Unary::Positive, inner) => {
                    let (v, n, thr) = route_literal(inner)?;
                    Some((v, n + 1, thr))
                }
                Node::Unary(Unary::Negative, inner) => {
                    let (v, n, thr) = route_literal(inner)?;
                    Some((-v, n + 1, thr))
                }
                _ => None,
            }
        }
        fn walk(
            expr: &Expr,
            accept: &impl Fn(&str, &RouteValue) -> Option<(usize, f64)>,
            read_past_true: bool,
        ) -> (Vec<(usize, f64)>, Option<Expr>, usize, bool) {
            match &expr.node {
                Node::Bool(true) if read_past_true => (Vec::new(), None, 1, false),
                Node::Binary(Binary::Equal, left, right) => {
                    let Node::Variable(name) = &left.node else {
                        return (Vec::new(), Some(expr.clone()), 0, false);
                    };
                    let (value, right_nodes, saw_threshold) =
                        match (route_literal(right), &right.node) {
                            (Some((number, n, thr)), _) => (RouteValue::Number(number), n, thr),
                            (None, Node::Variable(value)) => {
                                (RouteValue::Name(value.clone()), 1, false)
                            }
                            _ => return (Vec::new(), Some(expr.clone()), 0, false),
                        };
                    match accept(name, &value) {
                        Some(term) => (vec![term], None, 2 + right_nodes, saw_threshold),
                        None => (Vec::new(), Some(expr.clone()), 0, false),
                    }
                }
                Node::Binary(Binary::And, left, right) => {
                    let (mut terms, left_rem, left_nodes, left_thr) =
                        walk(left, accept, read_past_true);
                    if let Some(left_rem) = left_rem {
                        if terms.is_empty() && left_nodes == 0 {
                            return (Vec::new(), Some(expr.clone()), 0, false);
                        }
                        let depth = 1 + left_rem.depth.max(right.depth);
                        return (
                            terms,
                            Some(Expr {
                                node: Node::Binary(Binary::And, Box::new(left_rem), right.clone()),
                                depth,
                            }),
                            left_nodes,
                            left_thr,
                        );
                    }
                    let (right_terms, right_rem, right_nodes, right_thr) =
                        walk(right, accept, read_past_true);
                    terms.extend(right_terms);
                    (
                        terms,
                        right_rem,
                        left_nodes + 1 + right_nodes,
                        left_thr || right_thr,
                    )
                }
                _ => (Vec::new(), Some(expr.clone()), 0, false),
            }
        }
        if matches!(self.node, Node::Bool(true)) {
            // Every rule without `when` has this guard: it always holds.
            return (Vec::new(), None, 1);
        }
        let read_past_true = true_in_route == TrueInRoute::ReadPast;
        let (terms, remainder, stripped_nodes, saw_threshold) = walk(self, accept, read_past_true);
        if saw_threshold || stripped_nodes > MAX_EVALUATED_NODES {
            (terms, Some(self.clone()), 0)
        } else {
            (terms, remainder, stripped_nodes)
        }
    }

    pub fn route_terms(&self) -> Vec<(String, RouteValue)> {
        fn walk(expr: &Expr, out: &mut Vec<(String, RouteValue)>) -> bool {
            match &expr.node {
                Node::Binary(Binary::And, left, right) => walk(left, out) && walk(right, out),
                Node::Binary(Binary::Equal, left, right) => {
                    let Node::Variable(name) = &left.node else {
                        return false;
                    };
                    let value = match (right.literal_number(), &right.node) {
                        (Some(number), _) => RouteValue::Number(number),
                        (None, Node::Variable(value)) => RouteValue::Name(value.clone()),
                        _ => return false,
                    };
                    out.push((name.clone(), value));
                    true
                }
                _ => false,
            }
        }
        let mut out = Vec::new();
        walk(self, &mut out);
        out
    }

    /// Every threshold the expression names, with its value, whichever
    /// branch an evaluation takes.
    pub fn collect_thresholds(&self, thresholds: &mut BTreeMap<String, f64>) {
        if let Node::Threshold(name, number) = &self.node {
            thresholds.insert(name.clone(), number.value());
        }
        let mut visit = |child: &Expr| child.collect_thresholds(thresholds);
        match &self.node {
            Node::Unary(_, child) | Node::HistoryAt(_, child) | Node::AtOccurrence(_, _, child) => {
                visit(child)
            }
            Node::Binary(_, left, right)
            | Node::Require(left, right)
            | Node::OnlyIf(left, right)
            | Node::Lowest(left, right)
            | Node::Highest(left, right) => {
                visit(left);
                visit(right);
            }
            Node::If(condition, yes, no) | Node::Choose(condition, yes, no) => {
                visit(condition);
                visit(yes);
                visit(no);
            }
            Node::Function(_, arguments) | Node::UserCall(_, arguments) => {
                arguments.iter().for_each(visit);
            }
            Node::ExpandedCall(arguments, body) => {
                arguments.iter().for_each(&mut visit);
                visit(body);
            }
            Node::ChosenCall(_, call) => visit(call),
            Node::Fold(_, initial, _) => visit(initial),
            Node::ExpandedFold(_, initial, body) => {
                visit(initial);
                visit(body);
            }
            Node::Qualified(value, _, _) => visit(value),
            Node::InBasis(_, children) => children.iter().for_each(visit),
            Node::Outcome(_, Some(index)) => visit(index),
            Node::Number(_)
            | Node::Threshold(..)
            | Node::Elapsed
            | Node::Bool(_)
            | Node::Text(_)
            | Node::Variable(_)
            | Node::Argument(_)
            | Node::Predicate(..)
            | Node::Latest(_)
            | Node::HistoryCount(_)
            | Node::GroundsOf(_)
            | Node::Outcome(_, None) => {}
        }
    }

    /// The number, if this expression is a number literal, signed or not.
    pub fn literal_number(&self) -> Option<f64> {
        match &self.node {
            Node::Number(number) | Node::Threshold(_, number) => Some(number.value()),
            Node::Unary(Unary::Positive, inner) => inner.literal_number(),
            Node::Unary(Unary::Negative, inner) => inner.literal_number().map(|value| -value),
            _ => None,
        }
    }

    /// The name, if this expression is a bare name.
    pub fn as_name(&self) -> Option<&str> {
        match &self.node {
            Node::Variable(name) => Some(name),
            _ => None,
        }
    }

    /// The same expression with names replaced: graph symbols wherever a
    /// predicate or `qualified` names one, histories wherever a history read
    /// names one, and bare names, so that an argument can pass a name on.
    /// Used to specialize a procedure for the names it is called with.
    pub fn rename_symbols(&self, names: &HashMap<String, String>) -> Expr {
        let rename = |name: &String| names.get(name).cloned().unwrap_or_else(|| name.clone());
        let child = |expression: &Expr| Box::new(expression.rename_symbols(names));
        let node = match &self.node {
            Node::Outcome(series, index) => {
                Node::Outcome(rename(series), index.as_ref().map(|index| child(index)))
            }
            Node::Number(_)
            | Node::Threshold(..)
            | Node::Elapsed
            | Node::Bool(_)
            | Node::Text(_)
            | Node::Argument(_) => self.node.clone(),
            Node::Latest(history) => Node::Latest(rename(history)),
            Node::GroundsOf(series) => Node::GroundsOf(rename(series)),
            Node::HistoryCount(history) => Node::HistoryCount(rename(history)),
            Node::Variable(name) => Node::Variable(rename(name)),
            Node::Predicate(kind, target) => {
                let qualified = ["latest:carries:", "carries:", "has_caveat:"]
                    .into_iter()
                    .find_map(|prefix| kind.strip_prefix(prefix).map(|caveat| (prefix, caveat)));
                match qualified {
                    Some((prefix, caveat)) => Node::Predicate(
                        format!("{prefix}{}", rename(&caveat.to_string())),
                        rename(target),
                    ),
                    None => Node::Predicate(kind.clone(), rename(target)),
                }
            }
            Node::AtOccurrence(kind, evidence, index) => Node::AtOccurrence(
                match kind.strip_prefix("carries:") {
                    Some(caveat) => format!("carries:{}", rename(&caveat.to_string())),
                    None => kind.clone(),
                },
                rename(evidence),
                child(index),
            ),
            Node::InBasis(basis, children) => Node::InBasis(
                Box::new(InBasis {
                    series: rename(&basis.series),
                    name: rename(&basis.name),
                    ..(**basis).clone()
                }),
                children
                    .iter()
                    .map(|expression| expression.rename_symbols(names))
                    .collect(),
            ),
            Node::Qualified(value, evidence, caveats) => Node::Qualified(
                child(value),
                rename(evidence),
                caveats.iter().map(rename).collect(),
            ),
            Node::Unary(operator, operand) => Node::Unary(*operator, child(operand)),
            Node::Binary(operator, left, right) => {
                Node::Binary(*operator, child(left), child(right))
            }
            Node::Require(condition, value) => Node::Require(child(condition), child(value)),
            Node::OnlyIf(condition, value) => Node::OnlyIf(child(condition), child(value)),
            Node::Choose(condition, yes, no) => {
                Node::Choose(child(condition), child(yes), child(no))
            }
            Node::Lowest(left, right) => Node::Lowest(child(left), child(right)),
            Node::Highest(left, right) => Node::Highest(child(left), child(right)),
            Node::If(condition, yes, no) => Node::If(child(condition), child(yes), child(no)),
            Node::HistoryAt(history, index) => Node::HistoryAt(rename(history), child(index)),
            Node::Fold(history, initial, reducer) => {
                Node::Fold(rename(history), child(initial), reducer.clone())
            }
            Node::ExpandedFold(history, initial, body) => {
                Node::ExpandedFold(rename(history), child(initial), child(body))
            }
            Node::Function(function, arguments) => Node::Function(
                *function,
                arguments
                    .iter()
                    .map(|argument| argument.rename_symbols(names))
                    .collect(),
            ),
            Node::UserCall(name, arguments) => Node::UserCall(
                name.clone(),
                arguments
                    .iter()
                    .map(|argument| argument.rename_symbols(names))
                    .collect(),
            ),
            Node::ExpandedCall(arguments, body) => Node::ExpandedCall(
                arguments
                    .iter()
                    .map(|argument| argument.rename_symbols(names))
                    .collect(),
                child(body),
            ),
            Node::ChosenCall(choice, call) => Node::ChosenCall(*choice, child(call)),
        };
        Expr {
            node,
            depth: self.depth,
        }
    }

    /// The states `is_set(STATE)` asserts when this condition holds: each
    /// `is_set` among its `and` operands. With `negated`, each
    /// `not is_set(STATE)` instead, which holds when STATE is set and this
    /// condition fails. See spec/caveat-unset-states-0.1.md.
    pub fn is_set_guards(&self, negated: bool) -> BTreeSet<String> {
        let operands = if negated {
            self.disjuncts()
        } else {
            self.conjuncts()
        };
        operands
            .into_iter()
            .filter_map(|operand| match (&operand.node, negated) {
                (Node::Predicate(kind, name), false) if kind == IS_SET => Some(name.clone()),
                (Node::Unary(Unary::Not, inner), true) => match &inner.node {
                    Node::Predicate(kind, name) if kind == IS_SET => Some(name.clone()),
                    _ => None,
                },
                _ => None,
            })
            .collect()
    }

    /// The names this expression reads as values outside a guard: every
    /// variable not in `guarded`, where `is_set(S) and …`, `not is_set(S) or
    /// …` and `if(is_set(S), …, …)` guard S in what they evaluate only when S
    /// is set. `is_set` itself reads no value. Used by `caveat check`'s C013
    /// (spec/caveat-unset-states-0.1.md).
    pub fn collect_unguarded_reads(
        &self,
        guarded: &BTreeSet<String>,
        reads: &mut BTreeSet<String>,
    ) {
        let with = |extra: BTreeSet<String>| -> BTreeSet<String> {
            guarded.iter().cloned().chain(extra).collect()
        };
        match &self.node {
            Node::Variable(name) => {
                if !guarded.contains(name) {
                    reads.insert(name.clone());
                }
            }
            Node::Binary(Binary::And, left, right) => {
                left.collect_unguarded_reads(guarded, reads);
                right.collect_unguarded_reads(&with(left.is_set_guards(false)), reads);
            }
            Node::Binary(Binary::Or, left, right) => {
                left.collect_unguarded_reads(guarded, reads);
                right.collect_unguarded_reads(&with(left.is_set_guards(true)), reads);
            }
            Node::If(condition, yes, no) | Node::Choose(condition, yes, no) => {
                condition.collect_unguarded_reads(guarded, reads);
                yes.collect_unguarded_reads(&with(condition.is_set_guards(false)), reads);
                no.collect_unguarded_reads(&with(condition.is_set_guards(true)), reads);
            }
            _ => {
                for child in self.children() {
                    child.collect_unguarded_reads(guarded, reads);
                }
            }
        }
    }

    /// The expressions directly under this one. Exhaustive, so a new kind of
    /// node says what it holds before it compiles.
    fn children(&self) -> Vec<&Expr> {
        match &self.node {
            Node::Number(_)
            | Node::Threshold(..)
            | Node::Bool(_)
            | Node::Text(_)
            | Node::Argument(_)
            | Node::Elapsed
            | Node::Variable(_)
            | Node::Predicate(..)
            | Node::Latest(_)
            | Node::GroundsOf(_)
            | Node::HistoryCount(_) => Vec::new(),
            Node::Outcome(_, index) => index.iter().map(|index| index.as_ref()).collect(),
            Node::HistoryAt(_, index) | Node::AtOccurrence(_, _, index) => vec![index],
            Node::InBasis(_, children) => children.iter().collect(),
            Node::Fold(_, initial, _) => vec![initial],
            Node::ExpandedFold(_, initial, body) => vec![initial, body],
            Node::Qualified(value, _, _) | Node::Unary(_, value) => vec![value],
            Node::Binary(_, left, right)
            | Node::Require(left, right)
            | Node::OnlyIf(left, right)
            | Node::Lowest(left, right)
            | Node::Highest(left, right) => vec![left, right],
            Node::If(condition, yes, no) | Node::Choose(condition, yes, no) => {
                vec![condition, yes, no]
            }
            Node::Function(_, arguments) | Node::UserCall(_, arguments) => {
                arguments.iter().collect()
            }
            Node::ExpandedCall(arguments, body) => arguments
                .iter()
                .chain(std::iter::once(body.as_ref()))
                .collect(),
            Node::ChosenCall(_, call) => vec![call.as_ref()],
        }
    }

    /// The operands of a chain of `and`, left to right; the expression itself
    /// if it is not one.
    pub fn conjuncts(&self) -> Vec<&Expr> {
        match &self.node {
            Node::Binary(Binary::And, left, right) => {
                let mut all = left.conjuncts();
                all.extend(right.conjuncts());
                all
            }
            _ => vec![self],
        }
    }

    /// The operands of a chain of `or`, left to right; the expression itself
    /// if it is not one.
    pub fn disjuncts(&self) -> Vec<&Expr> {
        match &self.node {
            Node::Binary(Binary::Or, left, right) => {
                let mut all = left.disjuncts();
                all.extend(right.disjuncts());
                all
            }
            _ => vec![self],
        }
    }

    /// The two sides of `A == B`, if this expression is one.
    pub fn equality(&self) -> Option<(&Expr, &Expr)> {
        match &self.node {
            Node::Binary(Binary::Equal, left, right) => Some((left, right)),
            _ => None,
        }
    }

    /// Whether any name or text in this expression contains `word`.
    pub fn mentions(&self, word: &str) -> bool {
        let child = |expression: &Expr| expression.mentions(word);
        match &self.node {
            Node::Outcome(series, index) => {
                series.contains(word) || index.as_ref().is_some_and(|index| child(index))
            }
            Node::Number(_) | Node::Elapsed | Node::Bool(_) | Node::Argument(_) => false,
            Node::Threshold(name, _) => name.contains(word),
            Node::Text(name)
            | Node::Variable(name)
            | Node::Latest(name)
            | Node::GroundsOf(name)
            | Node::HistoryCount(name) => name.contains(word),
            Node::Predicate(kind, target) => kind.contains(word) || target.contains(word),
            Node::Qualified(value, evidence, caveats) => {
                child(value)
                    || evidence.contains(word)
                    || caveats.iter().any(|caveat| caveat.contains(word))
            }
            Node::Unary(_, operand) => child(operand),
            Node::Binary(_, left, right)
            | Node::Require(left, right)
            | Node::OnlyIf(left, right)
            | Node::Lowest(left, right)
            | Node::Highest(left, right) => child(left) || child(right),
            Node::If(condition, yes, no) | Node::Choose(condition, yes, no) => {
                child(condition) || child(yes) || child(no)
            }
            Node::HistoryAt(history, index) => history.contains(word) || child(index),
            Node::AtOccurrence(kind, evidence, index) => {
                kind.contains(word) || evidence.contains(word) || child(index)
            }
            Node::InBasis(basis, children) => {
                basis.series.contains(word)
                    || basis.name.contains(word)
                    || children.iter().any(child)
            }
            Node::Fold(history, initial, reducer) => {
                history.contains(word) || child(initial) || reducer.contains(word)
            }
            Node::ExpandedFold(history, initial, body) => {
                history.contains(word) || child(initial) || child(body)
            }
            Node::Function(_, arguments) => arguments.iter().any(child),
            Node::UserCall(name, arguments) => name.contains(word) || arguments.iter().any(child),
            Node::ExpandedCall(arguments, body) => arguments.iter().any(child) || child(body),
            Node::ChosenCall(_, call) => child(call),
        }
    }

    /// The caveats this expression can attach to a value: those `examined(...)`
    /// names, which its answer carries with no evidence, and the (caveat,
    /// evidence) pairs `qualified(VALUE, EVIDENCE, CAVEAT...)` names. Every
    /// branch is included, taken or not. Used by restore to bound the caveats
    /// a saved provenance can carry. The match is exhaustive for the same
    /// reason as `collect_reads`.
    pub fn collect_caveat_reads(
        &self,
        examined: &mut BTreeSet<String>,
        extras: &mut BTreeSet<(String, String)>,
    ) {
        match &self.node {
            Node::Outcome(_, index) => {
                if let Some(index) = index {
                    index.collect_caveat_reads(examined, extras);
                }
            }
            Node::Predicate(kind, name) => {
                if kind == "examined" {
                    examined.insert(name.clone());
                }
            }
            Node::Qualified(value, evidence, caveats) => {
                for caveat in caveats {
                    extras.insert((caveat.clone(), evidence.clone()));
                }
                value.collect_caveat_reads(examined, extras);
            }
            Node::Unary(_, child)
            | Node::HistoryAt(_, child)
            | Node::Fold(_, child, _)
            | Node::AtOccurrence(_, _, child) => child.collect_caveat_reads(examined, extras),
            Node::Binary(_, left, right)
            | Node::Require(left, right)
            | Node::OnlyIf(left, right)
            | Node::Lowest(left, right)
            | Node::Highest(left, right)
            | Node::ExpandedFold(_, left, right) => {
                left.collect_caveat_reads(examined, extras);
                right.collect_caveat_reads(examined, extras);
            }
            Node::If(condition, yes, no) | Node::Choose(condition, yes, no) => {
                condition.collect_caveat_reads(examined, extras);
                yes.collect_caveat_reads(examined, extras);
                no.collect_caveat_reads(examined, extras);
            }
            Node::Function(_, arguments)
            | Node::UserCall(_, arguments)
            | Node::InBasis(_, arguments) => {
                for argument in arguments {
                    argument.collect_caveat_reads(examined, extras);
                }
            }
            Node::ExpandedCall(arguments, body) => {
                for argument in arguments {
                    argument.collect_caveat_reads(examined, extras);
                }
                body.collect_caveat_reads(examined, extras);
            }
            Node::ChosenCall(_, call) => call.collect_caveat_reads(examined, extras),
            Node::Number(_)
            | Node::Threshold(..)
            | Node::Elapsed
            | Node::Bool(_)
            | Node::Text(_)
            | Node::Variable(_)
            | Node::Argument(_)
            | Node::Latest(_)
            | Node::GroundsOf(_)
            | Node::HistoryCount(_) => {}
        }
    }

    /// Evidence that `qualified(...)` names wherever evaluating this
    /// expression is certain to reach it: not inside an `if` branch, the right
    /// side of `and` or `or`, a `require` value or a fold body.
    pub fn qualified_unconditionally(&self, evidence: &mut BTreeSet<String>) {
        match &self.node {
            Node::Outcome(_, index) => {
                if let Some(index) = index {
                    index.qualified_unconditionally(evidence);
                }
            }
            Node::Qualified(value, name, _) => {
                evidence.insert(name.clone());
                value.qualified_unconditionally(evidence);
            }
            Node::Binary(Binary::And | Binary::Or, left, _)
            | Node::Require(left, _)
            | Node::OnlyIf(left, _)
            | Node::If(left, _, _)
            | Node::Choose(left, _, _) => left.qualified_unconditionally(evidence),
            Node::Binary(_, left, right)
            | Node::Lowest(left, right)
            | Node::Highest(left, right) => {
                left.qualified_unconditionally(evidence);
                right.qualified_unconditionally(evidence);
            }
            Node::Unary(_, child) | Node::HistoryAt(_, child) | Node::AtOccurrence(_, _, child) => {
                child.qualified_unconditionally(evidence)
            }
            Node::Function(_, arguments)
            | Node::UserCall(_, arguments)
            | Node::InBasis(_, arguments) => {
                for argument in arguments {
                    argument.qualified_unconditionally(evidence);
                }
            }
            Node::ExpandedCall(arguments, body) => {
                for argument in arguments {
                    argument.qualified_unconditionally(evidence);
                }
                body.qualified_unconditionally(evidence);
            }
            Node::ChosenCall(_, call) => call.qualified_unconditionally(evidence),
            Node::Fold(_, initial, _) | Node::ExpandedFold(_, initial, _) => {
                initial.qualified_unconditionally(evidence)
            }
            Node::Number(_)
            | Node::Threshold(..)
            | Node::Elapsed
            | Node::Bool(_)
            | Node::Text(_)
            | Node::Variable(_)
            | Node::Argument(_)
            | Node::Predicate(_, _)
            | Node::Latest(_)
            | Node::GroundsOf(_)
            | Node::HistoryCount(_) => {}
        }
    }

    fn new(node: Node) -> Result<Self, String> {
        let depth = match &node {
            Node::Unary(_, child)
            | Node::Qualified(child, _, _)
            | Node::HistoryAt(_, child)
            | Node::AtOccurrence(_, _, child)
            | Node::Outcome(_, Some(child))
            | Node::Fold(_, child, _) => child.depth + 1,
            Node::ExpandedFold(_, initial, body) => initial.depth.max(body.depth) + 1,
            Node::Binary(_, left, right)
            | Node::Lowest(left, right)
            | Node::Highest(left, right) => left.depth.max(right.depth) + 1,
            Node::Require(condition, value) | Node::OnlyIf(condition, value) => {
                condition.depth.max(value.depth) + 1
            }
            Node::If(condition, yes, no) | Node::Choose(condition, yes, no) => {
                condition.depth.max(yes.depth).max(no.depth) + 1
            }
            Node::Function(_, children)
            | Node::UserCall(_, children)
            | Node::InBasis(_, children) => {
                children.iter().map(|child| child.depth).max().unwrap_or(0) + 1
            }
            Node::ExpandedCall(arguments, body) => {
                arguments
                    .iter()
                    .map(|argument| argument.depth)
                    .max()
                    .unwrap_or(0)
                    .max(body.depth)
                    + 1
            }
            // The mark on a chosen call is no level of nesting.
            Node::ChosenCall(_, call) => call.depth,
            _ => 1,
        };
        if depth > MAX_NESTING {
            return Err(format!("expression exceeds nesting limit {MAX_NESTING}"));
        }
        Ok(Self { node, depth })
    }

    /// Check every branch, including branches that may short-circuit at runtime.
    /// The host validates the graph node kind for each predicate target.
    pub fn validate(
        &self,
        numeric: &HashSet<String>,
        predicate: &impl Fn(&str, &str) -> Result<(), String>,
    ) -> Result<ValueType, String> {
        self.validate_calls(
            numeric,
            predicate,
            &|name, _| {
                Err(format!(
                    "source function {name} must be expanded before validation"
                ))
            },
            None,
        )
    }

    fn validate_calls(
        &self,
        numeric: &HashSet<String>,
        predicate: &dyn Fn(&str, &str) -> Result<(), String>,
        user_call: &dyn Fn(&str, usize) -> Result<ValueType, String>,
        functions: Option<&BTreeMap<String, FunctionDef>>,
    ) -> Result<ValueType, String> {
        if let Some(functions) = functions {
            if let Some(call) = source_function_call(&self.node, functions)? {
                return Expr::new(call)?.validate_calls(
                    numeric,
                    predicate,
                    user_call,
                    Some(functions),
                );
            }
        }
        match &self.node {
            Node::Outcome(name, index) => {
                predicate(OUTCOME, name)?;
                if let Some(index) = index {
                    index
                        .validate_calls(numeric, predicate, user_call, functions)?
                        .require(ValueType::Number)?;
                }
                Ok(ValueType::Number)
            }
            Node::Number(_) | Node::Threshold(..) => Ok(ValueType::Number),
            Node::Elapsed => {
                predicate("runtime_clock", "elapsed")?;
                Ok(ValueType::Number)
            }
            Node::Bool(_) => Ok(ValueType::Bool),
            Node::Text(_) => Ok(ValueType::Text),
            // Arguments are numeric; the call's arguments are checked as such.
            Node::Argument(_) => Ok(ValueType::Number),
            Node::Variable(name) => {
                if numeric.contains(name) {
                    Ok(ValueType::Number)
                } else {
                    Err(format!("unknown numeric identifier {name}"))
                }
            }
            Node::Predicate(name, target) => {
                predicate(name, target)?;
                Ok(ValueType::Bool)
            }
            Node::AtOccurrence(kind, evidence, index) => {
                predicate(&selector_kind(kind), evidence)?;
                index
                    .validate_calls(numeric, predicate, user_call, functions)?
                    .require(ValueType::Number)?;
                Ok(ValueType::Bool)
            }
            Node::InBasis(basis, children) => {
                predicate(
                    IN_BASIS,
                    &format!(
                        "{}|{}|{}|{}",
                        basis.series,
                        if basis.revision { "revision" } else { "" },
                        basis.kind.name(),
                        basis.name
                    ),
                )?;
                for child in children {
                    child
                        .validate_calls(numeric, predicate, user_call, functions)?
                        .require(ValueType::Number)?;
                }
                Ok(ValueType::Bool)
            }
            Node::Latest(name) => {
                predicate("numeric_history", name)?;
                Ok(ValueType::Number)
            }
            Node::GroundsOf(name) => {
                predicate(GROUNDS_OF, name)?;
                Ok(ValueType::Number)
            }
            Node::HistoryCount(name) => {
                predicate("numeric_history", name)?;
                Ok(ValueType::Number)
            }
            Node::HistoryAt(name, index) => {
                predicate("numeric_history", name)?;
                index
                    .validate_calls(numeric, predicate, user_call, functions)?
                    .require(ValueType::Number)?;
                Ok(ValueType::Number)
            }
            Node::Fold(name, initial, reducer) => {
                predicate("numeric_history", name)?;
                initial
                    .validate_calls(numeric, predicate, user_call, functions)?
                    .require(ValueType::Number)?;
                user_call(reducer, 2)?.require(ValueType::Number)?;
                Ok(ValueType::Number)
            }
            Node::ExpandedFold(name, initial, body) => {
                predicate("numeric_history", name)?;
                initial
                    .validate_calls(numeric, predicate, user_call, functions)?
                    .require(ValueType::Number)?;
                body.validate_calls(
                    &[FOLD_ACC.into(), FOLD_VALUE.into()]
                        .into_iter()
                        .collect::<HashSet<String>>(),
                    &|_, _| Err("fold reducer must be pure".into()),
                    user_call,
                    functions,
                )?
                .require(ValueType::Number)?;
                Ok(ValueType::Number)
            }
            Node::Qualified(value, evidence, caveats) => {
                value
                    .validate_calls(numeric, predicate, user_call, functions)?
                    .require(ValueType::Number)?;
                predicate("qualification_evidence", evidence)?;
                for caveat in caveats {
                    predicate("qualification_caveat", caveat)?;
                }
                Ok(ValueType::Number)
            }
            Node::If(condition, yes, no) => {
                condition
                    .validate_calls(numeric, predicate, user_call, functions)?
                    .require(ValueType::Bool)?;
                let kind = yes.validate_calls(numeric, predicate, user_call, functions)?;
                no.validate_calls(numeric, predicate, user_call, functions)?
                    .require(kind)?;
                Ok(kind)
            }
            Node::Require(condition, value) => {
                condition
                    .validate_calls(numeric, predicate, user_call, functions)?
                    .require(ValueType::Bool)?;
                value.validate_calls(numeric, predicate, user_call, functions)
            }
            Node::OnlyIf(condition, value) => {
                condition
                    .validate_calls(numeric, predicate, user_call, functions)?
                    .require(ValueType::Bool)?;
                value
                    .validate_calls(numeric, predicate, user_call, functions)?
                    .require(ValueType::Number)?;
                Ok(ValueType::Number)
            }
            Node::Choose(condition, yes, no) => {
                condition
                    .validate_calls(numeric, predicate, user_call, functions)?
                    .require(ValueType::Bool)?;
                yes.validate_calls(numeric, predicate, user_call, functions)?
                    .require(ValueType::Number)?;
                no.validate_calls(numeric, predicate, user_call, functions)?
                    .require(ValueType::Number)?;
                Ok(ValueType::Number)
            }
            Node::Lowest(left, right) | Node::Highest(left, right) => {
                left.validate_calls(numeric, predicate, user_call, functions)?
                    .require(ValueType::Number)?;
                right
                    .validate_calls(numeric, predicate, user_call, functions)?
                    .require(ValueType::Number)?;
                Ok(ValueType::Number)
            }
            Node::Unary(operator, child) => {
                let expected = match operator {
                    Unary::Not => ValueType::Bool,
                    _ => ValueType::Number,
                };
                child
                    .validate_calls(numeric, predicate, user_call, functions)?
                    .require(expected)?;
                Ok(expected)
            }
            Node::Binary(operator, left, right) => {
                let left_type = left.validate_calls(numeric, predicate, user_call, functions)?;
                let right_type = right.validate_calls(numeric, predicate, user_call, functions)?;
                match operator {
                    Binary::And | Binary::Or => {
                        left_type.require(ValueType::Bool)?;
                        right_type.require(ValueType::Bool)?;
                        Ok(ValueType::Bool)
                    }
                    Binary::Equal | Binary::NotEqual => {
                        right_type.require(left_type)?;
                        Ok(ValueType::Bool)
                    }
                    Binary::Add => {
                        if !matches!(left_type, ValueType::Number | ValueType::Text) {
                            return Err("addition requires two numbers or two texts".into());
                        }
                        right_type.require(left_type)?;
                        Ok(left_type)
                    }
                    _ => {
                        left_type.require(ValueType::Number)?;
                        right_type.require(ValueType::Number)?;
                        match operator {
                            Binary::Subtract | Binary::Multiply | Binary::Divide => {
                                Ok(ValueType::Number)
                            }
                            _ => Ok(ValueType::Bool),
                        }
                    }
                }
            }
            Node::Function(_, arguments)
            | Node::UserCall(_, arguments)
            | Node::ExpandedCall(arguments, _) => {
                for argument in arguments {
                    argument
                        .validate_calls(numeric, predicate, user_call, functions)?
                        .require(ValueType::Number)?;
                }
                match &self.node {
                    Node::UserCall(name, _) => user_call(name, arguments.len()),
                    Node::ExpandedCall(_, body) => {
                        body.validate_calls(numeric, predicate, user_call, functions)
                    }
                    Node::Function(Function::Text | Function::IdText, _) => Ok(ValueType::Text),
                    _ => Ok(ValueType::Number),
                }
            }
            Node::ChosenCall(_, call) => {
                call.validate_calls(numeric, predicate, user_call, functions)
            }
        }
    }

    /// Evaluate against one host snapshot. Boolean operators short-circuit;
    /// every numeric value, including host reads, must remain finite.
    pub fn evaluate(
        &self,
        numbers: &impl Fn(&str) -> Option<f64>,
        predicate: &impl Fn(&str, &str) -> Result<bool, String>,
    ) -> Result<Value, String> {
        self.evaluate_tracked(
            &|name| Ok(numbers(name).map(Tracked::plain)),
            &|kind, name| predicate(kind, name).map(Tracked::plain),
            &|_, _| Err("qualified values require a tracked evaluation host".into()),
        )
        .map(|tracked| tracked.value)
    }

    /// Preserve the sorted union of every dependency actually read. This
    /// includes ignored eager function arguments, but excludes short-circuited
    /// operands. The host supplies typed graph provenance and authorizes
    /// explicit qualification; expression evaluation never asserts truth.
    pub fn evaluate_tracked(
        &self,
        numbers: &impl Fn(&str) -> Result<Option<Tracked<f64>>, String>,
        predicate: &impl Fn(&str, &str) -> Result<Tracked<bool>, String>,
        qualify: &impl Fn(&str, &[String]) -> Result<Provenance, String>,
    ) -> Result<Tracked<Value>, String> {
        self.evaluate_tracked_with_history(numbers, predicate, qualify, &|name| {
            Err(format!(
                "latest({name}) requires a history-aware evaluation host"
            ))
        })
    }

    /// Read the latest immutable occurrence selected by the host, retaining
    /// its numeric dependencies. Empty histories must be reported by the host
    /// as errors; a stream name never silently becomes a numeric variable.
    pub fn evaluate_tracked_with_history(
        &self,
        numbers: &impl Fn(&str) -> Result<Option<Tracked<f64>>, String>,
        predicate: &impl Fn(&str, &str) -> Result<Tracked<bool>, String>,
        qualify: &impl Fn(&str, &[String]) -> Result<Provenance, String>,
        latest: &impl Fn(&str) -> Result<Tracked<f64>, String>,
    ) -> Result<Tracked<Value>, String> {
        self.evaluate_tracked_with_histories(
            &|name| numbers(name).map_err(EvalError::from),
            &|kind, name| predicate(kind, name).map_err(EvalError::from),
            &|evidence, caveats| qualify(evidence, caveats).map_err(EvalError::from),
            &|name, query| match query {
                HistoryRead::Latest => latest(name).map_err(EvalError::from),
                _ => Err("history operation requires an indexed history host".into()),
            },
        )
        .map_err(String::from)
    }

    /// Evaluate bounded history computations without exposing mutable archives.
    pub fn evaluate_tracked_with_histories(
        &self,
        numbers: &impl Fn(&str) -> Result<Option<Tracked<f64>>, EvalError>,
        predicate: &impl Fn(&str, &str) -> Result<Tracked<bool>, EvalError>,
        qualify: &impl Fn(&str, &[String]) -> Result<Provenance, EvalError>,
        history: &impl Fn(&str, HistoryRead) -> Result<Tracked<f64>, EvalError>,
    ) -> Result<Tracked<Value>, EvalError> {
        self.evaluate_tracked_with_identifiers(numbers, predicate, qualify, history, &|_| {
            Err("id_text requires a session that holds identifiers".into())
        })
    }

    /// As `evaluate_tracked_with_histories`, with `identifiers` giving the text
    /// of an identifier handle for `id_text`. See spec/caveat-identifiers-0.1.md.
    pub fn evaluate_tracked_with_identifiers(
        &self,
        numbers: &impl Fn(&str) -> Result<Option<Tracked<f64>>, EvalError>,
        predicate: &impl Fn(&str, &str) -> Result<Tracked<bool>, EvalError>,
        qualify: &impl Fn(&str, &[String]) -> Result<Provenance, EvalError>,
        history: &impl Fn(&str, HistoryRead) -> Result<Tracked<f64>, EvalError>,
        identifiers: &impl Fn(f64) -> Result<String, String>,
    ) -> Result<Tracked<Value>, EvalError> {
        self.tracked(
            numbers,
            predicate,
            qualify,
            history,
            identifiers,
            false,
            MAX_EVALUATED_NODES,
        )
    }

    /// As `evaluate_tracked_with_identifiers`, with `stripped_nodes` already
    /// charged against the node evaluation budget (for a compiled route
    /// prefix whose terms were already checked).
    pub fn evaluate_tracked_with_identifiers_charged(
        &self,
        numbers: &impl Fn(&str) -> Result<Option<Tracked<f64>>, EvalError>,
        predicate: &impl Fn(&str, &str) -> Result<Tracked<bool>, EvalError>,
        qualify: &impl Fn(&str, &[String]) -> Result<Provenance, EvalError>,
        history: &impl Fn(&str, HistoryRead) -> Result<Tracked<f64>, EvalError>,
        identifiers: &impl Fn(f64) -> Result<String, String>,
        stripped_nodes: usize,
    ) -> Result<Tracked<Value>, EvalError> {
        self.tracked(
            numbers,
            predicate,
            qualify,
            history,
            identifiers,
            false,
            MAX_EVALUATED_NODES.saturating_sub(stripped_nodes),
        )
    }

    /// As `evaluate_tracked_with_identifiers`, for a value's grounds: the
    /// reads of an `only_if` condition are not kept, since the condition
    /// chose the value without being what it rests on (its lineage keeps
    /// them). See spec/caveat-only-if-0.1.md.
    pub fn evaluate_grounds_with_identifiers(
        &self,
        numbers: &impl Fn(&str) -> Result<Option<Tracked<f64>>, EvalError>,
        predicate: &impl Fn(&str, &str) -> Result<Tracked<bool>, EvalError>,
        qualify: &impl Fn(&str, &[String]) -> Result<Provenance, EvalError>,
        history: &impl Fn(&str, HistoryRead) -> Result<Tracked<f64>, EvalError>,
        identifiers: &impl Fn(f64) -> Result<String, String>,
    ) -> Result<Tracked<Value>, EvalError> {
        self.tracked(
            numbers,
            predicate,
            qualify,
            history,
            identifiers,
            true,
            MAX_EVALUATED_NODES,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn tracked(
        &self,
        numbers: &impl Fn(&str) -> Result<Option<Tracked<f64>>, EvalError>,
        predicate: &impl Fn(&str, &str) -> Result<Tracked<bool>, EvalError>,
        qualify: &impl Fn(&str, &[String]) -> Result<Provenance, EvalError>,
        history: &impl Fn(&str, HistoryRead) -> Result<Tracked<f64>, EvalError>,
        identifiers: &impl Fn(f64) -> Result<String, String>,
        quiet_conditions: bool,
        node_budget: usize,
    ) -> Result<Tracked<Value>, EvalError> {
        let host = ClosureHost {
            numbers,
            predicate,
            qualify,
            history,
            identifiers,
        };
        let stripped = MAX_EVALUATED_NODES.saturating_sub(node_budget);
        self.evaluate_with_host(&host, quiet_conditions, stripped)
    }
}

/// Host callbacks for evaluating an `Expr` with static dispatch and direct
/// structured lookup for `occurrence`/`reading`/`revision` and `in_basis`
/// predicates (avoiding dynamic closure tables and string formatting/parsing).
pub trait EvalHost {
    fn number(&self, name: &str) -> Result<Option<Tracked<f64>>, EvalError>;
    fn predicate(&self, kind: &str, name: &str) -> Result<Tracked<bool>, EvalError>;
    fn at_occurrence(
        &self,
        kind: &str,
        evidence: &str,
        index: f64,
    ) -> Result<Tracked<bool>, EvalError> {
        self.predicate(&selector_kind(kind), &format!("{evidence}#{index}"))
    }
    fn in_basis(
        &self,
        series: &str,
        revision: Option<f64>,
        kind: &str,
        name: &str,
        at: Option<f64>,
    ) -> Result<Tracked<bool>, EvalError> {
        let rev = revision.map(|k| k.to_string()).unwrap_or_default();
        let idx = at.map(|n| n.to_string()).unwrap_or_default();
        self.predicate(IN_BASIS, &format!("{series}#{rev}|{kind}|{name}#{idx}"))
    }
    fn qualify(&self, evidence: &str, caveats: &[String]) -> Result<Provenance, EvalError>;
    fn history(&self, name: &str, query: HistoryRead) -> Result<Tracked<f64>, EvalError>;
    fn identifier(&self, handle: f64) -> Result<String, String>;
}

struct ClosureHost<'a, N, P, Q, H, I> {
    numbers: &'a N,
    predicate: &'a P,
    qualify: &'a Q,
    history: &'a H,
    identifiers: &'a I,
}

impl<N, P, Q, H, I> EvalHost for ClosureHost<'_, N, P, Q, H, I>
where
    N: Fn(&str) -> Result<Option<Tracked<f64>>, EvalError>,
    P: Fn(&str, &str) -> Result<Tracked<bool>, EvalError>,
    Q: Fn(&str, &[String]) -> Result<Provenance, EvalError>,
    H: Fn(&str, HistoryRead) -> Result<Tracked<f64>, EvalError>,
    I: Fn(f64) -> Result<String, String>,
{
    fn number(&self, name: &str) -> Result<Option<Tracked<f64>>, EvalError> {
        (self.numbers)(name)
    }

    fn predicate(&self, kind: &str, name: &str) -> Result<Tracked<bool>, EvalError> {
        (self.predicate)(kind, name)
    }

    fn qualify(&self, evidence: &str, caveats: &[String]) -> Result<Provenance, EvalError> {
        (self.qualify)(evidence, caveats)
    }

    fn history(&self, name: &str, query: HistoryRead) -> Result<Tracked<f64>, EvalError> {
        (self.history)(name, query)
    }

    fn identifier(&self, handle: f64) -> Result<String, String> {
        (self.identifiers)(handle)
    }
}

impl Expr {
    /// Evaluate with a statically dispatched `EvalHost`, charging
    /// `stripped_nodes` against the node evaluation budget.
    pub fn evaluate_with_host<H: EvalHost>(
        &self,
        host: &H,
        quiet_conditions: bool,
        stripped_nodes: usize,
    ) -> Result<Tracked<Value>, EvalError> {
        let provenance = RefCell::new(Provenance::default());
        let budget = Budget {
            nodes: Cell::new(MAX_EVALUATED_NODES.saturating_sub(stripped_nodes)),
            quiet_conditions,
            quiet: Cell::new(false),
            frames: RefCell::new(Vec::new()),
            fold_vars: Cell::new(None),
        };
        let value = self.evaluate_values_host(host, &provenance, &budget)?;
        Ok(Tracked {
            value,
            provenance: provenance.into_inner(),
        })
    }

    fn evaluate_values_host<H: EvalHost>(
        &self,
        host: &H,
        provenance: &RefCell<Provenance>,
        remaining: &Budget,
    ) -> Result<Value, EvalError> {
        let budget = remaining.get();
        if budget == 0 {
            return Err(EvalError::new(
                EvalFailure::EvaluationLimit,
                format!("expression exceeds evaluation limit {MAX_EVALUATED_NODES} nodes"),
            ));
        }
        remaining.set(budget - 1);
        let keep = |read: Provenance| -> Result<(), EvalError> {
            if remaining.quiet.get() {
                return Ok(());
            }
            read_into(provenance, read)
        };
        match &self.node {
            Node::Outcome(name, index) => {
                let index = match index {
                    None => None,
                    Some(index) => {
                        let k = index
                            .evaluate_values_host(host, provenance, remaining)?
                            .number()?;
                        if k < 1.0 || k.fract() != 0.0 || k > MAX_FOLD_RECORDS as f64 {
                            return Err(EvalError::new(
                                EvalFailure::HistoryIndex,
                                format!("outcome(revision({name}, {k})): {k} names no revision"),
                            ));
                        }
                        Some(k as usize)
                    }
                };
                let tracked = host.history(name, HistoryRead::Outcome(index))?;
                let value = finite(tracked.value)?;
                keep(tracked.provenance)?;
                Ok(Value::Number(value))
            }
            Node::Number(value) | Node::Threshold(_, value) => Ok(Value::Number(value.value())),
            Node::Elapsed => {
                let tracked = if remaining.fold_vars.get().is_some() {
                    None
                } else {
                    host.number(ELAPSED_READ)?
                }
                .ok_or("elapsed() requires a reactive session")?;
                let value = finite(tracked.value)?;
                keep(tracked.provenance)?;
                Ok(Value::Number(value))
            }
            Node::Bool(value) => Ok(Value::Bool(*value)),
            Node::Text(value) => {
                check_text_size(value.len())?;
                Ok(Value::Text(value.clone()))
            }
            Node::Variable(name) => {
                if let Some((acc, val)) = remaining.fold_vars.get() {
                    let value = match name.as_str() {
                        FOLD_ACC => acc,
                        FOLD_VALUE => val,
                        _ => return Err(format!("unknown numeric identifier {name}").into()),
                    };
                    return Ok(Value::Number(finite(value)?));
                }
                let tracked = host
                    .number(name)?
                    .ok_or_else(|| format!("unknown numeric identifier {name}"))?;
                let value = finite(tracked.value)?;
                keep(tracked.provenance)?;
                Ok(Value::Number(value))
            }
            Node::Predicate(name, target) => {
                let tracked = host.predicate(name, target)?;
                keep(tracked.provenance)?;
                Ok(Value::Bool(tracked.value))
            }
            Node::AtOccurrence(kind, evidence, index) => {
                let index = index
                    .evaluate_values_host(host, provenance, remaining)?
                    .number()?;
                let tracked = host.at_occurrence(kind, evidence, index)?;
                keep(tracked.provenance)?;
                Ok(Value::Bool(tracked.value))
            }
            Node::InBasis(basis, children) => {
                let mut iter = children.iter();
                let revision = if basis.revision {
                    match iter.next() {
                        Some(child) => Some(
                            child
                                .evaluate_values_host(host, provenance, remaining)?
                                .number()?,
                        ),
                        None => None,
                    }
                } else {
                    None
                };
                let at = match iter.next() {
                    Some(child) => Some(
                        child
                            .evaluate_values_host(host, provenance, remaining)?
                            .number()?,
                    ),
                    None => None,
                };
                let tracked =
                    host.in_basis(&basis.series, revision, basis.kind.name(), &basis.name, at)?;
                keep(tracked.provenance)?;
                Ok(Value::Bool(tracked.value))
            }
            Node::Latest(name) => {
                let tracked = host.history(name, HistoryRead::Latest)?;
                let value = finite(tracked.value)?;
                keep(tracked.provenance)?;
                Ok(Value::Number(value))
            }
            Node::GroundsOf(name) => {
                let tracked = host.history(name, HistoryRead::Grounds)?;
                let value = finite(tracked.value)?;
                keep(tracked.provenance)?;
                Ok(Value::Number(value))
            }
            Node::HistoryCount(name) => {
                let tracked = host.history(name, HistoryRead::Count)?;
                let value = finite(tracked.value)?;
                keep(tracked.provenance)?;
                Ok(Value::Number(value))
            }
            Node::HistoryAt(name, index) => {
                let index = index
                    .evaluate_values_host(host, provenance, remaining)?
                    .number()?;
                if index < 0.0 || index.fract() != 0.0 || index >= MAX_FOLD_RECORDS as f64 {
                    return Err(EvalError::new(
                        EvalFailure::HistoryIndex,
                        "history index must be an integer in 0..256",
                    ));
                }
                let tracked = host.history(name, HistoryRead::At(index as usize))?;
                let value = finite(tracked.value)?;
                keep(tracked.provenance)?;
                Ok(Value::Number(value))
            }
            Node::Fold(_, _, _) => Err("fold reducer must be expanded before evaluation".into()),
            Node::ExpandedFold(name, initial, body) => {
                let mut accumulator = initial
                    .evaluate_values_host(host, provenance, remaining)?
                    .number()?;
                let count_tracked = host.history(name, HistoryRead::Count)?;
                let count = finite(count_tracked.value)?;
                keep(count_tracked.provenance)?;
                if count < 0.0 || count.fract() != 0.0 || count > MAX_FOLD_RECORDS as f64 {
                    return Err("history fold count exceeds bounded history capacity".into());
                }
                let saved_fold = remaining.fold_vars.get();
                for index in 0..count as usize {
                    // Eager record reads retain provenance even if the reducer
                    // ignores an argument or multiplies it by zero.
                    let val_tracked = host.history(name, HistoryRead::At(index))?;
                    let value = finite(val_tracked.value)?;
                    keep(val_tracked.provenance)?;
                    remaining.fold_vars.set(Some((accumulator, value)));
                    let step = body.evaluate_values_host(host, provenance, remaining);
                    remaining.fold_vars.set(saved_fold);
                    accumulator = step?.number()?;
                }
                Ok(Value::Number(accumulator))
            }
            Node::Qualified(value, evidence, caveats) => {
                let value = value
                    .evaluate_values_host(host, provenance, remaining)?
                    .number()?;
                keep(host.qualify(evidence, caveats)?)?;
                Ok(Value::Number(value))
            }
            Node::If(condition, yes, no) => {
                if condition
                    .evaluate_values_host(host, provenance, remaining)?
                    .boolean()?
                {
                    yes.evaluate_values_host(host, provenance, remaining)
                } else {
                    no.evaluate_values_host(host, provenance, remaining)
                }
            }
            Node::Require(condition, value) => {
                if !condition
                    .evaluate_values_host(host, provenance, remaining)?
                    .boolean()?
                {
                    return Err(EvalError::new(
                        EvalFailure::Requirement,
                        "source expression requirement failed",
                    ));
                }
                value.evaluate_values_host(host, provenance, remaining)
            }
            Node::OnlyIf(condition, value) => {
                // In grounds, the condition's reads are not kept: it chose
                // the value without being what the value rests on.
                let quiet = remaining.quiet.get();
                remaining.quiet.set(quiet || remaining.quiet_conditions);
                let holds = condition.evaluate_values_host(host, provenance, remaining);
                remaining.quiet.set(quiet);
                if holds?.boolean()? {
                    value.evaluate_values_host(host, provenance, remaining)
                } else {
                    Ok(Value::Number(0.0))
                }
            }
            Node::Choose(condition, yes, no) => {
                let quiet = remaining.quiet.get();
                remaining.quiet.set(quiet || remaining.quiet_conditions);
                let holds = condition.evaluate_values_host(host, provenance, remaining);
                remaining.quiet.set(quiet);
                let branch = if holds?.boolean()? { yes } else { no };
                Ok(Value::Number(
                    branch
                        .evaluate_values_host(host, provenance, remaining)?
                        .number()?,
                ))
            }
            Node::Lowest(left, right) | Node::Highest(left, right) => {
                let highest = matches!(&self.node, Node::Highest(..));
                Self::evaluate_extremum_host(left, right, highest, host, provenance, remaining)
            }
            Node::ChosenCall(choice, call) => {
                Self::evaluate_chosen_host(*choice, call, host, provenance, remaining)
            }
            Node::UserCall(name, _) => {
                Err(format!("source function {name} must be expanded before evaluation").into())
            }
            Node::ExpandedCall(arguments, body) => {
                let mut values = Vec::with_capacity(arguments.len());
                for argument in arguments {
                    values.push(
                        argument
                            .evaluate_values_host(host, provenance, remaining)?
                            .number()?,
                    );
                }
                remaining.frames.borrow_mut().push(values);
                let value = body.evaluate_values_host(host, provenance, remaining);
                remaining.frames.borrow_mut().pop();
                value
            }
            Node::Argument(index) => remaining
                .frames
                .borrow()
                .last()
                .and_then(|frame| frame.get(*index))
                .map(|value| Value::Number(*value))
                .ok_or_else(|| EvalError::from(format!("argument {index} read outside its call"))),
            Node::Unary(operator, child) => {
                let value = child.evaluate_values_host(host, provenance, remaining)?;
                match operator {
                    Unary::Positive => Ok(Value::Number(value.number()?)),
                    Unary::Negative => Ok(Value::Number(-value.number()?)),
                    Unary::Not => Ok(Value::Bool(!value.boolean()?)),
                }
            }
            Node::Binary(operator, left, right) => {
                let left = left.evaluate_values_host(host, provenance, remaining)?;
                match operator {
                    Binary::And if !left.boolean()? => return Ok(Value::Bool(false)),
                    Binary::Or if left.boolean()? => return Ok(Value::Bool(true)),
                    _ => {}
                }
                let right = right.evaluate_values_host(host, provenance, remaining)?;
                match operator {
                    Binary::And | Binary::Or => Ok(Value::Bool(right.boolean()?)),
                    Binary::Equal | Binary::NotEqual => {
                        let equal = match (left, right) {
                            (Value::Number(left), Value::Number(right)) => left == right,
                            (Value::Bool(left), Value::Bool(right)) => left == right,
                            (Value::Text(left), Value::Text(right)) => left == right,
                            _ => return Err("equality requires operands of the same type".into()),
                        };
                        Ok(Value::Bool(if *operator == Binary::Equal {
                            equal
                        } else {
                            !equal
                        }))
                    }
                    Binary::Add => match (left, right) {
                        (Value::Number(left), Value::Number(right)) => {
                            Ok(Value::Number(finite(left + right)?))
                        }
                        (Value::Text(mut left), Value::Text(right)) => {
                            check_text_size(
                                left.len()
                                    .checked_add(right.len())
                                    .ok_or("expression text size overflow")?,
                            )?;
                            left.push_str(&right);
                            Ok(Value::Text(left))
                        }
                        _ => Err("addition requires two numbers or two texts".into()),
                    },
                    _ => {
                        let left = left.number()?;
                        let right = right.number()?;
                        let result = match operator {
                            Binary::Subtract => left - right,
                            Binary::Multiply => left * right,
                            Binary::Divide => {
                                if right == 0.0 {
                                    return Err(EvalError::new(
                                        EvalFailure::DivisionByZero,
                                        "division by zero in expression",
                                    ));
                                }
                                left / right
                            }
                            Binary::Less => return Ok(Value::Bool(left < right)),
                            Binary::LessEqual => return Ok(Value::Bool(left <= right)),
                            Binary::Greater => return Ok(Value::Bool(left > right)),
                            Binary::GreaterEqual => return Ok(Value::Bool(left >= right)),
                            _ => unreachable!("boolean and equality operators handled above"),
                        };
                        Ok(Value::Number(finite(result)?))
                    }
                }
            }
            Node::Function(function, arguments) => {
                let mut evaluated = [0.0_f64; 2];
                for (slot, argument) in evaluated.iter_mut().zip(arguments.iter()) {
                    *slot = argument
                        .evaluate_values_host(host, provenance, remaining)?
                        .number()?;
                }
                let result = match function {
                    Function::Sin => evaluated[0].sin(),
                    Function::Cos => evaluated[0].cos(),
                    Function::Sqrt => {
                        if evaluated[0] < 0.0 {
                            return Err(EvalError::new(
                                EvalFailure::Domain,
                                "sqrt requires a nonnegative number",
                            ));
                        }
                        evaluated[0].sqrt()
                    }
                    Function::Atan2 => evaluated[0].atan2(evaluated[1]),
                    Function::Floor => evaluated[0].floor(),
                    Function::Ceil => evaluated[0].ceil(),
                    Function::Round => evaluated[0].round(),
                    Function::Text => {
                        return Ok(Value::Text(if evaluated[0] == 0.0 {
                            "0".into()
                        } else {
                            evaluated[0].to_string()
                        }))
                    }
                    // Handle 0 is "no identifier"; any other number that is
                    // not a handle the host holds is outside the domain.
                    Function::IdText if evaluated[0] == 0.0 => {
                        return Ok(Value::Text(String::new()))
                    }
                    Function::IdText => {
                        return Ok(Value::Text(host.identifier(evaluated[0]).map_err(
                            |message| EvalError::new(EvalFailure::Domain, message),
                        )?))
                    }
                };
                Ok(Value::Number(finite(result)?))
            }
        }
    }

    /// Evaluate an expression once to produce its value, its lineage, and its
    /// grounds (`only_if` conditions excluded from grounds).
    pub fn evaluate_both_with_host<H: DualEvalHost>(
        &self,
        host: &H,
    ) -> Result<(Value, Provenance, Provenance), EvalError> {
        let mut lineage = Provenance::default();
        let mut grounds = Provenance::default();
        let budget = Budget {
            nodes: Cell::new(MAX_EVALUATED_NODES),
            quiet_conditions: true,
            quiet: Cell::new(false),
            frames: RefCell::new(Vec::new()),
            fold_vars: Cell::new(None),
        };
        let value = self.evaluate_both_values(host, &mut lineage, &mut grounds, &budget)?;
        Ok((value, lineage, grounds))
    }

    fn evaluate_both_values<H: DualEvalHost>(
        &self,
        host: &H,
        lineage: &mut Provenance,
        grounds: &mut Provenance,
        remaining: &Budget,
    ) -> Result<Value, EvalError> {
        let budget = remaining.get();
        if budget == 0 {
            return Err(EvalError::new(
                EvalFailure::EvaluationLimit,
                format!("expression exceeds evaluation limit {MAX_EVALUATED_NODES} nodes"),
            ));
        }
        remaining.set(budget - 1);
        let quiet_grounds = remaining.quiet.get();
        match &self.node {
            Node::Outcome(name, index) => {
                let index = match index {
                    None => None,
                    Some(index) => {
                        let k = index
                            .evaluate_both_values(host, lineage, grounds, remaining)?
                            .number()?;
                        if k < 1.0 || k.fract() != 0.0 || k > MAX_FOLD_RECORDS as f64 {
                            return Err(EvalError::new(
                                EvalFailure::HistoryIndex,
                                format!("outcome(revision({name}, {k})): {k} names no revision"),
                            ));
                        }
                        Some(k as usize)
                    }
                };
                let (val, lin, gnd) =
                    host.history(name, HistoryRead::Outcome(index), quiet_grounds)?;
                let value = finite(val)?;
                keep_both(lineage, grounds, quiet_grounds, lin, gnd)?;
                Ok(Value::Number(value))
            }
            Node::Number(value) | Node::Threshold(_, value) => Ok(Value::Number(value.value())),
            Node::Elapsed => {
                let (val, lin, gnd) = if remaining.fold_vars.get().is_some() {
                    None
                } else {
                    host.number(ELAPSED_READ, quiet_grounds)?
                }
                .ok_or("elapsed() requires a reactive session")?;
                let value = finite(val)?;
                keep_both(lineage, grounds, quiet_grounds, lin, gnd)?;
                Ok(Value::Number(value))
            }
            Node::Bool(value) => Ok(Value::Bool(*value)),
            Node::Text(value) => {
                check_text_size(value.len())?;
                Ok(Value::Text(value.clone()))
            }
            Node::Variable(name) => {
                if let Some((acc, val)) = remaining.fold_vars.get() {
                    let value = match name.as_str() {
                        FOLD_ACC => acc,
                        FOLD_VALUE => val,
                        _ => return Err(format!("unknown numeric identifier {name}").into()),
                    };
                    return Ok(Value::Number(finite(value)?));
                }
                let (val, lin, gnd) = host
                    .number(name, quiet_grounds)?
                    .ok_or_else(|| format!("unknown numeric identifier {name}"))?;
                let value = finite(val)?;
                keep_both(lineage, grounds, quiet_grounds, lin, gnd)?;
                Ok(Value::Number(value))
            }
            Node::Predicate(name, target) => {
                let (val, lin, gnd) = host.predicate(name, target, quiet_grounds)?;
                keep_both(lineage, grounds, quiet_grounds, lin, gnd)?;
                Ok(Value::Bool(val))
            }
            Node::AtOccurrence(kind, evidence, index) => {
                let index = index
                    .evaluate_both_values(host, lineage, grounds, remaining)?
                    .number()?;
                let (val, lin, gnd) = host.at_occurrence(kind, evidence, index, quiet_grounds)?;
                keep_both(lineage, grounds, quiet_grounds, lin, gnd)?;
                Ok(Value::Bool(val))
            }
            Node::InBasis(basis, children) => {
                let mut iter = children.iter();
                let revision = if basis.revision {
                    match iter.next() {
                        Some(child) => Some(
                            child
                                .evaluate_both_values(host, lineage, grounds, remaining)?
                                .number()?,
                        ),
                        None => None,
                    }
                } else {
                    None
                };
                let at = match iter.next() {
                    Some(child) => Some(
                        child
                            .evaluate_both_values(host, lineage, grounds, remaining)?
                            .number()?,
                    ),
                    None => None,
                };
                let (val, lin, gnd) = host.in_basis(
                    &basis.series,
                    revision,
                    basis.kind.name(),
                    &basis.name,
                    at,
                    quiet_grounds,
                )?;
                keep_both(lineage, grounds, quiet_grounds, lin, gnd)?;
                Ok(Value::Bool(val))
            }
            Node::Latest(name) => {
                let (val, lin, gnd) = host.history(name, HistoryRead::Latest, quiet_grounds)?;
                let value = finite(val)?;
                keep_both(lineage, grounds, quiet_grounds, lin, gnd)?;
                Ok(Value::Number(value))
            }
            Node::GroundsOf(name) => {
                let (val, lin, gnd) = host.history(name, HistoryRead::Grounds, quiet_grounds)?;
                let value = finite(val)?;
                keep_both(lineage, grounds, quiet_grounds, lin, gnd)?;
                Ok(Value::Number(value))
            }
            Node::HistoryCount(name) => {
                let (val, lin, gnd) = host.history(name, HistoryRead::Count, quiet_grounds)?;
                let value = finite(val)?;
                keep_both(lineage, grounds, quiet_grounds, lin, gnd)?;
                Ok(Value::Number(value))
            }
            Node::HistoryAt(name, index) => {
                let index = index
                    .evaluate_both_values(host, lineage, grounds, remaining)?
                    .number()?;
                if index < 0.0 || index.fract() != 0.0 || index >= MAX_FOLD_RECORDS as f64 {
                    return Err(EvalError::new(
                        EvalFailure::HistoryIndex,
                        "history index must be an integer in 0..256",
                    ));
                }
                let (val, lin, gnd) =
                    host.history(name, HistoryRead::At(index as usize), quiet_grounds)?;
                let value = finite(val)?;
                keep_both(lineage, grounds, quiet_grounds, lin, gnd)?;
                Ok(Value::Number(value))
            }
            Node::Fold(_, _, _) => Err("fold reducer must be expanded before evaluation".into()),
            Node::ExpandedFold(name, initial, body) => {
                let mut accumulator = initial
                    .evaluate_both_values(host, lineage, grounds, remaining)?
                    .number()?;
                let (count_val, lin, gnd) =
                    host.history(name, HistoryRead::Count, quiet_grounds)?;
                let count = finite(count_val)?;
                keep_both(lineage, grounds, quiet_grounds, lin, gnd)?;
                if count < 0.0 || count.fract() != 0.0 || count > MAX_FOLD_RECORDS as f64 {
                    return Err("history fold count exceeds bounded history capacity".into());
                }
                let saved_fold = remaining.fold_vars.get();
                for index in 0..count as usize {
                    let (val, lin, gnd) =
                        host.history(name, HistoryRead::At(index), quiet_grounds)?;
                    let value = finite(val)?;
                    keep_both(lineage, grounds, quiet_grounds, lin, gnd)?;
                    remaining.fold_vars.set(Some((accumulator, value)));
                    let step = body.evaluate_both_values(host, lineage, grounds, remaining);
                    remaining.fold_vars.set(saved_fold);
                    accumulator = step?.number()?;
                }
                Ok(Value::Number(accumulator))
            }
            Node::Qualified(value, evidence, caveats) => {
                let value = value
                    .evaluate_both_values(host, lineage, grounds, remaining)?
                    .number()?;
                let (lin, gnd) = host.qualify(evidence, caveats, quiet_grounds)?;
                keep_both(lineage, grounds, quiet_grounds, lin, gnd)?;
                Ok(Value::Number(value))
            }
            Node::If(condition, yes, no) => {
                if condition
                    .evaluate_both_values(host, lineage, grounds, remaining)?
                    .boolean()?
                {
                    yes.evaluate_both_values(host, lineage, grounds, remaining)
                } else {
                    no.evaluate_both_values(host, lineage, grounds, remaining)
                }
            }
            Node::Require(condition, value) => {
                if !condition
                    .evaluate_both_values(host, lineage, grounds, remaining)?
                    .boolean()?
                {
                    return Err(EvalError::new(
                        EvalFailure::Requirement,
                        "source expression requirement failed",
                    ));
                }
                value.evaluate_both_values(host, lineage, grounds, remaining)
            }
            Node::OnlyIf(condition, value) => {
                let prev = remaining.quiet.get();
                remaining.quiet.set(true);
                let holds = condition.evaluate_both_values(host, lineage, grounds, remaining);
                remaining.quiet.set(prev);
                if holds?.boolean()? {
                    value.evaluate_both_values(host, lineage, grounds, remaining)
                } else {
                    Ok(Value::Number(0.0))
                }
            }
            Node::Choose(condition, yes, no) => {
                let prev = remaining.quiet.get();
                remaining.quiet.set(true);
                let holds = condition.evaluate_both_values(host, lineage, grounds, remaining);
                remaining.quiet.set(prev);
                let branch = if holds?.boolean()? { yes } else { no };
                Ok(Value::Number(
                    branch
                        .evaluate_both_values(host, lineage, grounds, remaining)?
                        .number()?,
                ))
            }
            Node::Lowest(left, right) | Node::Highest(left, right) => {
                let highest = matches!(&self.node, Node::Highest(..));
                Self::evaluate_extremum_both(
                    left,
                    right,
                    highest,
                    quiet_grounds,
                    host,
                    lineage,
                    grounds,
                    remaining,
                )
            }
            Node::ChosenCall(choice, call) => Self::evaluate_chosen_both(
                *choice,
                call,
                quiet_grounds,
                host,
                lineage,
                grounds,
                remaining,
            ),
            Node::UserCall(name, _) => {
                Err(format!("source function {name} must be expanded before evaluation").into())
            }
            Node::ExpandedCall(arguments, body) => {
                let mut values = Vec::with_capacity(arguments.len());
                for argument in arguments {
                    values.push(
                        argument
                            .evaluate_both_values(host, lineage, grounds, remaining)?
                            .number()?,
                    );
                }
                remaining.frames.borrow_mut().push(values);
                let value = body.evaluate_both_values(host, lineage, grounds, remaining);
                remaining.frames.borrow_mut().pop();
                value
            }
            Node::Argument(index) => remaining
                .frames
                .borrow()
                .last()
                .and_then(|frame| frame.get(*index))
                .map(|value| Value::Number(*value))
                .ok_or_else(|| EvalError::from(format!("argument {index} read outside its call"))),
            Node::Unary(operator, child) => {
                let value = child.evaluate_both_values(host, lineage, grounds, remaining)?;
                match operator {
                    Unary::Positive => Ok(Value::Number(value.number()?)),
                    Unary::Negative => Ok(Value::Number(-value.number()?)),
                    Unary::Not => Ok(Value::Bool(!value.boolean()?)),
                }
            }
            Node::Binary(operator, left, right) => {
                let left = left.evaluate_both_values(host, lineage, grounds, remaining)?;
                match operator {
                    Binary::And if !left.boolean()? => return Ok(Value::Bool(false)),
                    Binary::Or if left.boolean()? => return Ok(Value::Bool(true)),
                    _ => {}
                }
                let right = right.evaluate_both_values(host, lineage, grounds, remaining)?;
                match operator {
                    Binary::And | Binary::Or => Ok(Value::Bool(right.boolean()?)),
                    Binary::Equal | Binary::NotEqual => {
                        let equal = match (left, right) {
                            (Value::Number(left), Value::Number(right)) => left == right,
                            (Value::Bool(left), Value::Bool(right)) => left == right,
                            (Value::Text(left), Value::Text(right)) => left == right,
                            _ => return Err("equality requires operands of the same type".into()),
                        };
                        Ok(Value::Bool(if *operator == Binary::Equal {
                            equal
                        } else {
                            !equal
                        }))
                    }
                    Binary::Add => match (left, right) {
                        (Value::Number(left), Value::Number(right)) => {
                            Ok(Value::Number(finite(left + right)?))
                        }
                        (Value::Text(mut left), Value::Text(right)) => {
                            check_text_size(
                                left.len()
                                    .checked_add(right.len())
                                    .ok_or("expression text size overflow")?,
                            )?;
                            left.push_str(&right);
                            Ok(Value::Text(left))
                        }
                        _ => Err("addition requires two numbers or two texts".into()),
                    },
                    _ => {
                        let left = left.number()?;
                        let right = right.number()?;
                        let result = match operator {
                            Binary::Subtract => left - right,
                            Binary::Multiply => left * right,
                            Binary::Divide => {
                                if right == 0.0 {
                                    return Err(EvalError::new(
                                        EvalFailure::DivisionByZero,
                                        "division by zero in expression",
                                    ));
                                }
                                left / right
                            }
                            Binary::Less => return Ok(Value::Bool(left < right)),
                            Binary::LessEqual => return Ok(Value::Bool(left <= right)),
                            Binary::Greater => return Ok(Value::Bool(left > right)),
                            Binary::GreaterEqual => return Ok(Value::Bool(left >= right)),
                            _ => unreachable!("boolean and equality operators handled above"),
                        };
                        Ok(Value::Number(finite(result)?))
                    }
                }
            }
            Node::Function(function, arguments) => {
                let mut args = [0.0f64; 2];
                for (slot, argument) in args.iter_mut().zip(arguments.iter()) {
                    *slot = argument
                        .evaluate_both_values(host, lineage, grounds, remaining)?
                        .number()?;
                }
                let result = match function {
                    Function::Sin => args[0].sin(),
                    Function::Cos => args[0].cos(),
                    Function::Sqrt => {
                        if args[0] < 0.0 {
                            return Err(EvalError::new(
                                EvalFailure::Domain,
                                "sqrt requires a nonnegative number",
                            ));
                        }
                        args[0].sqrt()
                    }
                    Function::Atan2 => args[0].atan2(args[1]),
                    Function::Floor => args[0].floor(),
                    Function::Ceil => args[0].ceil(),
                    Function::Round => args[0].round(),
                    Function::Text => {
                        return Ok(Value::Text(if args[0] == 0.0 {
                            "0".into()
                        } else {
                            args[0].to_string()
                        }))
                    }
                    Function::IdText if args[0] == 0.0 => return Ok(Value::Text(String::new())),
                    Function::IdText => {
                        return Ok(Value::Text(host.identifier(args[0]).map_err(
                            |message| EvalError::new(EvalFailure::Domain, message),
                        )?))
                    }
                };
                Ok(Value::Number(finite(result)?))
            }
        }
    }

    #[inline(never)]
    fn evaluate_extremum_host<H: EvalHost>(
        left: &Expr,
        right: &Expr,
        highest: bool,
        host: &H,
        provenance: &RefCell<Provenance>,
        remaining: &Budget,
    ) -> Result<Value, EvalError> {
        let (a, b) = if !remaining.quiet_conditions || remaining.quiet.get() {
            let a = left
                .evaluate_values_host(host, provenance, remaining)?
                .number()?;
            let b = right
                .evaluate_values_host(host, provenance, remaining)?
                .number()?;
            (a, b)
        } else {
            let left_grounds = RefCell::new(Provenance::default());
            let right_grounds = RefCell::new(Provenance::default());
            let a = left
                .evaluate_values_host(host, &left_grounds, remaining)?
                .number()?;
            let b = right
                .evaluate_values_host(host, &right_grounds, remaining)?
                .number()?;
            let chosen = if if highest { a > b } else { a < b } {
                left_grounds.into_inner()
            } else {
                right_grounds.into_inner()
            };
            read_into(provenance, chosen)?;
            (a, b)
        };
        Ok(Value::Number(if if highest { a > b } else { a < b } {
            a
        } else {
            b
        }))
    }

    /// A call of the standard `min` or `max` under Caveat 2's defaults
    /// (`Node::ChosenCall`), evaluated as the call inside is: each argument,
    /// then the body, so its value and what it charges are the call's. Where
    /// grounds are computed, only what the argument it returns read is kept,
    /// as `evaluate_extremum_host` keeps it; a lineage keeps both.
    #[inline(never)]
    fn evaluate_chosen_host<H: EvalHost>(
        choice: Extremum,
        call: &Expr,
        host: &H,
        provenance: &RefCell<Provenance>,
        remaining: &Budget,
    ) -> Result<Value, EvalError> {
        let (left, right, body) = call.chosen_call()?;
        let (a, b) = if !remaining.quiet_conditions || remaining.quiet.get() {
            let a = left
                .evaluate_values_host(host, provenance, remaining)?
                .number()?;
            let b = right
                .evaluate_values_host(host, provenance, remaining)?
                .number()?;
            (a, b)
        } else {
            let left_grounds = RefCell::new(Provenance::default());
            let right_grounds = RefCell::new(Provenance::default());
            let a = left
                .evaluate_values_host(host, &left_grounds, remaining)?
                .number()?;
            let b = right
                .evaluate_values_host(host, &right_grounds, remaining)?
                .number()?;
            let chosen = if choice.takes_left(a, b) {
                left_grounds.into_inner()
            } else {
                right_grounds.into_inner()
            };
            read_into(provenance, chosen)?;
            (a, b)
        };
        remaining.frames.borrow_mut().push(vec![a, b]);
        let value = body.evaluate_values_host(host, provenance, remaining);
        remaining.frames.borrow_mut().pop();
        debug_assert!(choice.returns(a, b, &value));
        value
    }

    #[allow(clippy::too_many_arguments)]
    #[inline(never)]
    fn evaluate_extremum_both<H: DualEvalHost>(
        left: &Expr,
        right: &Expr,
        highest: bool,
        quiet_grounds: bool,
        host: &H,
        lineage: &mut Provenance,
        grounds: &mut Provenance,
        remaining: &Budget,
    ) -> Result<Value, EvalError> {
        let (a, b) = if quiet_grounds {
            let a = left
                .evaluate_both_values(host, lineage, grounds, remaining)?
                .number()?;
            let b = right
                .evaluate_both_values(host, lineage, grounds, remaining)?
                .number()?;
            (a, b)
        } else {
            let mut left_grounds = Provenance::default();
            let mut right_grounds = Provenance::default();
            let a = left
                .evaluate_both_values(host, lineage, &mut left_grounds, remaining)?
                .number()?;
            let b = right
                .evaluate_both_values(host, lineage, &mut right_grounds, remaining)?
                .number()?;
            let chosen = if if highest { a > b } else { a < b } {
                left_grounds
            } else {
                right_grounds
            };
            keep_both(lineage, grounds, false, Provenance::default(), chosen)?;
            (a, b)
        };
        Ok(Value::Number(if if highest { a > b } else { a < b } {
            a
        } else {
            b
        }))
    }

    /// As `evaluate_chosen_host`, with lineage and grounds in one traversal.
    #[allow(clippy::too_many_arguments)]
    #[inline(never)]
    fn evaluate_chosen_both<H: DualEvalHost>(
        choice: Extremum,
        call: &Expr,
        quiet_grounds: bool,
        host: &H,
        lineage: &mut Provenance,
        grounds: &mut Provenance,
        remaining: &Budget,
    ) -> Result<Value, EvalError> {
        let (left, right, body) = call.chosen_call()?;
        let (a, b) = if quiet_grounds {
            let a = left
                .evaluate_both_values(host, lineage, grounds, remaining)?
                .number()?;
            let b = right
                .evaluate_both_values(host, lineage, grounds, remaining)?
                .number()?;
            (a, b)
        } else {
            let mut left_grounds = Provenance::default();
            let mut right_grounds = Provenance::default();
            let a = left
                .evaluate_both_values(host, lineage, &mut left_grounds, remaining)?
                .number()?;
            let b = right
                .evaluate_both_values(host, lineage, &mut right_grounds, remaining)?
                .number()?;
            let chosen = if choice.takes_left(a, b) {
                left_grounds
            } else {
                right_grounds
            };
            keep_both(lineage, grounds, false, Provenance::default(), chosen)?;
            (a, b)
        };
        remaining.frames.borrow_mut().push(vec![a, b]);
        let value = body.evaluate_both_values(host, lineage, grounds, remaining);
        remaining.frames.borrow_mut().pop();
        debug_assert!(choice.returns(a, b, &value));
        value
    }

    /// The two arguments and the body of the call a `Node::ChosenCall`
    /// marks: `self` is that call.
    fn chosen_call(&self) -> Result<(&Expr, &Expr, &Expr), EvalError> {
        if let Node::ExpandedCall(arguments, body) = &self.node {
            if let [left, right] = arguments.as_slice() {
                return Ok((left, right, body));
            }
        }
        Err("a chosen call marks a call of two arguments".into())
    }
}

/// Statically dispatched expression host that returns both lineage and grounds
/// for each leaf in a single AST traversal.
pub trait DualEvalHost {
    fn number(
        &self,
        name: &str,
        quiet_grounds: bool,
    ) -> Result<Option<(f64, Provenance, Provenance)>, EvalError>;
    fn predicate(
        &self,
        kind: &str,
        name: &str,
        quiet_grounds: bool,
    ) -> Result<(bool, Provenance, Provenance), EvalError>;
    fn at_occurrence(
        &self,
        kind: &str,
        evidence: &str,
        index: f64,
        quiet_grounds: bool,
    ) -> Result<(bool, Provenance, Provenance), EvalError>;
    fn in_basis(
        &self,
        series: &str,
        revision: Option<f64>,
        kind: &str,
        name: &str,
        at: Option<f64>,
        quiet_grounds: bool,
    ) -> Result<(bool, Provenance, Provenance), EvalError>;
    fn qualify(
        &self,
        evidence: &str,
        caveats: &[String],
        quiet_grounds: bool,
    ) -> Result<(Provenance, Provenance), EvalError>;
    fn history(
        &self,
        name: &str,
        query: HistoryRead,
        quiet_grounds: bool,
    ) -> Result<(f64, Provenance, Provenance), EvalError>;
    fn identifier(&self, handle: f64) -> Result<String, String>;
}

fn keep_both(
    lineage: &mut Provenance,
    grounds: &mut Provenance,
    quiet_grounds: bool,
    lin: Provenance,
    gnd: Provenance,
) -> Result<(), EvalError> {
    if !lin.holds_nothing() {
        if lineage.holds_nothing() {
            lin.validate()?;
            *lineage = lin;
        } else {
            lineage.merge(&lin)?;
        }
    }
    if !quiet_grounds && !gnd.holds_nothing() {
        if grounds.holds_nothing() {
            gnd.validate()?;
            *grounds = gnd;
        } else {
            grounds.merge(&gnd)?;
        }
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum TokenKind {
    Number(Number),
    Identifier(String),
    Bool(bool),
    Text(String),
    Plus,
    Minus,
    Star,
    Slash,
    Equal,
    NotEqual,
    Less,
    LessEqual,
    Greater,
    GreaterEqual,
    And,
    Or,
    Not,
    LeftParen,
    RightParen,
    Comma,
}

struct Token {
    kind: TokenKind,
    offset: usize,
}

fn identifier_start(byte: u8) -> bool {
    byte.is_ascii_alphabetic() || byte == b'_'
}

fn identifier_continue(byte: u8) -> bool {
    identifier_start(byte) || byte.is_ascii_digit()
}

fn tokenize(input: &str) -> Result<Vec<Token>, String> {
    if input.len() > MAX_SOURCE_BYTES {
        return Err(format!(
            "expression exceeds source limit {MAX_SOURCE_BYTES} bytes"
        ));
    }
    let bytes = input.as_bytes();
    let mut tokens = Vec::new();
    let mut offset = 0;
    while offset < bytes.len() {
        let byte = bytes[offset];
        if byte.is_ascii_whitespace() {
            offset += 1;
            continue;
        }
        if tokens.len() == MAX_TOKENS {
            return Err(format!("expression exceeds token limit {MAX_TOKENS}"));
        }
        let start = offset;
        let kind = if byte == b'"' {
            offset += 1;
            let mut escaped = false;
            let mut closed = false;
            while offset < bytes.len() {
                let current = bytes[offset];
                offset += 1;
                if escaped {
                    escaped = false;
                } else if current == b'\\' {
                    escaped = true;
                } else if current == b'"' {
                    closed = true;
                    break;
                }
            }
            if !closed {
                return Err(format!("unterminated expression text at byte {start}"));
            }
            let value = crate::parser::quoted(&input[start..offset])?;
            check_text_size(value.len())?;
            TokenKind::Text(value)
        } else if identifier_start(byte) {
            offset += 1;
            while offset < bytes.len() && identifier_continue(bytes[offset]) {
                offset += 1;
            }
            while bytes.get(offset) == Some(&b'.') {
                offset += 1;
                if !bytes.get(offset).copied().is_some_and(identifier_start) {
                    return Err(format!("expected identifier after '.' at byte {offset}"));
                }
                offset += 1;
                while offset < bytes.len() && identifier_continue(bytes[offset]) {
                    offset += 1;
                }
            }
            match &input[start..offset] {
                "and" => TokenKind::And,
                "or" => TokenKind::Or,
                "not" => TokenKind::Not,
                "true" => TokenKind::Bool(true),
                "false" => TokenKind::Bool(false),
                name => TokenKind::Identifier(name.into()),
            }
        } else if byte.is_ascii_digit()
            || (byte == b'.' && bytes.get(offset + 1).is_some_and(u8::is_ascii_digit))
        {
            while offset < bytes.len() && bytes[offset].is_ascii_digit() {
                offset += 1;
            }
            if bytes.get(offset) == Some(&b'.') {
                offset += 1;
                while offset < bytes.len() && bytes[offset].is_ascii_digit() {
                    offset += 1;
                }
            }
            if matches!(bytes.get(offset), Some(b'e' | b'E')) {
                offset += 1;
                if matches!(bytes.get(offset), Some(b'+' | b'-')) {
                    offset += 1;
                }
                let exponent_start = offset;
                while offset < bytes.len() && bytes[offset].is_ascii_digit() {
                    offset += 1;
                }
                if offset == exponent_start {
                    return Err(format!("expected exponent digits at byte {offset}"));
                }
            }
            let literal = &input[start..offset];
            TokenKind::Number(Number::parse(literal).map_err(|_| {
                format!("expression literal must be a finite number at byte {start}: {literal}")
            })?)
        } else {
            offset += 1;
            match byte {
                b'+' => TokenKind::Plus,
                b'-' => TokenKind::Minus,
                b'*' => TokenKind::Star,
                b'/' => TokenKind::Slash,
                b'(' => TokenKind::LeftParen,
                b')' => TokenKind::RightParen,
                b',' => TokenKind::Comma,
                b'=' | b'!' => {
                    if bytes.get(offset) != Some(&b'=') {
                        return Err(format!("expected '=' at byte {offset}"));
                    }
                    offset += 1;
                    if byte == b'=' {
                        TokenKind::Equal
                    } else {
                        TokenKind::NotEqual
                    }
                }
                b'<' | b'>' => {
                    let equal = bytes.get(offset) == Some(&b'=');
                    offset += usize::from(equal);
                    match (byte, equal) {
                        (b'<', false) => TokenKind::Less,
                        (b'<', true) => TokenKind::LessEqual,
                        (_, false) => TokenKind::Greater,
                        (_, true) => TokenKind::GreaterEqual,
                    }
                }
                _ => {
                    return Err(format!(
                        "unexpected character {:?} at byte {start}",
                        input[start..].chars().next().unwrap()
                    ));
                }
            }
        };
        tokens.push(Token {
            kind,
            offset: start,
        });
    }
    Ok(tokens)
}

struct Parser {
    tokens: Vec<Token>,
    cursor: usize,
    end: usize,
    allow_user_functions: bool,
}

impl Parser {
    fn peek(&self) -> Option<&TokenKind> {
        self.tokens.get(self.cursor).map(|token| &token.kind)
    }

    fn take(&mut self) -> Option<TokenKind> {
        let token = self.peek()?.clone();
        self.cursor += 1;
        Some(token)
    }

    fn offset(&self) -> usize {
        self.tokens
            .get(self.cursor)
            .map_or(self.end, |token| token.offset)
    }

    fn expect(&mut self, expected: TokenKind, description: &str) -> Result<(), String> {
        if self.peek() == Some(&expected) {
            self.cursor += 1;
            Ok(())
        } else {
            Err(format!("expected {description} at byte {}", self.offset()))
        }
    }

    fn expression(&mut self, minimum: u8, nesting: usize) -> Result<Expr, String> {
        if nesting > MAX_NESTING {
            return Err(format!("expression exceeds nesting limit {MAX_NESTING}"));
        }
        let offset = self.offset();
        let node = match self.take() {
            Some(TokenKind::Number(number)) => Node::Number(number),
            Some(TokenKind::Bool(value)) => Node::Bool(value),
            Some(TokenKind::Text(value)) => Node::Text(value),
            Some(TokenKind::Identifier(name)) => {
                if self.peek() == Some(&TokenKind::LeftParen) {
                    self.cursor += 1;
                    self.call(name, nesting + 1)?
                } else {
                    Node::Variable(name)
                }
            }
            Some(TokenKind::Plus) => {
                Node::Unary(Unary::Positive, Box::new(self.expression(13, nesting + 1)?))
            }
            Some(TokenKind::Minus) => {
                Node::Unary(Unary::Negative, Box::new(self.expression(13, nesting + 1)?))
            }
            Some(TokenKind::Not) => {
                // `not heat > 10` means `not (heat > 10)`; `and` and `or`
                // retain lower precedence than the negation.
                Node::Unary(Unary::Not, Box::new(self.expression(5, nesting + 1)?))
            }
            Some(TokenKind::LeftParen) => {
                let nested = self.expression(0, nesting + 1)?;
                self.expect(TokenKind::RightParen, "')'")?;
                nested.node
            }
            _ => return Err(format!("expected expression at byte {offset}")),
        };
        let mut left = Expr::new(node)?;
        while let Some((operator, binding)) = self.peek().and_then(binary) {
            if binding < minimum {
                break;
            }
            self.cursor += 1;
            let right = self.expression(binding + 1, nesting)?;
            left = Expr::new(Node::Binary(operator, Box::new(left), Box::new(right)))?;
        }
        Ok(left)
    }

    /// `in_basis(` read, the rest of the form.
    fn in_basis(&mut self, nesting: usize) -> Result<Node, String> {
        let opens = |parser: &Self, word: &str| {
            matches!(parser.peek(), Some(TokenKind::Identifier(found)) if found == word)
                && parser
                    .tokens
                    .get(parser.cursor + 1)
                    .map(|token| &token.kind)
                    == Some(&TokenKind::LeftParen)
        };
        let mut children = Vec::new();
        let revision = opens(self, "revision");
        let series = if revision {
            self.cursor += 2;
            let series = self.graph_identifier("revision series")?;
            self.expect(TokenKind::Comma, "',' after the revision's series")?;
            children.push(self.expression(0, nesting)?);
            self.expect(TokenKind::RightParen, "')' after the revision index")?;
            series
        } else {
            self.graph_identifier("in_basis decision")?
        };
        self.expect(
            TokenKind::Comma,
            "',' before the evidence in_basis asks about",
        )?;
        let (kind, evidence) = if opens(self, "latest") {
            self.cursor += 2;
            let evidence = self.graph_identifier("latest history")?;
            self.expect(TokenKind::RightParen, "')' after history identifier")?;
            (BasisReference::Latest, evidence)
        } else if opens(self, "occurrence") || opens(self, "reading") {
            let word = if opens(self, "reading") {
                "reading"
            } else {
                "occurrence"
            };
            self.cursor += 2;
            let evidence = self.graph_identifier("occurrence evidence")?;
            self.expect(TokenKind::Comma, "',' after the occurrence's evidence")?;
            children.push(self.expression(0, nesting)?);
            self.expect(TokenKind::RightParen, "')' after the occurrence index")?;
            (BasisReference::At(word), evidence)
        } else {
            (
                BasisReference::Named,
                self.graph_identifier("in_basis evidence")?,
            )
        };
        self.expect(TokenKind::RightParen, "')' after in_basis")?;
        Ok(Node::InBasis(
            Box::new(InBasis {
                series,
                revision,
                kind,
                name: evidence,
            }),
            children,
        ))
    }

    /// After `resolved(` or `outcome(`: a series, or `revision(SERIES,
    /// INDEX)`, then the closing parenthesis.
    fn outcome_form(&mut self, name: &str, nesting: usize) -> Result<Node, String> {
        if self.peek() == Some(&TokenKind::Identifier("revision".into()))
            && self.tokens.get(self.cursor + 1).map(|token| &token.kind)
                == Some(&TokenKind::LeftParen)
        {
            self.cursor += 2;
            let series = self.graph_identifier("revision series")?;
            self.expect(TokenKind::Comma, "',' after the revision's series")?;
            let index = self.expression(0, nesting)?;
            self.expect(TokenKind::RightParen, "')' after the revision index")?;
            self.expect(TokenKind::RightParen, "')' after the revision")?;
            return Ok(if name == RESOLVED {
                Node::AtOccurrence(AT_REVISION_RESOLVED.to_string(), series, Box::new(index))
            } else {
                Node::Outcome(series, Some(Box::new(index)))
            });
        }
        let offset = self.offset();
        match (
            self.peek().cloned(),
            self.tokens.get(self.cursor + 1).map(|token| &token.kind),
        ) {
            (Some(TokenKind::Identifier(target)), Some(TokenKind::RightParen))
                if !target.contains('.') =>
            {
                self.cursor += 2;
                Ok(if name == RESOLVED {
                    Node::Predicate(RESOLVED.into(), target)
                } else {
                    Node::Outcome(target, None)
                })
            }
            _ => Err(format!(
                "{name} requires a decision series or revision(SERIES, INDEX) at byte {offset}"
            )),
        }
    }

    fn call(&mut self, name: String, nesting: usize) -> Result<Node, String> {
        if nesting > MAX_NESTING {
            return Err(format!("expression exceeds nesting limit {MAX_NESTING}"));
        }
        // Before linking, an explicit module-local function may shadow this
        // name with its own arity. Defer nonempty calls until that name has
        // been resolved; a remaining global elapsed call still takes no args.
        if name == "elapsed"
            && (!self.allow_user_functions || self.peek() == Some(&TokenKind::RightParen))
        {
            self.expect(TokenKind::RightParen, "')' after elapsed (no arguments)")?;
            return Ok(Node::Elapsed);
        }
        if matches!(name.as_str(), "if" | "require") {
            let condition = self.expression(0, nesting)?;
            self.expect(TokenKind::Comma, "',' after condition")?;
            let value = self.expression(0, nesting)?;
            let node = if name == "if" {
                self.expect(TokenKind::Comma, "',' before alternative")?;
                Node::If(
                    Box::new(condition),
                    Box::new(value),
                    Box::new(self.expression(0, nesting)?),
                )
            } else {
                Node::Require(Box::new(condition), Box::new(value))
            };
            self.expect(TokenKind::RightParen, "')' after conditional expression")?;
            return Ok(node);
        }
        // `only_if(CONDITION, VALUE)`. A 1.x program may define `fn only_if`;
        // its calls become that function's at link (spec/caveat-only-if-0.1.md).
        if name == ONLY_IF {
            let start = self.cursor;
            let parsed = (|| {
                let condition = self.expression(0, nesting)?;
                self.expect(TokenKind::Comma, "',' after the only_if condition")?;
                let value = self.expression(0, nesting)?;
                self.expect(TokenKind::RightParen, "')' after the only_if value")?;
                Ok::<_, String>(Node::OnlyIf(Box::new(condition), Box::new(value)))
            })();
            match parsed {
                Ok(node) => return Ok(node),
                Err(error) if !self.allow_user_functions => return Err(error),
                Err(_) => self.cursor = start,
            }
        }
        // `choose(CONDITION, YES, NO)`, `lowest(A, B)`, `highest(A, B)`. A
        // program that defines `fn choose`, `fn lowest` or `fn highest` keeps
        // its function (spec/caveat-choices-0.1.md).
        if name == CHOOSE {
            let start = self.cursor;
            let parsed = (|| {
                let condition = self.expression(0, nesting)?;
                self.expect(TokenKind::Comma, "',' after the choose condition")?;
                let yes = self.expression(0, nesting)?;
                self.expect(TokenKind::Comma, "',' after the choose true branch")?;
                let no = self.expression(0, nesting)?;
                self.expect(TokenKind::RightParen, "')' after the choose false branch")?;
                Ok::<_, String>(Node::Choose(
                    Box::new(condition),
                    Box::new(yes),
                    Box::new(no),
                ))
            })();
            match parsed {
                Ok(node) => return Ok(node),
                Err(error) if !self.allow_user_functions => return Err(error),
                Err(_) => self.cursor = start,
            }
        }
        if matches!(name.as_str(), LOWEST | HIGHEST) {
            let start = self.cursor;
            let parsed = (|| {
                let left = self.expression(0, nesting)?;
                self.expect(TokenKind::Comma, "',' between arguments")?;
                let right = self.expression(0, nesting)?;
                self.expect(TokenKind::RightParen, "')' after arguments")?;
                Ok::<_, String>(if name == LOWEST {
                    Node::Lowest(Box::new(left), Box::new(right))
                } else {
                    Node::Highest(Box::new(left), Box::new(right))
                })
            })();
            match parsed {
                Ok(node) => return Ok(node),
                Err(error) if !self.allow_user_functions => return Err(error),
                Err(_) => self.cursor = start,
            }
        }
        if name == "qualified" {
            let value = self.expression(0, nesting)?;
            self.expect(TokenKind::Comma, "',' before qualification evidence")?;
            let evidence = self.graph_identifier("qualified evidence")?;
            let mut caveats = Vec::new();
            while self.peek() == Some(&TokenKind::Comma) {
                self.cursor += 1;
                caveats.push(self.graph_identifier("qualified caveat")?);
            }
            self.expect(TokenKind::RightParen, "')' after qualified value")?;
            return Ok(Node::Qualified(Box::new(value), evidence, caveats));
        }
        if matches!(
            name.as_str(),
            "history_count" | "history_at" | "fold_history"
        ) {
            let history = self.graph_identifier("history")?;
            let node = if name == "history_count" {
                Node::HistoryCount(history)
            } else {
                self.expect(TokenKind::Comma, "',' after history")?;
                let value = self.expression(0, nesting)?;
                if name == "history_at" {
                    Node::HistoryAt(history, Box::new(value))
                } else {
                    self.expect(TokenKind::Comma, "',' before source reducer")?;
                    let reducer = self.graph_identifier("source reducer")?;
                    Node::Fold(history, Box::new(value), reducer)
                }
            };
            self.expect(TokenKind::RightParen, "')' after history operation")?;
            return Ok(node);
        }
        // `in_basis(SERIES | revision(SERIES, K), E | latest(NAME) |
        // occurrence(E, N) | reading(STREAM, N))`: whether a revision's
        // grounds hold the evidence. See spec/caveat-in-basis-0.1.md.
        if name == IN_BASIS {
            // A 1.0 program may define `fn in_basis` and call it with any
            // arguments: what does not parse as the form is its call.
            let start = self.cursor;
            match self.in_basis(nesting) {
                Ok(node) => return Ok(node),
                Err(error) if !self.allow_user_functions => return Err(error),
                Err(_) => self.cursor = start,
            }
        }
        // `observed`, `withdrawn` or `carries` of `occurrence(EVIDENCE, INDEX)`:
        // the predicate asked of a held occurrence of renewable evidence. See
        // spec/caveat-earlier-occurrence-0.1.md.
        if matches!(name.as_str(), "observed" | "withdrawn" | "carries")
            && matches!(self.peek(), Some(TokenKind::Identifier(selector)) if selector == "occurrence" || selector == "reading")
            && self.tokens.get(self.cursor + 1).map(|token| &token.kind)
                == Some(&TokenKind::LeftParen)
        {
            self.cursor += 2;
            let evidence = self.graph_identifier("occurrence evidence")?;
            self.expect(TokenKind::Comma, "',' after the occurrence's evidence")?;
            let index = self.expression(0, nesting)?;
            self.expect(TokenKind::RightParen, "')' after the occurrence index")?;
            let kind = if name == "carries" {
                self.expect(TokenKind::Comma, "',' before the carried caveat")?;
                format!("carries:{}", self.graph_identifier("carries caveat")?)
            } else {
                name.clone()
            };
            self.expect(TokenKind::RightParen, "')' after the predicate target")?;
            return Ok(Node::AtOccurrence(kind, evidence, Box::new(index)));
        }
        // `rests_on_withdrawn(revision(SERIES, INDEX))`: whether a revision
        // of a decision series, current or past, rests on withdrawn evidence.
        // See spec/caveat-past-revisions-0.1.md.
        if name == "rests_on_withdrawn"
            && self.peek() == Some(&TokenKind::Identifier("revision".into()))
            && self.tokens.get(self.cursor + 1).map(|token| &token.kind)
                == Some(&TokenKind::LeftParen)
        {
            self.cursor += 2;
            let series = self.graph_identifier("revision series")?;
            self.expect(TokenKind::Comma, "',' after the revision's series")?;
            let index = self.expression(0, nesting)?;
            self.expect(TokenKind::RightParen, "')' after the revision index")?;
            self.expect(TokenKind::RightParen, "')' after the predicate target")?;
            return Ok(Node::AtOccurrence(
                AT_REVISION.to_string(),
                series,
                Box::new(index),
            ));
        }
        // carries(EVIDENCE, CAVEAT): a predicate on the evidence. The caveat
        // travels in the predicate's name. See spec/caveat-renewal-0.1.md.
        if name == "carries" {
            // `carries(latest(NAME), CAVEAT)`: asked of the current reading
            // or occurrence. See spec/caveat-latest-0.1.md.
            if self.peek() == Some(&TokenKind::Identifier("latest".into()))
                && self.tokens.get(self.cursor + 1).map(|token| &token.kind)
                    == Some(&TokenKind::LeftParen)
            {
                self.cursor += 2;
                let target = self.graph_identifier("carries latest name")?;
                self.expect(TokenKind::RightParen, "')' after the latest name")?;
                self.expect(TokenKind::Comma, "',' before the carried caveat")?;
                let caveat = self.graph_identifier("carries caveat")?;
                self.expect(TokenKind::RightParen, "')' after the carried caveat")?;
                return Ok(Node::Predicate(
                    format!("{AT_LATEST}carries:{caveat}"),
                    target,
                ));
            }
            let evidence = self.graph_identifier("carries evidence")?;
            self.expect(TokenKind::Comma, "',' before the carried caveat")?;
            let caveat = self.graph_identifier("carries caveat")?;
            self.expect(TokenKind::RightParen, "')' after the carried caveat")?;
            return Ok(Node::Predicate(format!("carries:{caveat}"), evidence));
        }
        if name == "has_caveat" {
            if self.peek() == Some(&TokenKind::Identifier("latest".into())) {
                return Err(format!(
                    "has_caveat asks about a state; ask carries(latest(NAME), CAVEAT) of a reading at byte {}",
                    self.offset()
                ));
            }
            let state = self.graph_identifier("has_caveat state")?;
            self.expect(TokenKind::Comma, "',' before the state's caveat")?;
            let caveat = self.graph_identifier("has_caveat caveat")?;
            self.expect(TokenKind::RightParen, "')' after the state's caveat")?;
            return Ok(Node::Predicate(format!("has_caveat:{caveat}"), state));
        }
        if name == "latest" {
            let history = self.graph_identifier("latest history")?;
            self.expect(TokenKind::RightParen, "')' after history identifier")?;
            return Ok(Node::Latest(history));
        }
        // `grounds_of(SERIES)`. A program may define `fn grounds_of` and call
        // it with any arguments: what is not the form is its call
        // (spec/caveat-grounds-of-0.1.md).
        if name == GROUNDS_OF {
            let start = self.cursor;
            let form = self
                .graph_identifier("grounds_of series")
                .and_then(|series| {
                    self.expect(TokenKind::RightParen, "')' after the grounds_of series")?;
                    Ok(series)
                });
            match form {
                Ok(series) => return Ok(Node::GroundsOf(series)),
                Err(error) if !self.allow_user_functions => return Err(error),
                Err(_) => self.cursor = start,
            }
        }
        // `withdrawn(latest(STREAM))`: whether the stream's current reading is
        // withdrawn. See spec/caveat-withdrawal-0.1.md.
        if name == "withdrawn" && self.peek() == Some(&TokenKind::Identifier("latest".into())) {
            self.cursor += 1;
            self.expect(TokenKind::LeftParen, "'(' after withdrawn(latest")?;
            let history = self.graph_identifier("withdrawn latest history")?;
            self.expect(TokenKind::RightParen, "')' after the history")?;
            self.expect(TokenKind::RightParen, "')' after the withdrawn target")?;
            return Ok(Node::Predicate("withdrawn_latest".into(), history));
        }
        // `resolved(…)` and `outcome(…)`, of a series or of
        // `revision(SERIES, INDEX)`. A program may define `fn resolved` or `fn
        // outcome` and call it with any arguments: what is not one of these
        // forms is its call (spec/caveat-outcomes-0.1.md).
        if name == RESOLVED || name == OUTCOME {
            let start = self.cursor;
            match self.outcome_form(&name, nesting) {
                Ok(node) => return Ok(node),
                Err(error) if !self.allow_user_functions => return Err(error),
                Err(_) => self.cursor = start,
            }
        }
        // `on_hold(SERIES)`. A 1.0 program may define `fn on_hold` and call it
        // with any arguments: what is not one plain name is its call.
        if name == ON_HOLD {
            if let (Some(TokenKind::Identifier(target)), Some(TokenKind::RightParen)) = (
                self.peek().cloned(),
                self.tokens.get(self.cursor + 1).map(|token| &token.kind),
            ) {
                if !target.contains('.') {
                    self.cursor += 2;
                    return Ok(Node::Predicate(name, target));
                }
            }
            if !self.allow_user_functions {
                return Err(format!(
                    "on_hold requires a decision series at byte {}",
                    self.offset()
                ));
            }
        }
        // `is_set(STATE)`. A 1.x program may define `fn is_set` and call it
        // with any arguments: what is not one plain name is its call
        // (spec/caveat-unset-states-0.1.md).
        if name == IS_SET {
            if let (Some(TokenKind::Identifier(target)), Some(TokenKind::RightParen)) = (
                self.peek().cloned(),
                self.tokens.get(self.cursor + 1).map(|token| &token.kind),
            ) {
                if !target.contains('.') {
                    self.cursor += 2;
                    return Ok(Node::Predicate(name, target));
                }
            }
            if !self.allow_user_functions {
                return Err(format!(
                    "is_set requires a state name at byte {}",
                    self.offset()
                ));
            }
        }
        // `reinstated(EVIDENCE)`. A program may define `fn reinstated` and call
        // it with any arguments: what is not one plain name is its call
        // (spec/caveat-reinstatement-0.1.md).
        if name == REINSTATED {
            if let (Some(TokenKind::Identifier(target)), Some(TokenKind::RightParen)) = (
                self.peek().cloned(),
                self.tokens.get(self.cursor + 1).map(|token| &token.kind),
            ) {
                if !target.contains('.') {
                    self.cursor += 2;
                    return Ok(Node::Predicate(name, target));
                }
            }
            if !self.allow_user_functions {
                return Err(format!(
                    "reinstated requires declared evidence at byte {}",
                    self.offset()
                ));
            }
        }
        if predicate_name(&name) {
            let offset = self.offset();
            let Some(TokenKind::Identifier(target)) = self.take() else {
                return Err(format!(
                    "{name} requires a graph identifier at byte {offset}"
                ));
            };
            if target.contains('.') {
                return Err(format!(
                    "{name} requires a plain graph identifier at byte {offset}"
                ));
            }
            self.expect(TokenKind::RightParen, "')' after predicate target")?;
            return Ok(Node::Predicate(name, target));
        }
        // `carries_any(…)` is read as a call and resolved when source
        // functions are known, since a 1.3 program may define `fn
        // carries_any` (see `Expander::walk`). The strict parser has no
        // source functions, so it resolves it here.
        if name == CARRIES_ANY && !self.allow_user_functions {
            self.allow_user_functions = true;
            let arguments = self.call_arguments(nesting);
            self.allow_user_functions = false;
            let arguments = arguments?;
            self.expect(TokenKind::RightParen, "')' after carries_any's arguments")?;
            return carries_any_form(&arguments);
        }
        let function = Function::named(&name);
        if function.is_none() && (!self.allow_user_functions || !plain_identifier(&name)) {
            return Err(format!("unknown expression function {name}"));
        }
        let mut arguments = Vec::new();
        if self.peek() != Some(&TokenKind::RightParen) {
            loop {
                if function.is_some_and(|function| arguments.len() == function.arity()) {
                    let function = function.unwrap();
                    return Err(format!(
                        "{} requires {} arguments",
                        function.name(),
                        function.arity()
                    ));
                }
                arguments.push(self.expression(0, nesting)?);
                if self.peek() != Some(&TokenKind::Comma) {
                    break;
                }
                self.cursor += 1;
            }
        }
        self.expect(TokenKind::RightParen, "')' after function arguments")?;
        if let Some(function) = function {
            if arguments.len() != function.arity() {
                return Err(format!(
                    "{} requires {} arguments",
                    function.name(),
                    function.arity()
                ));
            }
            Ok(Node::Function(function, arguments))
        } else {
            Ok(Node::UserCall(name, arguments))
        }
    }

    /// Comma-separated expressions up to, not including, a closing `)`.
    fn call_arguments(&mut self, nesting: usize) -> Result<Vec<Expr>, String> {
        let mut arguments = Vec::new();
        if self.peek() != Some(&TokenKind::RightParen) {
            loop {
                arguments.push(self.expression(0, nesting)?);
                if self.peek() != Some(&TokenKind::Comma) {
                    break;
                }
                self.cursor += 1;
            }
        }
        Ok(arguments)
    }

    fn graph_identifier(&mut self, context: &str) -> Result<String, String> {
        let offset = self.offset();
        match self.take() {
            Some(TokenKind::Identifier(name)) if plain_identifier(&name) => Ok(name),
            _ => Err(format!(
                "{context} requires a plain graph identifier at byte {offset}"
            )),
        }
    }
}

fn binary(token: &TokenKind) -> Option<(Binary, u8)> {
    Some(match token {
        TokenKind::Or => (Binary::Or, 1),
        TokenKind::And => (Binary::And, 3),
        TokenKind::Equal => (Binary::Equal, 5),
        TokenKind::NotEqual => (Binary::NotEqual, 5),
        TokenKind::Less => (Binary::Less, 7),
        TokenKind::LessEqual => (Binary::LessEqual, 7),
        TokenKind::Greater => (Binary::Greater, 7),
        TokenKind::GreaterEqual => (Binary::GreaterEqual, 7),
        TokenKind::Plus => (Binary::Add, 9),
        TokenKind::Minus => (Binary::Subtract, 9),
        TokenKind::Star => (Binary::Multiply, 11),
        TokenKind::Slash => (Binary::Divide, 11),
        _ => return None,
    })
}

/// Parse at most 1024 tokens and 64 levels of nesting or AST depth.
/// Numeric names may contain dotted ASCII identifier segments, such as
/// `reef_one.x`; predicate targets are plain graph identifiers.
pub fn parse(input: &str) -> Result<Expr, String> {
    parse_mode(input, false)
}

/// Parse an expression before all source function declarations are known.
/// Call `expand` before ordinary validation or evaluation.
pub fn parse_unresolved(input: &str) -> Result<Expr, String> {
    parse_mode(input, true)
}

/// Whether the tokenizer reads an `or` outside parentheses in `input`: the
/// word, whatever touches it, and not inside quoted text or a longer name.
/// False for text that does not tokenize, which cannot load either way.
pub(crate) fn has_top_level_or(input: &str) -> bool {
    let Ok(tokens) = tokenize(input) else {
        return false;
    };
    let mut depth = 0_i64;
    for token in tokens {
        match token.kind {
            TokenKind::LeftParen => depth += 1,
            TokenKind::RightParen => depth -= 1,
            TokenKind::Or if depth == 0 => return true,
            _ => {}
        }
    }
    false
}

/// Parse a procedure call with the expression tokenizer, keeping nested commas,
/// quoted text and delimiter errors consistent with ordinary expressions.
pub(crate) fn parse_procedure_call(input: &str) -> Result<(String, Vec<Expr>), String> {
    let mut parser = Parser {
        tokens: tokenize(input)?,
        cursor: 0,
        end: input.len(),
        allow_user_functions: true,
    };
    let name = parser.graph_identifier("procedure call")?;
    parser.expect(TokenKind::LeftParen, "'(' after procedure name")?;
    let mut arguments = Vec::new();
    if parser.peek() != Some(&TokenKind::RightParen) {
        loop {
            arguments.push(parser.expression(0, 0)?);
            if parser.peek() != Some(&TokenKind::Comma) {
                break;
            }
            parser.cursor += 1;
        }
    }
    parser.expect(TokenKind::RightParen, "')' after procedure arguments")?;
    if parser.peek().is_some() {
        return Err(format!("unexpected token at byte {}", parser.offset()));
    }
    Ok((name, arguments))
}

fn parse_mode(input: &str, allow_user_functions: bool) -> Result<Expr, String> {
    let mut parser = Parser {
        tokens: tokenize(input)?,
        cursor: 0,
        end: input.len(),
        allow_user_functions,
    };
    let expression = parser.expression(0, 0)?;
    if parser.peek().is_some() {
        return Err(format!("unexpected token at byte {}", parser.offset()));
    }
    Ok(expression)
}

fn plain_identifier(name: &str) -> bool {
    let mut bytes = name.bytes();
    bytes.next().is_some_and(identifier_start)
        && bytes.all(identifier_continue)
        && !matches!(name, "true" | "false" | "and" | "or" | "not")
}

/// The argument a program's own `fn resolved` or `fn outcome` receives for
/// `SERIES` or `revision(SERIES, INDEX)`: the same words, read as ordinary
/// arguments.
fn revision_call(series: &str, index: Option<&Expr>) -> Result<Expr, String> {
    let series = Expr::new(Node::Variable(series.to_string()))?;
    match index {
        None => Ok(series),
        Some(index) => Expr::new(Node::UserCall(
            "revision".into(),
            vec![series, index.clone()],
        )),
    }
}

/// Later forms share spellings with functions older programs may declare.
/// Resolve them the same way during type inference and expansion: inference
/// runs before expansion, so leaving a form there would reject a pure call
/// or infer the intrinsic's result type instead of the authored function's.
fn source_function_call(
    node: &Node,
    functions: &BTreeMap<String, FunctionDef>,
) -> Result<Option<Node>, String> {
    let (name, arguments) = match node {
        Node::Outcome(series, index) if functions.contains_key(OUTCOME) => {
            (OUTCOME, vec![revision_call(series, index.as_deref())?])
        }
        Node::Predicate(name, target)
            if matches!(name.as_str(), RESOLVED | ON_HOLD | IS_SET | REINSTATED)
                && functions.contains_key(name) =>
        {
            (name.as_str(), vec![revision_call(target, None)?])
        }
        Node::AtOccurrence(kind, series, index)
            if kind == AT_REVISION_RESOLVED && functions.contains_key(RESOLVED) =>
        {
            (RESOLVED, vec![revision_call(series, Some(index))?])
        }
        Node::InBasis(basis, children) if functions.contains_key(IN_BASIS) => {
            return basis.as_call(children).map(Some);
        }
        Node::GroundsOf(series) if functions.contains_key(GROUNDS_OF) => {
            (GROUNDS_OF, vec![revision_call(series, None)?])
        }
        Node::Choose(condition, yes, no) if functions.contains_key(CHOOSE) => (
            CHOOSE,
            vec![
                condition.as_ref().clone(),
                yes.as_ref().clone(),
                no.as_ref().clone(),
            ],
        ),
        Node::Lowest(left, right) if functions.contains_key(LOWEST) => {
            (LOWEST, vec![left.as_ref().clone(), right.as_ref().clone()])
        }
        Node::Highest(left, right) if functions.contains_key(HIGHEST) => {
            (HIGHEST, vec![left.as_ref().clone(), right.as_ref().clone()])
        }
        _ => return Ok(None),
    };
    Ok(Some(Node::UserCall(name.into(), arguments)))
}

fn predicate_name(name: &str) -> bool {
    matches!(
        name,
        "observed"
            | "examined"
            | "committed"
            | "reopened"
            | "has_sample"
            | "withdrawn"
            | "rests_on_withdrawn"
            | "permission_withdrawn"
    )
}

fn check_arity(definition: &FunctionDef, supplied: usize) -> Result<(), String> {
    if definition.parameters.len() == supplied {
        Ok(())
    } else {
        Err(format!(
            "source function {} requires {} arguments, found {supplied}",
            definition.name,
            definition.parameters.len()
        ))
    }
}

/// Validate every definition, including unused functions. Functions accept
/// numeric arguments and infer a number, boolean, or text result. They capture
/// no state or graph data and may not recurse. Constants are literals; callers
/// pass named coordinates explicitly as arguments.
pub fn validate_functions(functions: &BTreeMap<String, FunctionDef>) -> Result<(), String> {
    validate_functions_reading(functions).map(|_| ())
}

/// Which releases read every function body as this runtime does (finding
/// D088): the first that reads every form the bodies use, and the last
/// before one that refused a body this runtime reads again.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct FunctionsReading {
    /// `only_if(…)` read as the form, where no release before 1.4.0 could
    /// read it: the program declares no `fn only_if`, or the call of it
    /// would not type-check (`infer_function`).
    pub(crate) first: Release,
    /// A body that calls the program's own function named like a form a
    /// later release added, which that release refused in a body (finding
    /// D084): `in_basis` (1.1.0), `on_hold` (1.2.0), `outcome` and
    /// `resolved` (1.3.0), and `only_if` where it loads only as that call
    /// (1.4.0, finding D093).
    pub(crate) last: Release,
    /// A body, called or not, whose expansion is larger than releases before
    /// 1.5.0 allowed (findings D034, D089). It says only that no release
    /// before rc.12 loads the program; it does not narrow `first`, so a
    /// bundle reads as it did before (finding D089, review of PR #559).
    pub(crate) exceeds_pre_d034: bool,
}

/// Validate every definition as `validate_functions` does, and say which
/// releases read every body as this runtime does (`FunctionsReading`).
pub(crate) fn validate_functions_reading(
    functions: &BTreeMap<String, FunctionDef>,
) -> Result<FunctionsReading, String> {
    if functions.len() > MAX_REGISTRY_FUNCTIONS {
        return Err(format!("source exceeds function limit {MAX_FUNCTIONS}"));
    }
    for (name, definition) in functions {
        if name != &definition.name || !plain_identifier(name) {
            return Err(format!("invalid source function name {}", definition.name));
        }
        if Function::named(name).is_some()
            || predicate_name(name)
            || matches!(
                name.as_str(),
                "qualified"
                    | "elapsed"
                    | "has_caveat"
                    | "if"
                    | "require"
                    | "latest"
                    | "history_count"
                    | "history_at"
                    | "fold_history"
            )
        {
            return Err(format!(
                "source function {name} shadows an intrinsic or predicate"
            ));
        }
        let mut parameters = HashSet::default();
        for parameter in &definition.parameters {
            if !plain_identifier(parameter) {
                return Err(format!(
                    "invalid parameter {parameter} in source function {name}"
                ));
            }
            if !parameters.insert(parameter.clone()) {
                return Err(format!(
                    "duplicate parameter {parameter} in source function {name}"
                ));
            }
        }
    }
    let mut result_types = BTreeMap::new();
    let mut active = HashSet::default();
    let mut reading = FunctionsReading {
        first: Release::Before1_1,
        last: Release::Later,
        exceeds_pre_d034: false,
    };
    for name in functions.keys() {
        infer_function(
            name,
            functions,
            &mut result_types,
            &mut active,
            &mut reading,
        )?;
    }
    // Check expansion limits for unused definitions as well. Each body is
    // checked separately, so a large unused macro cannot escape validation.
    for (name, definition) in functions {
        let expanded = expand(&definition.body, functions)
            .map_err(|error| format!("source function {name}: {error}"))?;
        reading.first = reading.first.max(expanded.first_release());
        reading.exceeds_pre_d034 |= expanded.exceeds_pre_d034_expansion();
    }
    Ok(reading)
}

/// The last release that read a function body's call of the program's own
/// function named like this form (finding D084): from the release that added
/// the form, a body was read with the form, which a function may not ask.
/// `grounds_of` and `is_set` came after 1.4.1, so every release called the
/// function.
fn last_calling(node: &Node) -> Release {
    match node {
        Node::InBasis(..) => Release::Before1_1,
        Node::Predicate(name, _) if name == ON_HOLD => Release::V1_1,
        Node::Outcome(..) => Release::V1_2,
        Node::Predicate(name, _) if name == RESOLVED => Release::V1_2,
        Node::AtOccurrence(kind, _, _) if kind == AT_REVISION_RESOLVED => Release::V1_2,
        _ => Release::Later,
    }
}

fn collect_calls(
    expression: &Expr,
    functions: &BTreeMap<String, FunctionDef>,
    calls: &mut Vec<String>,
    last: &mut Release,
) -> Result<(), String> {
    if let Some(call) = source_function_call(&expression.node, functions)? {
        *last = (*last).min(last_calling(&expression.node));
        return collect_calls(&Expr::new(call)?, functions, calls, last);
    }
    match &expression.node {
        Node::Unary(_, child)
        | Node::Qualified(child, _, _)
        | Node::HistoryAt(_, child)
        | Node::AtOccurrence(_, _, child) => collect_calls(child, functions, calls, last)?,
        Node::InBasis(_, children) => {
            for child in children {
                collect_calls(child, functions, calls, last)?;
            }
        }
        Node::Fold(_, initial, reducer) => {
            calls.push(reducer.clone());
            collect_calls(initial, functions, calls, last)?;
        }
        Node::ExpandedFold(_, initial, body) => {
            collect_calls(initial, functions, calls, last)?;
            collect_calls(body, functions, calls, last)?;
        }
        Node::Binary(_, left, right) => {
            collect_calls(left, functions, calls, last)?;
            collect_calls(right, functions, calls, last)?;
        }
        Node::Require(condition, value)
        | Node::OnlyIf(condition, value)
        | Node::Lowest(condition, value)
        | Node::Highest(condition, value) => {
            collect_calls(condition, functions, calls, last)?;
            collect_calls(value, functions, calls, last)?;
        }
        Node::If(condition, yes, no) | Node::Choose(condition, yes, no) => {
            collect_calls(condition, functions, calls, last)?;
            collect_calls(yes, functions, calls, last)?;
            collect_calls(no, functions, calls, last)?;
        }
        Node::Function(_, arguments) | Node::UserCall(_, arguments) => {
            if let Node::UserCall(name, _) = &expression.node {
                calls.push(name.clone());
            }
            for argument in arguments {
                collect_calls(argument, functions, calls, last)?;
            }
        }
        Node::ExpandedCall(arguments, body) => {
            for argument in arguments {
                collect_calls(argument, functions, calls, last)?;
            }
            collect_calls(body, functions, calls, last)?;
        }
        Node::ChosenCall(_, call) => collect_calls(call, functions, calls, last)?,
        _ => {}
    }
    Ok(())
}

/// `reading` gains what the body says about the releases that read it as
/// this runtime does (`FunctionsReading`).
fn infer_function(
    name: &str,
    functions: &BTreeMap<String, FunctionDef>,
    result_types: &mut BTreeMap<String, ValueType>,
    active: &mut HashSet<String>,
    reading: &mut FunctionsReading,
) -> Result<ValueType, String> {
    if active.contains(name) {
        return Err(format!("recursive source function cycle involving {name}"));
    }
    if let Some(kind) = result_types.get(name) {
        return Ok(*kind);
    }
    let definition = functions
        .get(name)
        .ok_or_else(|| format!("unknown source function {name}"))?;
    active.insert(name.into());
    let mut calls = Vec::new();
    collect_calls(&definition.body, functions, &mut calls, &mut reading.last)?;
    for callee in calls {
        if callee == CARRIES_ANY && !functions.contains_key(CARRIES_ANY) {
            return Err("pure source functions cannot query graph predicates".into());
        }
        infer_function(&callee, functions, result_types, active, reading)?;
    }
    let parameters = definition.parameters.iter().cloned().collect();
    let no_capture = |kind: &str, _: &str| {
        Err(if kind == "runtime_clock" {
            "pure source functions cannot capture the runtime clock"
        } else {
            "pure source functions cannot query graph predicates"
        }
        .into())
    };
    let kind = definition
        .body
        .validate_calls(
            &parameters,
            &no_capture,
            &|called, arity| {
                let callee = functions
                    .get(called)
                    .ok_or_else(|| format!("unknown source function {called}"))?;
                check_arity(callee, arity)?;
                result_types
                    .get(called)
                    .copied()
                    .ok_or_else(|| format!("source function {called} has no inferred result type"))
            },
            Some(functions),
        )
        .inspect(|_| {
            // Read as the form, `only_if(…)` came in 1.4.0. A release before
            // it read it as a call of the program's own `fn only_if`, so it
            // loaded the body only where that call type-checks too.
            if definition.body.writes_only_if()
                && (!functions.contains_key(ONLY_IF)
                    || expand(&definition.body, functions)
                        .and_then(|expanded| expanded.validate(&parameters, &no_capture))
                        .is_err())
            {
                reading.first = reading.first.max(Release::V1_4);
            }
        })
        .or_else(|original| {
            if !functions.contains_key(ONLY_IF) {
                return Err(original);
            }
            // Before 1.4, `only_if` was an ordinary source function name.
            // Its numeric calls can fail inference as the later intrinsic.
            // Validate the actual expansion only after that failure: a 1.4
            // program may have an unused body which infers as the intrinsic
            // but would not type-check as a call of its own `fn only_if`.
            // Successful legacy inference must keep accepting that body.
            // Expansion still checks cycles, arity, captures and limits;
            // validation checks every argument and branch, even unused ones.
            // 1.4.0 and 1.4.1 refused such a body (finding D093).
            let kind = expand(&definition.body, functions)
                .and_then(|expanded| expanded.validate(&parameters, &no_capture))
                .map_err(|_| original)?;
            reading.last = reading.last.min(Release::V1_3);
            Ok(kind)
        })
        .map_err(|error| format!("source function {name}: {error}"))?;
    active.remove(name);
    result_types.insert(name.into(), kind);
    Ok(kind)
}

struct Expander<'a> {
    functions: &'a BTreeMap<String, FunctionDef>,
    /// Named expressions over state and the graph, inlined where their name
    /// is read. See spec/caveat-define-0.1.md.
    defines: &'a BTreeMap<String, Expr>,
    active: Vec<String>,
    remaining: usize,
    /// The next call walked is a fold applying its reducer, not a call the
    /// program wrote: it is never read as a choice (`FunctionDef::choice`).
    applying: bool,
}

impl Expander<'_> {
    fn build(&mut self, node: Node) -> Result<Expr, String> {
        if self.remaining == 0 {
            return Err(format!(
                "expression exceeds expansion limit {MAX_EXPANDED_NODES} nodes"
            ));
        }
        self.remaining -= 1;
        Expr::new(node)
    }

    fn walk(
        &mut self,
        expression: &Expr,
        parameters: Option<&BTreeMap<String, usize>>,
    ) -> Result<Expr, String> {
        if let Some(call) = source_function_call(&expression.node, self.functions)? {
            return self.walk(&Expr::new(call)?, parameters);
        }
        let node = match &expression.node {
            Node::Outcome(series, index) => {
                if parameters.is_some() {
                    return Err("pure source functions cannot capture numeric history".into());
                }
                Node::Outcome(
                    series.clone(),
                    match index {
                        Some(index) => Some(Box::new(self.walk(index, None)?)),
                        None => None,
                    },
                )
            }
            Node::Number(number) => Node::Number(*number),
            Node::Threshold(name, number) => Node::Threshold(name.clone(), *number),
            Node::Elapsed => {
                if parameters.is_some() {
                    return Err("pure source functions cannot capture the runtime clock".into());
                }
                Node::Elapsed
            }
            Node::Bool(value) => Node::Bool(*value),
            Node::Text(value) => Node::Text(value.clone()),
            Node::Argument(index) => Node::Argument(*index),
            Node::Variable(name) => {
                if let Some(parameters) = parameters {
                    let index = parameters
                        .get(name)
                        .ok_or_else(|| format!("pure source function cannot capture {name}"))?;
                    // The argument is expanded once, in its caller's scope,
                    // and held by the call; the body reads it by position.
                    Node::Argument(*index)
                } else {
                    if let Some(body) = self.defines.get(name) {
                        if self.active.contains(name) {
                            return Err(format!("define {name} refers to itself"));
                        }
                        self.active.push(name.clone());
                        let expanded = self.walk(body, None);
                        self.active.pop();
                        return expanded.map_err(|error| format!("define {name}: {error}"));
                    }
                    Node::Variable(name.clone())
                }
            }
            Node::Predicate(name, target) => {
                if parameters.is_some() {
                    return Err("pure source functions cannot query graph predicates".into());
                }
                Node::Predicate(name.clone(), target.clone())
            }
            Node::HistoryCount(name) => {
                if parameters.is_some() {
                    return Err("pure source functions cannot capture numeric history".into());
                }
                Node::HistoryCount(name.clone())
            }
            Node::HistoryAt(name, index) => {
                if parameters.is_some() {
                    return Err("pure source functions cannot capture numeric history".into());
                }
                Node::HistoryAt(name.clone(), Box::new(self.walk(index, None)?))
            }
            Node::AtOccurrence(kind, evidence, index) => {
                if parameters.is_some() {
                    return Err("pure source functions cannot query graph predicates".into());
                }
                Node::AtOccurrence(
                    kind.clone(),
                    evidence.clone(),
                    Box::new(self.walk(index, None)?),
                )
            }
            Node::InBasis(basis, children) => {
                if parameters.is_some() {
                    return Err("pure source functions cannot query graph predicates".into());
                }
                Node::InBasis(
                    basis.clone(),
                    children
                        .iter()
                        .map(|child| self.walk(child, None))
                        .collect::<Result<_, _>>()?,
                )
            }
            Node::Fold(name, initial, reducer) => {
                if parameters.is_some() {
                    return Err("pure source functions cannot capture numeric history".into());
                }
                let initial = self.walk(initial, None)?;
                let call = Expr::new(Node::UserCall(
                    reducer.clone(),
                    vec![
                        Expr::new(Node::Variable(FOLD_ACC.into()))?,
                        Expr::new(Node::Variable(FOLD_VALUE.into()))?,
                    ],
                ))?;
                self.applying = true;
                let body = self.walk(&call, None);
                self.applying = false;
                Node::ExpandedFold(name.clone(), Box::new(initial), Box::new(body?))
            }
            Node::ExpandedFold(name, initial, body) => {
                if parameters.is_some() {
                    return Err("pure source functions cannot capture numeric history".into());
                }
                Node::ExpandedFold(
                    name.clone(),
                    Box::new(self.walk(initial, None)?),
                    Box::new(self.walk(body, None)?),
                )
            }
            Node::Latest(name) => {
                if parameters.is_some() {
                    return Err("pure source functions cannot capture numeric history".into());
                }
                Node::Latest(name.clone())
            }
            Node::GroundsOf(name) => {
                if parameters.is_some() {
                    return Err("pure source functions cannot capture numeric history".into());
                }
                Node::GroundsOf(name.clone())
            }
            Node::Qualified(value, evidence, caveats) => {
                if parameters.is_some() {
                    return Err(
                        "pure source functions cannot capture evidence in qualified values".into(),
                    );
                }
                Node::Qualified(
                    Box::new(self.walk(value, parameters)?),
                    evidence.clone(),
                    caveats.clone(),
                )
            }
            Node::Unary(operator, child) => {
                Node::Unary(*operator, Box::new(self.walk(child, parameters)?))
            }
            Node::Binary(operator, left, right) => Node::Binary(
                *operator,
                Box::new(self.walk(left, parameters)?),
                Box::new(self.walk(right, parameters)?),
            ),
            Node::Require(condition, value) => Node::Require(
                Box::new(self.walk(condition, parameters)?),
                Box::new(self.walk(value, parameters)?),
            ),
            // A program may define `fn only_if`; its calls keep their meaning
            // (spec/caveat-only-if-0.1.md). Keep this expansion-only: older
            // releases validate unused bodies as the intrinsic, so resolving
            // it during inference would refuse programs they loaded.
            Node::OnlyIf(condition, value) if self.functions.contains_key(ONLY_IF) => {
                let call = Node::UserCall(
                    ONLY_IF.into(),
                    vec![condition.as_ref().clone(), value.as_ref().clone()],
                );
                return self.walk(&Expr::new(call)?, parameters);
            }
            Node::OnlyIf(condition, value) => Node::OnlyIf(
                Box::new(self.walk(condition, parameters)?),
                Box::new(self.walk(value, parameters)?),
            ),
            Node::Choose(condition, yes, no) => Node::Choose(
                Box::new(self.walk(condition, parameters)?),
                Box::new(self.walk(yes, parameters)?),
                Box::new(self.walk(no, parameters)?),
            ),
            Node::Lowest(left, right) => Node::Lowest(
                Box::new(self.walk(left, parameters)?),
                Box::new(self.walk(right, parameters)?),
            ),
            Node::Highest(left, right) => Node::Highest(
                Box::new(self.walk(left, parameters)?),
                Box::new(self.walk(right, parameters)?),
            ),
            Node::If(condition, yes, no) => Node::If(
                Box::new(self.walk(condition, parameters)?),
                Box::new(self.walk(yes, parameters)?),
                Box::new(self.walk(no, parameters)?),
            ),
            Node::Function(function, arguments) => Node::Function(
                *function,
                arguments
                    .iter()
                    .map(|argument| self.walk(argument, parameters))
                    .collect::<Result<_, _>>()?,
            ),
            Node::ExpandedCall(arguments, body) => Node::ExpandedCall(
                arguments
                    .iter()
                    .map(|argument| self.walk(argument, parameters))
                    .collect::<Result<_, _>>()?,
                Box::new(self.walk(body, parameters)?),
            ),
            // Already read as a choice. The mark stays on the call and is no
            // node of the expansion.
            Node::ChosenCall(choice, call) => {
                return Expr::new(Node::ChosenCall(
                    *choice,
                    Box::new(self.walk(call, parameters)?),
                ));
            }
            // `carries_any(…)` is the predicate unless the program defines a
            // source function of that name, whose calls keep their 1.3
            // meaning (docs/COMPATIBILITY.md).
            Node::UserCall(name, arguments)
                if name == CARRIES_ANY && !self.functions.contains_key(CARRIES_ANY) =>
            {
                if parameters.is_some() {
                    return Err("pure source functions cannot query graph predicates".into());
                }
                return self.walk(&Expr::new(carries_any_form(arguments)?)?, parameters);
            }
            Node::UserCall(name, arguments) => {
                if name == "elapsed" {
                    return Err("elapsed() requires no arguments".into());
                }
                let applied = std::mem::take(&mut self.applying);
                let functions = self.functions;
                let definition = functions
                    .get(name)
                    .ok_or_else(|| format!("unknown source function {name}"))?;
                check_arity(definition, arguments.len())?;
                if self.active.contains(name) {
                    return Err(format!("recursive source function cycle involving {name}"));
                }
                if self.active.len() >= MAX_NESTING {
                    return Err(format!(
                        "source function expansion exceeds nesting limit {MAX_NESTING}"
                    ));
                }
                // Expand call arguments before entering the callee: f(f(x))
                // is ordinary composition, not recursive function definition.
                let arguments = arguments
                    .iter()
                    .map(|argument| self.walk(argument, parameters))
                    .collect::<Result<Vec<_>, _>>()?;
                let bindings = definition
                    .parameters
                    .iter()
                    .cloned()
                    .zip(0..arguments.len())
                    .collect();
                self.active.push(name.clone());
                let body = self.walk(&definition.body, Some(&bindings));
                self.active.pop();
                let call = Node::ExpandedCall(arguments, Box::new(body?));
                // Under Caveat 2's defaults a call of the standard `min` or
                // `max` that the program writes outside a function body
                // rests on the argument it returns (`FunctionDef::choice`):
                // there the operands can read evidence, so there is a choice
                // of grounds to make. The call is built as ever and only
                // marked, and the mark is no node of the expansion, so the
                // expansion limit falls where it does under Caveat 1's.
                let choice = definition.choice.filter(|_| {
                    parameters.is_none() && !applied && definition.parameters.len() == 2
                });
                if let Some(choice) = choice {
                    CHOICE_READ.set(true);
                    return Expr::new(Node::ChosenCall(choice, Box::new(self.build(call)?)));
                }
                call
            }
        };
        self.build(node)
    }
}

/// Expand pure source calls into a bounded, closed expression before the host
/// supplies state types. Call `validate_functions` once for the registry first;
/// expansion also checks used calls for arity, captures, cycles and limits.
pub fn expand(
    expression: &Expr,
    functions: &BTreeMap<String, FunctionDef>,
) -> Result<Expr, String> {
    expand_with(expression, functions, &BTreeMap::new())
}

/// `expand`, also inlining named `define` expressions wherever they are read.
pub fn expand_with(
    expression: &Expr,
    functions: &BTreeMap<String, FunctionDef>,
    defines: &BTreeMap<String, Expr>,
) -> Result<Expr, String> {
    if functions.len() > MAX_REGISTRY_FUNCTIONS {
        return Err(format!("source exceeds function limit {MAX_FUNCTIONS}"));
    }
    Expander {
        functions,
        defines,
        active: Vec::new(),
        remaining: MAX_EXPANDED_NODES,
        applying: false,
    }
    .walk(expression, None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    // Tests exercising the standard library expand its actual Caveat source.
    // The public strict parser intentionally recognizes primitives only.
    fn parse(input: &str) -> Result<Expr, String> {
        expand(
            &parse_unresolved(input)?,
            &crate::reactive::prelude_functions()?,
        )
    }

    fn eval(input: &str) -> Result<Value, String> {
        parse(input)?.evaluate(&|_| None, &|_, _| Err("unexpected predicate".into()))
    }

    fn definitions(items: &[(&str, &[&str], &str)]) -> BTreeMap<String, FunctionDef> {
        items
            .iter()
            .map(|(name, parameters, body)| {
                (
                    (*name).into(),
                    FunctionDef {
                        name: (*name).into(),
                        parameters: parameters
                            .iter()
                            .map(|parameter| (*parameter).into())
                            .collect(),
                        body: parse_unresolved(body).unwrap(),
                        choice: None,
                    },
                )
            })
            .collect()
    }

    fn provenance(evidence: &[&str], caveats: &[&str]) -> Provenance {
        Provenance::from_names(
            evidence.iter().map(|name| (*name).to_string()),
            caveats.iter().map(|name| (*name).to_string()),
        )
        .unwrap()
    }

    #[test]
    fn history_reads_use_explicit_typed_hooks_and_exact_identifier_arity() {
        let expression = parse("has_sample(readings) and latest(course) > 0").unwrap();
        let calls = RefCell::new(Vec::new());
        assert_eq!(
            expression.validate(&HashSet::default(), &|kind, name| {
                calls
                    .borrow_mut()
                    .push((kind.to_string(), name.to_string()));
                Ok(())
            }),
            Ok(ValueType::Bool)
        );
        assert_eq!(
            *calls.borrow(),
            vec![
                ("has_sample".into(), "readings".into()),
                ("numeric_history".into(), "course".into()),
            ]
        );
        assert!(expression
            .validate(&HashSet::default(), &|kind, _| {
                if kind == "has_sample" {
                    Err("expected reading stream".into())
                } else {
                    Ok(())
                }
            })
            .is_err());
        assert!(parse("latest(readings)")
            .unwrap()
            .validate(&HashSet::default(), &|_, _| Err(
                "unknown numeric history".into()
            ))
            .is_err());
        assert!(parse("readings")
            .unwrap()
            .validate(&HashSet::default(), &|_, _| Ok(()))
            .is_err());
        for source in [
            "latest()",
            "latest(1)",
            "latest(a, b)",
            "latest(a.x)",
            "latest(a + b)",
            "has_sample()",
            "has_sample(a, b)",
            "has_sample(a.x)",
        ] {
            assert!(super::parse(source).is_err(), "{source}");
        }
    }

    #[test]
    fn latest_reads_merge_immutable_occurrence_dependencies_and_never_read_numeric_aliases() {
        let expression = parse("latest(readings) + latest(course)").unwrap();
        let current = Cell::new(1);
        let read = |name: &str| {
            let occurrence = format!("{name}#{}", current.get());
            Tracked::new(
                2.0,
                Provenance::from_names([occurrence], ["uncertainty".into()])?,
            )
            .map_err(String::from)
        };
        let first = expression
            .evaluate_tracked_with_history(
                &|_| Err("latest must not use numeric variable callbacks".into()),
                &|_, _| Ok(Tracked::plain(false)),
                &|_, _| Ok(Provenance::default()),
                &read,
            )
            .unwrap();
        current.set(2);
        let second = expression
            .evaluate_tracked_with_history(
                &|_| Err("latest must not use numeric variable callbacks".into()),
                &|_, _| Ok(Tracked::plain(false)),
                &|_, _| Ok(Provenance::default()),
                &read,
            )
            .unwrap();
        assert_eq!(first.value, Value::Number(4.0));
        assert_eq!(
            first.provenance,
            provenance(&["course#1", "readings#1"], &["uncertainty"])
        );
        assert_eq!(
            second.provenance,
            provenance(&["course#2", "readings#2"], &["uncertainty"])
        );
        let qualified = parse("qualified(latest(readings), template)")
            .unwrap()
            .evaluate_tracked_with_history(
                &|_| Ok(None),
                &|_, _| Ok(Tracked::plain(false)),
                &|evidence, _| Ok(provenance(&[evidence], &["explicit"])),
                &read,
            )
            .unwrap();
        assert_eq!(
            qualified.provenance,
            provenance(&["readings#2", "template"], &["uncertainty", "explicit"])
        );
    }

    #[test]
    fn guarded_absent_history_reads_short_circuit_without_fabricating_samples() {
        let history_reads = Cell::new(0);
        let expression = parse("if(has_sample(readings), latest(readings), 0)").unwrap();
        let result = expression
            .evaluate_tracked_with_history(
                &|_| Ok(None),
                &|kind, name| {
                    assert_eq!((kind, name), ("has_sample", "readings"));
                    Ok(Tracked::plain(false))
                },
                &|_, _| Ok(Provenance::default()),
                &|_| {
                    history_reads.set(history_reads.get() + 1);
                    Err("history has no reached occurrence".into())
                },
            )
            .unwrap();
        assert_eq!(result.value, Value::Number(0.0));
        assert!(result.provenance.is_empty());
        assert_eq!(history_reads.get(), 0);
        let unguarded = parse("latest(readings)").unwrap();
        assert_eq!(
            unguarded.evaluate_tracked_with_history(
                &|_| Ok(None),
                &|_, _| Ok(Tracked::plain(false)),
                &|_, _| Ok(Provenance::default()),
                &|_| Err("history has no reached occurrence".into()),
            ),
            Err("history has no reached occurrence".into())
        );
        assert!(unguarded
            .evaluate_tracked(
                &|_| Ok(None),
                &|_, _| Ok(Tracked::plain(false)),
                &|_, _| Ok(Provenance::default())
            )
            .unwrap_err()
            .contains("history-aware evaluation host"));
        assert!(unguarded
            .evaluate(&|_| None, &|_, _| Ok(false))
            .unwrap_err()
            .contains("history-aware evaluation host"));
        assert_eq!(
            eval("if(false, latest(readings), 1)"),
            Ok(Value::Number(1.0))
        );
    }

    #[test]
    fn history_values_are_eager_function_arguments_but_cannot_be_captured() {
        let functions = definitions(&[("ignore", &["x"], "0")]);
        let expression = expand(
            &parse_unresolved("ignore(latest(readings))").unwrap(),
            &functions,
        )
        .unwrap();
        let result = expression
            .evaluate_tracked_with_history(
                &|_| Ok(None),
                &|_, _| Ok(Tracked::plain(false)),
                &|_, _| Ok(Provenance::default()),
                &|_| {
                    Tracked::new(3.0, provenance(&["readings#2"], &["risk"])).map_err(String::from)
                },
            )
            .unwrap();
        assert_eq!(result.value, Value::Number(0.0));
        assert_eq!(result.provenance, provenance(&["readings#2"], &["risk"]));
        assert!(expression
            .evaluate_tracked_with_history(
                &|_| Ok(None),
                &|_, _| Ok(Tracked::plain(false)),
                &|_, _| Ok(Provenance::default()),
                &|_| Err("history has no reached occurrence".into()),
            )
            .is_err());
        for body in ["latest(readings) + x", "has_sample(readings)"] {
            assert!(
                validate_functions(&definitions(&[("capture", &["x"], body)])).is_err(),
                "{body}"
            );
        }
        let capture = definitions(&[("capture", &["x"], "latest(readings)")]);
        assert!(expand(&parse_unresolved("capture(1)").unwrap(), &capture)
            .unwrap_err()
            .contains("cannot capture numeric history"));
        for name in ["latest", "has_sample"] {
            assert!(validate_functions(&definitions(&[(name, &["x"], "x")]))
                .unwrap_err()
                .contains("shadows"));
        }
    }

    #[test]
    fn history_callback_values_obey_finite_and_provenance_bounds() {
        let expression = parse("latest(readings)").unwrap();
        for value in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            assert!(expression
                .evaluate_tracked_with_history(
                    &|_| Ok(None),
                    &|_, _| Ok(Tracked::plain(false)),
                    &|_, _| Ok(Provenance::default()),
                    &|_| Ok(Tracked::plain(value)),
                )
                .unwrap_err()
                .contains("non-finite"));
        }
        let invalid = Provenance {
            evidence: (0..=MAX_PROVENANCE_IDENTIFIERS)
                .map(|index| format!("e{index}"))
                .collect(),
            caveats: NameSet::default(),
            ..Provenance::default()
        };
        assert!(expression
            .evaluate_tracked_with_history(
                &|_| Ok(None),
                &|_, _| Ok(Tracked::plain(false)),
                &|_, _| Ok(Provenance::default()),
                &|_| Ok(Tracked {
                    value: 1.0,
                    provenance: invalid.clone()
                }),
            )
            .unwrap_err()
            .contains("identifiers"));
    }

    #[test]
    fn text_literals_concatenation_and_numeric_conversion_are_typed() {
        assert_eq!(
            eval(r#""a  b" + "\n\t\"\\é""#),
            Ok(Value::Text("a  b\n\t\"\\é".into()))
        );
        assert_eq!(eval(r#""same" == "same""#), Ok(Value::Bool(true)));
        assert_eq!(eval(r#""left" != "right""#), Ok(Value::Bool(true)));
        assert_eq!(eval("text(-0)"), Ok(Value::Text("0".into())));
        assert_eq!(eval("text(1.25)"), Ok(Value::Text("1.25".into())));
        assert_eq!(eval("text(1e12)"), Ok(Value::Text("1000000000000".into())));
        assert_eq!(eval("floor(-1.2)"), Ok(Value::Number(-2.0)));
        assert_eq!(eval("ceil(-1.2)"), Ok(Value::Number(-1.0)));
        assert_eq!(eval("round(2.5)"), Ok(Value::Number(3.0)));
        assert_eq!(eval("round(-2.5)"), Ok(Value::Number(-3.0)));
        for source in [
            r#""1" + 2"#,
            r#"1 + "2""#,
            r#""1" - "2""#,
            r#""a" < "b""#,
            "text(true)",
            r#"floor("1")"#,
            r#""a" == 1"#,
        ] {
            let expression = parse(source).unwrap();
            assert!(
                expression
                    .validate(&HashSet::default(), &|_, _| Ok(()))
                    .is_err(),
                "{source}"
            );
            assert!(
                expression.evaluate(&|_| None, &|_, _| Ok(false)).is_err(),
                "{source}"
            );
        }
        for source in [r#""unterminated"#, r#""bad\q""#, r#""trailing\"#] {
            assert!(super::parse(source).is_err(), "{source}");
        }
    }

    #[test]
    fn if_and_require_are_lazy_with_static_branch_types() {
        assert_eq!(eval("if(true, 7, 1 / 0)"), Ok(Value::Number(7.0)));
        assert_eq!(eval("if(false, 1 / 0, 9)"), Ok(Value::Number(9.0)));
        assert_eq!(
            eval(r#"if(false, "first", "second")"#),
            Ok(Value::Text("second".into()))
        );
        assert_eq!(eval("if(true, false, true)"), Ok(Value::Bool(false)));
        assert_eq!(
            eval(r#"require(true, "ready")"#),
            Ok(Value::Text("ready".into()))
        );
        assert_eq!(eval("require(true, false)"), Ok(Value::Bool(false)));
        let calls = Cell::new(0);
        let result = parse("require(false, missing)").unwrap().evaluate(
            &|_| {
                calls.set(calls.get() + 1);
                None
            },
            &|_, _| Ok(false),
        );
        assert!(result.unwrap_err().contains("requirement failed"));
        assert_eq!(calls.get(), 0);
        for source in ["if(1, 2, 3)", r#"if(true, 1, "two")"#, "require(1, 2)"] {
            assert!(
                parse(source)
                    .unwrap()
                    .validate(&HashSet::default(), &|_, _| Ok(()))
                    .is_err(),
                "{source}"
            );
        }
        for source in [
            "if(true, 1)",
            "if(true, 1, 2, 3)",
            "require(true)",
            "require(true, 1, 2)",
        ] {
            assert!(super::parse(source).is_err(), "{source}");
        }
    }

    #[test]
    fn lazy_text_results_keep_condition_and_selected_branch_provenance() {
        for source in [
            "if(qualified(flag, condition, caution) > 0, text(qualified(value, selected, risk)), text(qualified(missing, skipped)))",
            "require(qualified(flag, condition, caution) > 0, text(qualified(value, selected, risk)))",
        ] {
            let result = parse(source).unwrap().evaluate_tracked(&|name| match name {
                "flag" => Ok(Some(Tracked::plain(1.0))),
                "value" => Ok(Some(Tracked::plain(7.0))),
                _ => Err("unselected branch was evaluated".into()),
            }, &|_, _| Ok(Tracked::plain(false)), &|evidence, caveats| {
                Provenance::from_names([evidence.to_string()], caveats.iter().cloned())
                    .map_err(String::from)
            }).unwrap();
            assert_eq!(result.value, Value::Text("7".into()));
            assert_eq!(result.provenance, provenance(&["condition", "selected"], &["caution", "risk"]));
        }
        let result = parse(r#""Speed " + text(qualified(2, reading, risk))"#)
            .unwrap()
            .evaluate_tracked(
                &|_| Ok(None),
                &|_, _| Ok(Tracked::plain(false)),
                &|evidence, caveats| {
                    Provenance::from_names([evidence.to_string()], caveats.iter().cloned())
                        .map_err(String::from)
                },
            )
            .unwrap();
        assert_eq!(result.value, Value::Text("Speed 2".into()));
        assert_eq!(result.provenance, provenance(&["reading"], &["risk"]));
    }

    #[test]
    fn source_functions_infer_forward_boolean_and_text_results() {
        let functions = definitions(&[
            (
                "report",
                &["x"],
                r#"if(positive(x), "positive", "nonpositive") + ": " + text(x)"#,
            ),
            ("positive", &["x"], "x > 0"),
            ("forward", &["x"], "report(x)"),
            ("constant_text", &["ignored"], r#""constant""#),
        ]);
        validate_functions(&functions).unwrap();
        let expression = expand(&parse_unresolved("forward(3)").unwrap(), &functions).unwrap();
        assert_eq!(
            expression.validate(&HashSet::default(), &|_, _| Ok(())),
            Ok(ValueType::Text)
        );
        assert_eq!(
            expression.evaluate(&|_| None, &|_, _| Ok(false)),
            Ok(Value::Text("positive: 3".into()))
        );
        let expression = expand(&parse_unresolved("positive(3)").unwrap(), &functions).unwrap();
        assert_eq!(
            expression.validate(&HashSet::default(), &|_, _| Ok(())),
            Ok(ValueType::Bool)
        );
        assert_eq!(
            expression.evaluate(&|_| None, &|_, _| Ok(false)),
            Ok(Value::Bool(true))
        );
        let ignored = expand(
            &parse_unresolved("constant_text(qualified(3, reading, risk))").unwrap(),
            &functions,
        )
        .unwrap()
        .evaluate_tracked(
            &|_| Ok(None),
            &|_, _| Ok(Tracked::plain(false)),
            &|evidence, caveats| {
                Provenance::from_names([evidence.to_string()], caveats.iter().cloned())
                    .map_err(String::from)
            },
        )
        .unwrap();
        assert_eq!(ignored.value, Value::Text("constant".into()));
        assert_eq!(ignored.provenance, provenance(&["reading"], &["risk"]));
        for source in [
            r#"forward("three")"#,
            "forward(positive(3))",
            "forward(3) + 1",
        ] {
            assert!(
                expand(&parse_unresolved(source).unwrap(), &functions)
                    .unwrap()
                    .validate(&HashSet::default(), &|_, _| Ok(()))
                    .is_err(),
                "{source}"
            );
        }
        let invalid = definitions(&[("mixed", &["x"], r#"if(x > 0, "yes", 0)"#)]);
        assert!(validate_functions(&invalid).is_err());
    }

    #[test]
    fn source_prelude_owns_standard_math_and_formatting_policy() {
        let mut functions = crate::reactive::prelude_functions().unwrap();
        validate_functions(&functions).unwrap();
        for name in [
            "abs",
            "min",
            "max",
            "clamp",
            "number_text",
            "percent_text",
            "time_text",
        ] {
            assert!(
                Function::named(name).is_none(),
                "{name} must be source-defined"
            );
        }
        assert!(super::parse("max(1, 2)").is_err());
        assert_eq!(eval("number_text(1.6)"), Ok(Value::Text("2".into())));
        assert_eq!(eval("percent_text(0.875)"), Ok(Value::Text("88%".into())));
        assert_eq!(eval("time_text(61.2)"), Ok(Value::Text("1:02".into())));
        assert_eq!(eval("time_text(-1)"), Ok(Value::Text("0:00".into())));
        assert_eq!(
            eval("time_text(floor(61.9))"),
            Ok(Value::Text("1:01".into()))
        );
        assert!(eval("clamp(1, 2, 0)")
            .unwrap_err()
            .contains("requirement failed"));
        assert!(eval("min(1, sqrt(-1))").is_err());
        assert_eq!(eval("max(2, 9)"), Ok(Value::Number(9.0)));
        // Editing an ordinary source function changes the result without any
        // primitive implementation switch or special session override.
        functions.get_mut("max").unwrap().body = parse_unresolved("left").unwrap();
        validate_functions(&functions).unwrap();
        let modified = expand(&parse_unresolved("max(2, 9)").unwrap(), &functions).unwrap();
        assert_eq!(
            modified.evaluate(&|_| None, &|_, _| Ok(false)),
            Ok(Value::Number(2.0))
        );
    }

    #[test]
    fn text_result_limits_reject_overflow_without_truncation() {
        let chunk = format!("\"{}\"", "é".repeat(MAX_TEXT_BYTES / 4));
        let functions = definitions(&[
            ("chunk", &[], &chunk),
            ("pair", &[], "chunk() + chunk()"),
            ("too_large", &[], r#"pair() + "x""#),
        ]);
        validate_functions(&functions).unwrap();
        let expression = expand(&parse_unresolved("pair()").unwrap(), &functions).unwrap();
        let Value::Text(value) = expression.evaluate(&|_| None, &|_, _| Ok(false)).unwrap() else {
            panic!("expected source text");
        };
        assert_eq!(value.len(), MAX_TEXT_BYTES);
        let overflow = expand(&parse_unresolved("too_large()").unwrap(), &functions).unwrap();
        assert!(overflow
            .evaluate(&|_| None, &|_, _| Ok(false))
            .unwrap_err()
            .contains("text exceeds limit"));
        let oversized_literal = Expr::new(Node::Text("x".repeat(MAX_TEXT_BYTES + 1))).unwrap();
        assert!(oversized_literal
            .evaluate(&|_| None, &|_, _| Ok(false))
            .is_err());
    }

    #[test]
    fn tracked_arithmetic_comparisons_and_intrinsics_cannot_launder_dependencies() {
        let expected = provenance(&["reading"], &["uncertainty"]);
        for source in [
            "x * 0",
            "x - x",
            "-x",
            "+x",
            "min(0, x)",
            "max(x, 100)",
            "clamp(x, 0, 1)",
            "clamp(0, 0, x)",
            "abs(x)",
            "sqrt(x)",
            "sin(x)",
            "cos(x)",
            "atan2(x, 1)",
            "x == x",
            "x != 0",
            "x < 100",
            "x <= 2",
            "x > 1",
            "x >= 2",
            "not x > 10",
        ] {
            let expression = parse(source).unwrap();
            let old_value = expression
                .evaluate(&|_| Some(2.0), &|_, _| Ok(false))
                .unwrap();
            let tracked = expression
                .evaluate_tracked(
                    &|_| Ok(Some(Tracked::new(2.0, expected.clone())?)),
                    &|_, _| Ok(Tracked::plain(false)),
                    &|_, _| Err("unexpected qualification".into()),
                )
                .unwrap();
            assert_eq!(tracked.value, old_value, "{source}");
            assert_eq!(tracked.provenance, expected, "{source}");
        }
        let literal = parse("1 + 2")
            .unwrap()
            .evaluate_tracked(
                &|_| Err("unexpected read".into()),
                &|_, _| Err("unexpected predicate".into()),
                &|_, _| Err("unexpected qualification".into()),
            )
            .unwrap();
        assert!(literal.provenance.is_empty());
    }

    #[test]
    fn tracked_boolean_short_circuit_only_retains_evaluated_dependencies() {
        for (source, left, right, visits, names) in [
            (
                "observed(left) or examined(right)",
                true,
                false,
                1,
                vec!["left"],
            ),
            (
                "observed(left) and examined(right)",
                false,
                true,
                1,
                vec!["left"],
            ),
            (
                "observed(left) and examined(right)",
                true,
                false,
                2,
                vec!["left", "right"],
            ),
            (
                "observed(left) or examined(right)",
                false,
                true,
                2,
                vec!["left", "right"],
            ),
            ("not observed(left)", true, false, 1, vec!["left"]),
        ] {
            let calls = Cell::new(0);
            let tracked = parse(source)
                .unwrap()
                .evaluate_tracked(
                    &|_| Ok(None),
                    &|_, name| {
                        calls.set(calls.get() + 1);
                        Tracked::new(
                            if name == "left" { left } else { right },
                            provenance(&[name], &[]),
                        )
                        .map_err(String::from)
                    },
                    &|_, _| Err("unexpected qualification".into()),
                )
                .unwrap();
            assert_eq!(calls.get(), visits, "{source}");
            assert_eq!(tracked.provenance, provenance(&names, &[]), "{source}");
        }
        for source in [
            "true or qualified(1, missing) > 0",
            "false and qualified(1, missing) > 0",
        ] {
            let tracked = parse(source)
                .unwrap()
                .evaluate_tracked(
                    &|_| Ok(None),
                    &|_, _| Err("unexpected predicate".into()),
                    &|_, _| Err("evidence has not been observed".into()),
                )
                .unwrap();
            assert!(tracked.provenance.is_empty());
        }
    }

    #[test]
    fn qualified_constructor_checks_graph_types_and_unions_numeric_and_graph_traces() {
        let expression = parse("qualified(raw + 2, reading, uncertainty, omission)").unwrap();
        let validations = RefCell::new(Vec::new());
        assert_eq!(
            expression.validate(&["raw".into()].into_iter().collect(), &|kind, name| {
                validations
                    .borrow_mut()
                    .push((kind.to_string(), name.to_string()));
                Ok(())
            }),
            Ok(ValueType::Number)
        );
        assert_eq!(
            *validations.borrow(),
            vec![
                ("qualification_evidence".into(), "reading".into()),
                ("qualification_caveat".into(), "uncertainty".into()),
                ("qualification_caveat".into(), "omission".into()),
            ]
        );
        let tracked = expression
            .evaluate_tracked(
                &|_| {
                    Ok(Some(Tracked::new(
                        3.0,
                        provenance(&["earlier"], &["retained"]),
                    )?))
                },
                &|_, _| Err("constructor must use the dedicated callback".into()),
                &|evidence, caveats| {
                    assert_eq!(evidence, "reading");
                    assert_eq!(
                        caveats,
                        &["uncertainty".to_string(), "omission".to_string()]
                    );
                    Ok(provenance(
                        &[evidence],
                        &["uncertainty", "omission", "transitive"],
                    ))
                },
            )
            .unwrap();
        assert_eq!(tracked.value, Value::Number(5.0));
        assert_eq!(
            tracked.provenance,
            provenance(
                &["earlier", "reading"],
                &["retained", "uncertainty", "omission", "transitive"]
            )
        );
        assert!(expression
            .validate(&["raw".into()].into_iter().collect(), &|_, _| Err(
                "wrong graph kind".into()
            ))
            .is_err());
        assert!(expression
            .evaluate(&|_| Some(3.0), &|_, _| Ok(true))
            .unwrap_err()
            .contains("tracked evaluation host"));
    }

    #[test]
    fn qualified_constructor_is_numeric_explicit_and_fails_on_host_rejection() {
        for source in [
            "qualified()",
            "qualified(1)",
            "qualified(1, 2)",
            "qualified(1, reading,)",
            "qualified(1, reading.x)",
            "qualified(1, reading, risk + 1)",
        ] {
            assert!(parse(source).is_err(), "{source}");
        }
        let expression = parse("qualified(true, reading)").unwrap();
        assert!(expression
            .validate(&HashSet::default(), &|_, _| Ok(()))
            .is_err());
        let calls = Cell::new(0);
        assert!(expression
            .evaluate_tracked(&|_| Ok(None), &|_, _| Ok(Tracked::plain(false)), &|_, _| {
                calls.set(calls.get() + 1);
                Ok(Provenance::default())
            })
            .is_err());
        assert_eq!(calls.get(), 0);
        let expression = parse("qualified(1, unread)").unwrap();
        assert_eq!(
            expression.evaluate_tracked(
                &|_| Ok(None),
                &|_, _| Ok(Tracked::plain(false)),
                &|_, _| Err("evidence unread has not been observed".into()),
            ),
            Err("evidence unread has not been observed".into())
        );
        let nested = parse("qualified(qualified(1, first, a), second, b)")
            .unwrap()
            .evaluate_tracked(
                &|_| Ok(None),
                &|_, _| Ok(Tracked::plain(false)),
                &|evidence, caveats| {
                    Provenance::from_names([evidence.to_string()], caveats.iter().cloned())
                        .map_err(String::from)
                },
            )
            .unwrap();
        assert_eq!(
            nested.provenance,
            provenance(&["first", "second"], &["a", "b"])
        );
    }

    #[test]
    fn expanded_functions_preserve_ignored_qualified_arguments_without_global_capture() {
        let functions = definitions(&[("ignore", &["x"], "0"), ("cancel", &["x"], "x-x")]);
        validate_functions(&functions).unwrap();
        for source in [
            "ignore(qualified(3, reading, risk))",
            "cancel(qualified(3, reading, risk))",
            "ignore(cancel(qualified(3, reading, risk)))",
        ] {
            let expression = expand(&parse_unresolved(source).unwrap(), &functions).unwrap();
            let tracked = expression
                .evaluate_tracked(
                    &|_| Ok(None),
                    &|_, _| Ok(Tracked::plain(false)),
                    &|evidence, caveats| {
                        Provenance::from_names([evidence.to_string()], caveats.iter().cloned())
                            .map_err(String::from)
                    },
                )
                .unwrap();
            assert_eq!(tracked.value, Value::Number(0.0));
            assert_eq!(tracked.provenance, provenance(&["reading"], &["risk"]));
        }
        let capture = definitions(&[("capture", &["x"], "qualified(x, reading)")]);
        assert!(validate_functions(&capture).is_err());
        assert!(expand(&parse_unresolved("capture(1)").unwrap(), &capture).is_err());
        let shadow = definitions(&[("qualified", &["x"], "x")]);
        assert!(validate_functions(&shadow).unwrap_err().contains("shadows"));
    }

    #[test]
    fn provenance_is_sorted_deduplicated_and_bounded_with_atomic_merge() {
        let left = provenance(&["z", "a", "z"], &["risk"]);
        let right = provenance(&["b", "a"], &["risk", "omission"]);
        let joined = left.union(&right).unwrap();
        assert_eq!(joined, right.union(&left).unwrap());
        assert_eq!(
            serde_json::to_string(&joined).unwrap(),
            "{\"evidence\":[\"a\",\"b\",\"z\"],\"caveats\":[\"omission\",\"risk\"]}"
        );
        let mut full = Provenance::from_names(
            (0..MAX_PROVENANCE_IDENTIFIERS).map(|index| format!("e{index}")),
            [],
        )
        .unwrap();
        assert_eq!(full.union(&full).unwrap(), full);
        let before = full.clone();
        assert!(full
            .merge(&provenance(&[], &["additional"]))
            .unwrap_err()
            .message
            .contains("identifiers"));
        assert_eq!(full, before);
        assert!(Provenance::from_names(
            (0..=MAX_PROVENANCE_IDENTIFIERS).map(|index| format!("e{index}")),
            []
        )
        .is_err());
        let full_bytes =
            Provenance::from_names(["é".repeat(MAX_PROVENANCE_BYTES / 2)], []).unwrap();
        let mut oversized = full_bytes.clone();
        assert!(oversized
            .merge(&provenance(&[], &["x"]))
            .unwrap_err()
            .message
            .contains("name bytes"));
        assert_eq!(oversized, full_bytes);
        assert!(Provenance::from_names(["a".repeat(MAX_PROVENANCE_BYTES + 1)], []).is_err());
    }

    #[test]
    fn tracked_evaluation_rejects_oversized_host_metadata_and_combined_traces() {
        let half = MAX_PROVENANCE_IDENTIFIERS / 2;
        let expression = parse("left + right").unwrap();
        let result = expression.evaluate_tracked(
            &|name| {
                let (start, end) = if name == "left" {
                    (0, half)
                } else {
                    (half, MAX_PROVENANCE_IDENTIFIERS + 1)
                };
                Ok(Some(Tracked::new(
                    1.0,
                    Provenance::from_names((start..end).map(|index| format!("e{index}")), [])?,
                )?))
            },
            &|_, _| Ok(Tracked::plain(false)),
            &|_, _| Ok(Provenance::default()),
        );
        assert!(result.unwrap_err().contains("identifiers"));
        let invalid = Provenance {
            evidence: (0..=MAX_PROVENANCE_IDENTIFIERS)
                .map(|index| format!("e{index}"))
                .collect(),
            caveats: NameSet::default(),
            ..Provenance::default()
        };
        assert!(parse("x")
            .unwrap()
            .evaluate_tracked(
                &|_| Ok(Some(Tracked {
                    value: 1.0,
                    provenance: invalid.clone()
                })),
                &|_, _| Ok(Tracked::plain(false)),
                &|_, _| Ok(Provenance::default()),
            )
            .is_err());
        assert!(parse("observed(e)")
            .unwrap()
            .evaluate_tracked(
                &|_| Ok(None),
                &|_, _| Ok(Tracked {
                    value: true,
                    provenance: invalid.clone()
                }),
                &|_, _| Ok(Provenance::default()),
            )
            .is_err());
        assert!(parse("qualified(1, e)")
            .unwrap()
            .evaluate_tracked(
                &|_| Ok(None),
                &|_, _| Ok(Tracked::plain(false)),
                &|_, _| Ok(invalid.clone()),
            )
            .is_err());
    }

    #[test]
    fn tracked_evaluation_keeps_arithmetic_and_callback_errors() {
        for source in ["x / 0", "x * 1e308", "sqrt(-x)", "clamp(x, 2, 1)"] {
            let expression = parse(source).unwrap();
            let expected = expression
                .evaluate(&|_| Some(2.0), &|_, _| Ok(false))
                .unwrap_err();
            let actual = expression
                .evaluate_tracked(
                    &|_| {
                        Ok(Some(Tracked::new(
                            2.0,
                            provenance(&["reading"], &["risk"]),
                        )?))
                    },
                    &|_, _| Ok(Tracked::plain(false)),
                    &|_, _| Ok(Provenance::default()),
                )
                .unwrap_err();
            assert_eq!(actual, expected, "{source}");
        }
        let expression = parse("x").unwrap();
        assert_eq!(
            expression.evaluate_tracked(
                &|_| Err("host lookup failed".into()),
                &|_, _| Ok(Tracked::plain(false)),
                &|_, _| Ok(Provenance::default())
            ),
            Err("host lookup failed".into())
        );
        for value in [f64::INFINITY, f64::NEG_INFINITY, f64::NAN] {
            assert!(expression
                .evaluate_tracked(
                    &|_| Ok(Some(Tracked::plain(value))),
                    &|_, _| Ok(Tracked::plain(false)),
                    &|_, _| Ok(Provenance::default())
                )
                .is_err());
        }
    }

    #[test]
    fn atan2_uses_y_x_order_and_retains_finite_argument_checks() {
        assert_eq!(
            eval("atan2(1, 0)"),
            Ok(Value::Number(std::f64::consts::FRAC_PI_2))
        );
        assert_eq!(
            eval("atan2(0, -1)"),
            Ok(Value::Number(std::f64::consts::PI))
        );
        assert_eq!(
            eval("atan2(-1, 0)"),
            Ok(Value::Number(-std::f64::consts::FRAC_PI_2))
        );
        assert_eq!(
            eval("atan2(1e308, 1e308)"),
            Ok(Value::Number(std::f64::consts::FRAC_PI_4))
        );
        assert_eq!(eval("atan2(0, 0)"), Ok(Value::Number(0.0)));
        assert!(parse("atan2(1)").is_err());
        assert!(parse("atan2(1, 2, 3)").is_err());
        assert!(eval("atan2(1 / 0, 1)").is_err());
        assert!(parse("atan2(x, 1)")
            .unwrap()
            .evaluate(&|_| Some(f64::INFINITY), &|_, _| Ok(false))
            .is_err());
    }

    #[test]
    fn source_functions_expand_forward_calls_and_explicit_world_coordinates() {
        let functions = definitions(&[
            (
                "distance",
                &["ax", "az", "bx", "bz"],
                "sqrt(square(ax-bx) + square(az-bz))",
            ),
            ("square", &["x"], "x*x"),
        ]);
        validate_functions(&functions).unwrap();
        assert!(parse("distance(1, 2, 3, 4)").is_err());
        let expression =
            parse_unresolved("distance(ship_x, ship_z, reef_one.x, reef_one.z)").unwrap();
        assert!(expression
            .validate(&HashSet::default(), &|_, _| Ok(()))
            .is_err());
        assert!(expression
            .evaluate(&|_| Some(1.0), &|_, _| Ok(false))
            .is_err());
        let expression = expand(&expression, &functions).unwrap();
        let names = ["ship_x", "ship_z", "reef_one.x", "reef_one.z"]
            .into_iter()
            .map(String::from)
            .collect();
        assert_eq!(
            expression.validate(&names, &|_, _| Ok(())),
            Ok(ValueType::Number)
        );
        assert_eq!(
            expression.evaluate(
                &|name| match name {
                    "ship_x" => Some(7.0),
                    "ship_z" => Some(9.0),
                    "reef_one.x" => Some(4.0),
                    "reef_one.z" => Some(5.0),
                    _ => None,
                },
                &|_, _| Ok(false)
            ),
            Ok(Value::Number(5.0))
        );
    }

    #[test]
    fn function_substitution_preserves_caller_scope_and_allows_composition() {
        let functions = definitions(&[
            ("subtract", &["x", "y"], "x-y"),
            ("shift", &["x"], "x+1"),
            ("quarter_turn", &[], "atan2(1, 0)"),
        ]);
        validate_functions(&functions).unwrap();
        let expression = expand(&parse_unresolved("subtract(y, x)").unwrap(), &functions).unwrap();
        assert_eq!(
            expression.evaluate(
                &|name| match name {
                    "x" => Some(2.0),
                    "y" => Some(7.0),
                    _ => None,
                },
                &|_, _| Ok(false)
            ),
            Ok(Value::Number(5.0))
        );
        let expression = expand(&parse_unresolved("shift(shift(2))").unwrap(), &functions).unwrap();
        assert_eq!(
            expression.evaluate(&|_| None, &|_, _| Ok(false)),
            Ok(Value::Number(4.0))
        );
        let expression = expand(&parse_unresolved("quarter_turn()").unwrap(), &functions).unwrap();
        assert_eq!(
            expression.evaluate(&|_| None, &|_, _| Ok(false)),
            Ok(Value::Number(std::f64::consts::FRAC_PI_2))
        );
    }

    #[test]
    fn functions_reject_duplicate_parameters_shadowing_bad_names_and_arity() {
        let duplicate = definitions(&[("duplicate", &["x", "x"], "x")]);
        assert!(validate_functions(&duplicate)
            .unwrap_err()
            .contains("duplicate parameter"));
        for name in [
            "sin",
            "cos",
            "sqrt",
            "atan2",
            "floor",
            "ceil",
            "round",
            "text",
            "if",
            "require",
            "observed",
            "examined",
            "committed",
            "reopened",
        ] {
            let functions = definitions(&[(name, &[], "1")]);
            assert!(
                validate_functions(&functions)
                    .unwrap_err()
                    .contains("shadows"),
                "{name}"
            );
        }
        for name in ["a.b", "1name", "and", "true", ""] {
            assert!(validate_functions(&definitions(&[(name, &[], "1")])).is_err());
            assert!(validate_functions(&definitions(&[("valid", &[name], "1")])).is_err());
        }
        let mut mismatch = definitions(&[("valid", &[], "1")]);
        mismatch.get_mut("valid").unwrap().name = "different".into();
        assert!(validate_functions(&mismatch).is_err());
        let functions = definitions(&[("square", &["x"], "x*x")]);
        for source in ["square()", "square(1, 2)", "unknown(1)"] {
            assert!(
                expand(&parse_unresolved(source).unwrap(), &functions).is_err(),
                "{source}"
            );
        }
        for body in ["square()", "square(1, 2)", "unknown(1)"] {
            let functions = definitions(&[("square", &["x"], "x*x"), ("unused", &[], body)]);
            assert!(validate_functions(&functions).is_err(), "{body}");
        }
        assert!(parse_unresolved("source.function(1)").is_err());
    }

    #[test]
    fn pure_functions_cannot_capture_state_coordinates_or_graph() {
        for body in [
            "heat + x",
            "reef_one.x + x",
            "observed(signal)",
            "examined(risk)",
            "max(x, false)",
        ] {
            let functions = definitions(&[("impure", &["x"], body)]);
            assert!(validate_functions(&functions).is_err(), "{body}");
        }
        let functions = definitions(&[("ignore", &["x"], "1"), ("capture", &[], "ignore(heat)")]);
        assert!(validate_functions(&functions).is_err());
        let functions = definitions(&[("capture", &["x"], "x + heat")]);
        assert!(expand(&parse_unresolved("capture(1)").unwrap(), &functions)
            .unwrap_err()
            .contains("cannot capture"));
    }

    #[test]
    fn unused_function_arguments_are_still_numeric_and_eagerly_checked() {
        let functions = definitions(&[("constant", &["ignored"], "2")]);
        validate_functions(&functions).unwrap();
        let boolean = expand(&parse_unresolved("constant(true)").unwrap(), &functions).unwrap();
        assert!(boolean
            .validate(&HashSet::default(), &|_, _| Ok(()))
            .is_err());
        assert!(boolean.evaluate(&|_| None, &|_, _| Ok(false)).is_err());
        let unknown = expand(&parse_unresolved("constant(missing)").unwrap(), &functions).unwrap();
        assert!(unknown
            .validate(&HashSet::default(), &|_, _| Ok(()))
            .is_err());
        let division = expand(&parse_unresolved("constant(1 / 0)").unwrap(), &functions).unwrap();
        assert!(division
            .evaluate(&|_| None, &|_, _| Ok(false))
            .unwrap_err()
            .contains("division by zero"));
    }

    #[test]
    fn unused_direct_and_indirect_recursive_functions_are_rejected() {
        for functions in [
            definitions(&[("valid", &[], "1"), ("recursive", &["x"], "recursive(x)")]),
            definitions(&[
                ("valid", &[], "1"),
                ("first", &["x"], "second(x)"),
                ("second", &["x"], "first(x)"),
            ]),
        ] {
            assert!(validate_functions(&functions)
                .unwrap_err()
                .contains("cycle"));
        }
        let functions = definitions(&[("recursive", &["x"], "recursive(x)")]);
        assert!(
            expand(&parse_unresolved("recursive(1)").unwrap(), &functions)
                .unwrap_err()
                .contains("cycle")
        );
    }

    #[test]
    fn function_count_expanded_nodes_and_depth_are_bounded() {
        let mut functions = BTreeMap::new();
        for index in 0..MAX_REGISTRY_FUNCTIONS {
            let name = format!("constant_{index}");
            functions.insert(
                name.clone(),
                FunctionDef {
                    name,
                    parameters: Vec::new(),
                    body: parse("1").unwrap(),
                    choice: None,
                },
            );
        }
        validate_functions(&functions).unwrap();
        functions.insert(
            "excess".into(),
            FunctionDef {
                name: "excess".into(),
                parameters: Vec::new(),
                body: parse("1").unwrap(),
                choice: None,
            },
        );
        assert!(validate_functions(&functions)
            .unwrap_err()
            .contains("function limit"));
        assert!(expand(&parse("1").unwrap(), &functions)
            .unwrap_err()
            .contains("function limit"));

        let mut expanding = definitions(&[("f0", &["x"], "x+x")]);
        for index in 1..=12 {
            let name = format!("f{index}");
            expanding.insert(
                name.clone(),
                FunctionDef {
                    name,
                    parameters: vec!["x".into()],
                    body: parse_unresolved(&format!("f{}(x)+f{}(x)", index - 1, index - 1))
                        .unwrap(),
                    choice: None,
                },
            );
        }
        assert!(validate_functions(&expanding)
            .unwrap_err()
            .contains("expansion limit"));
        assert!(expand(&parse_unresolved("f12(1)").unwrap(), &expanding)
            .unwrap_err()
            .contains("expansion limit"));

        let mut deep = definitions(&[("f0", &["x"], "x")]);
        for index in 1..=MAX_NESTING {
            let name = format!("f{index}");
            deep.insert(
                name.clone(),
                FunctionDef {
                    name,
                    parameters: vec!["x".into()],
                    body: parse_unresolved(&format!("f{}(x)", index - 1)).unwrap(),
                    choice: None,
                },
            );
        }
        assert!(validate_functions(&deep)
            .unwrap_err()
            .contains("nesting limit"));
    }

    #[test]
    fn arithmetic_has_standard_precedence_and_left_associativity() {
        assert_eq!(eval("1 + 2 * 3 - 8 / 4"), Ok(Value::Number(5.0)));
        assert_eq!(eval("20 / 2 / 5"), Ok(Value::Number(2.0)));
        assert_eq!(eval("10 - 3 - 2"), Ok(Value::Number(5.0)));
        assert_eq!(eval("-(1 + 2) * +4"), Ok(Value::Number(-12.0)));
        assert_eq!(eval(".5 + 1. + 2.5e-1 + 1E+1"), Ok(Value::Number(11.75)));
        assert_eq!(parse("1.00"), parse("1e0"));
    }

    #[test]
    fn boolean_comparisons_and_not_have_defined_precedence() {
        assert_eq!(eval("1 + 2 == 3 and 4 != 5"), Ok(Value::Bool(true)));
        assert_eq!(
            eval("1 < 2 and 2 <= 2 and 3 > 2 and 3 >= 3"),
            Ok(Value::Bool(true))
        );
        assert_eq!(eval("true or false and false"), Ok(Value::Bool(true)));
        assert_eq!(eval("not 3 < 2 and true"), Ok(Value::Bool(true)));
        assert_eq!(eval("not true == false"), Ok(Value::Bool(true)));
        assert_eq!(eval("(1 < 2) == true"), Ok(Value::Bool(true)));
    }

    #[test]
    fn functions_support_source_owned_motion_and_collision_math() {
        assert_eq!(eval("max(abs(-4), min(10, 2))"), Ok(Value::Number(4.0)));
        assert_eq!(eval("clamp(20, 0, 7)"), Ok(Value::Number(7.0)));
        assert_eq!(eval("clamp(-2, 0, 7)"), Ok(Value::Number(0.0)));
        assert_eq!(eval("clamp(2, 2, 2)"), Ok(Value::Number(2.0)));
        assert_eq!(eval("sin(0) + cos(0) + sqrt(9)"), Ok(Value::Number(4.0)));
        let expression =
            parse("sqrt((ship_x - reef_one.x) * (ship_x - reef_one.x) + reef_one.z * reef_one.z)")
                .unwrap();
        let identifiers = ["ship_x", "reef_one.x", "reef_one.z"]
            .into_iter()
            .map(String::from)
            .collect();
        assert_eq!(
            expression.validate(&identifiers, &|_, _| Ok(())),
            Ok(ValueType::Number)
        );
        assert_eq!(
            expression.evaluate(
                &|name| match name {
                    "ship_x" => Some(7.0),
                    "reef_one.x" => Some(4.0),
                    "reef_one.z" => Some(4.0),
                    _ => None,
                },
                &|_, _| Ok(false)
            ),
            Ok(Value::Number(5.0))
        );
    }

    #[test]
    fn graph_queries_delegate_target_validation_and_evaluation_to_host() {
        for name in ["observed", "examined", "committed", "reopened"] {
            let expression = parse(&format!("{name}(signal_known)")).unwrap();
            assert_eq!(
                expression.validate(&HashSet::default(), &|kind, target| {
                    assert_eq!(kind, name);
                    assert_eq!(target, "signal_known");
                    Ok(())
                }),
                Ok(ValueType::Bool)
            );
            assert_eq!(
                expression.evaluate(&|_| None, &|kind, target| {
                    assert_eq!(kind, name);
                    assert_eq!(target, "signal_known");
                    Ok(true)
                }),
                Ok(Value::Bool(true))
            );
            assert_eq!(
                expression.validate(&HashSet::default(), &|_, _| Err("wrong node kind".into())),
                Err("wrong node kind".into())
            );
            assert_eq!(
                expression.evaluate(&|_| None, &|_, _| Err("missing graph node".into())),
                Err("missing graph node".into())
            );
        }
    }

    #[test]
    fn static_validation_rejects_unknown_names_and_type_mismatches() {
        let identifiers = ["heat".to_string()].into_iter().collect();
        assert_eq!(
            parse("heat + 2")
                .unwrap()
                .validate(&identifiers, &|_, _| Ok(())),
            Ok(ValueType::Number)
        );
        for source in [
            "unknown + 2",
            "true + 1",
            "not heat",
            "heat and true",
            "1 == true",
            "max(true, 1)",
            "true < false",
        ] {
            assert!(
                parse(source)
                    .unwrap()
                    .validate(&identifiers, &|_, _| Ok(()))
                    .is_err(),
                "{source}"
            );
        }
        assert!(parse("true or observed(invalid)")
            .unwrap()
            .validate(&identifiers, &|_, _| Err("unknown evidence".into()))
            .is_err());
    }

    #[test]
    fn runtime_short_circuit_does_not_read_unneeded_graph_or_numeric_state() {
        let reads = Cell::new(0);
        let numbers = |_: &str| {
            reads.set(reads.get() + 1);
            None
        };
        let predicates = |_: &str, _: &str| {
            reads.set(reads.get() + 1);
            Err("not available".into())
        };
        assert_eq!(
            parse("false and observed(missing)")
                .unwrap()
                .evaluate(&numbers, &predicates),
            Ok(Value::Bool(false))
        );
        assert_eq!(
            parse("true or missing > 0")
                .unwrap()
                .evaluate(&numbers, &predicates),
            Ok(Value::Bool(true))
        );
        assert_eq!(reads.get(), 0);
        assert_eq!(eval("true or 1 / 0 > 0"), Ok(Value::Bool(true)));
        assert_eq!(eval("false and 1 / 0 > 0"), Ok(Value::Bool(false)));
        assert!(parse("true and observed(missing)")
            .unwrap()
            .evaluate(&numbers, &predicates)
            .is_err());
        assert_eq!(reads.get(), 1);
    }

    #[test]
    fn invalid_arithmetic_and_host_values_return_errors() {
        for source in [
            "1 / 0",
            "1 / -0",
            "1e308 * 1e308",
            "1e308 + 1e308",
            "clamp(2, 5, 1)",
            "sqrt(-1)",
            "true + 1",
            "1 == false",
            "1 and true",
            "false or 1",
        ] {
            assert!(eval(source).is_err(), "{source}");
        }
        for value in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            assert!(parse("heat")
                .unwrap()
                .evaluate(&|_| Some(value), &|_, _| Ok(false))
                .is_err());
        }
        assert!(eval("missing").unwrap_err().contains("missing"));
        assert!(parse("1e309").is_err());
    }

    #[test]
    fn malformed_source_and_wrong_function_arities_are_rejected() {
        for source in [
            "",
            "1 2",
            "1 +",
            "(1 + 2",
            "1)",
            "1e",
            "1e+",
            ".",
            "1..2",
            "x.",
            "x..y",
            "x.1",
            "é",
            "2 & 1",
            "1 = 2",
            "!true",
            "unknown(2)",
            "abs()",
            "min(1)",
            "max(1, 2, 3)",
            "clamp(1, 2)",
            "sin(1,)",
            "sqrt(1, 2)",
            "observed()",
            "examined(1)",
            "committed(a, b)",
            "reopened(a + b)",
            "observed(a.x)",
        ] {
            assert!(parse(source).is_err(), "{source}");
        }
        assert!(parse("observed_value + _Heat2 + reef_one.x").is_ok());
    }

    #[test]
    fn resource_limits_bound_parser_and_evaluator_depth() {
        let valid = format!("{}1{}", "(".repeat(MAX_NESTING), ")".repeat(MAX_NESTING));
        assert_eq!(eval(&valid), Ok(Value::Number(1.0)));
        let deep = format!("({valid})");
        assert!(parse(&deep).unwrap_err().contains("nesting limit"));
        assert!(parse(&"-".repeat(MAX_NESTING)).is_err());
        let unary = format!("{}1", "-".repeat(MAX_NESTING));
        assert!(parse(&unary).unwrap_err().contains("nesting limit"));
        let chain = vec!["1"; MAX_NESTING + 1].join(" + ");
        assert!(parse(&chain).unwrap_err().contains("nesting limit"));
        let excessive = vec!["1"; MAX_TOKENS].join(" + ");
        assert!(parse(&excessive).unwrap_err().contains("token limit"));
        assert!(parse(&"a".repeat(MAX_SOURCE_BYTES + 1))
            .unwrap_err()
            .contains("source limit"));
    }

    /// A small seeded generator, so the cases below are the same each run.
    struct Seeded(u64);

    impl Seeded {
        fn below(&mut self, bound: usize) -> usize {
            self.0 = self
                .0
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            ((self.0 >> 33) as usize) % bound.max(1)
        }
    }

    /// Names from a small pool, so lists repeat names; some are long, so a
    /// list can pass the byte limit before the identifier limit, and some
    /// lists are long enough to pass the identifier limit.
    fn some_names(seeded: &mut Seeded, pool: &[Name]) -> Vec<Name> {
        let length = match seeded.below(8) {
            0 => 0,
            1 => 1,
            2 => 2,
            3 => MAX_PROVENANCE_IDENTIFIERS - 1 + seeded.below(4),
            _ => seeded.below(12),
        };
        (0..length)
            .map(|_| match seeded.below(4) {
                // A copy of a pool name made apart, so text, not sharing,
                // decides what is the same name.
                0 => Name::from(pool[seeded.below(pool.len())].as_str()),
                _ => pool[seeded.below(pool.len())].clone(),
            })
            .collect()
    }

    fn name_pool(size: usize) -> Vec<Name> {
        (0..size)
            .map(|index| match index % 97 {
                0 => Name::from(format!("{index}{}", "x".repeat(MAX_PROVENANCE_BYTES / 3))),
                _ => Name::from(format!("n{index}")),
            })
            .collect()
    }

    /// Built directly, a lineage is the one its names added one by one make,
    /// and past a limit it is refused with the same message.
    #[test]
    fn a_lineage_built_directly_is_the_one_its_names_added_in_turn_make() {
        let mut seeded = Seeded(5);
        let pool = name_pool(1_500);
        for _ in 0..400 {
            let evidence = some_names(&mut seeded, &pool);
            let caveats = some_names(&mut seeded, &pool);
            let direct = Provenance::from_shared(evidence.clone(), caveats.clone());
            let in_turn = Provenance::added_one_by_one(
                evidence
                    .iter()
                    .map(|name| (true, name.clone()))
                    .chain(caveats.iter().map(|name| (false, name.clone()))),
            );
            match (direct, in_turn) {
                (Ok(direct), Ok(in_turn)) => assert_eq!(direct, in_turn),
                (Err(direct), Err(in_turn)) => assert_eq!(direct.message, in_turn.message),
                (direct, in_turn) => panic!("built directly {direct:?}, in turn {in_turn:?}"),
            }
        }
        // Each limit, passed by the given names.
        let many = |count: usize| (0..count).map(|index| Name::from(format!("e{index}")));
        assert!(Provenance::from_shared(many(MAX_PROVENANCE_IDENTIFIERS), []).is_ok());
        assert!(
            Provenance::from_shared(many(MAX_PROVENANCE_IDENTIFIERS + 1), [])
                .unwrap_err()
                .message
                .contains("identifiers")
        );
        let long = Name::from("a".repeat(MAX_PROVENANCE_BYTES));
        assert!(Provenance::from_shared([long.clone()], [long.clone()])
            .unwrap_err()
            .message
            .contains("name bytes"));
        // Repeats count once: these fit, though the names given do not.
        assert!(
            Provenance::from_shared(many(MAX_PROVENANCE_IDENTIFIERS).chain(many(2)), []).is_ok()
        );
        assert!(Provenance::from_shared([long.clone(), long], []).is_ok());
    }

    /// Merging one name in place is merging the lineage of that one name:
    /// the same lineage, and past a limit the same refusal, with the
    /// lineage left as it was.
    #[test]
    fn merging_one_name_in_place_is_merging_its_lineage() {
        let mut seeded = Seeded(11);
        let pool = name_pool(1_500);
        for _ in 0..600 {
            let mut base = Provenance::from_shared(
                some_names(&mut seeded, &pool),
                some_names(&mut seeded, &pool),
            )
            .unwrap_or_default();
            // Some evidence inherited, some caveats kept, and sometimes a
            // marker, as reads leave them.
            let evidence = base.evidence.iter().cloned().collect::<Vec<_>>();
            for name in evidence.iter().filter(|_| seeded.below(3) == 0) {
                base.inherited.insert(name.clone());
            }
            let caveats = base.caveats.iter().cloned().collect::<Vec<_>>();
            for name in caveats.iter().filter(|_| seeded.below(3) == 0) {
                base.kept.insert(name.clone());
            }
            if seeded.below(4) == 0
                && base
                    .size()
                    .is_ok_and(|(count, _)| count < MAX_PROVENANCE_IDENTIFIERS)
            {
                base.departed.insert(
                    "s".to_string(),
                    Marker {
                        read: 1,
                        from: 1,
                        through: 2,
                        departed_at: 3,
                        archive_ref: None,
                    },
                );
            }
            let name = match seeded.below(3) {
                0 if !evidence.is_empty() => evidence[seeded.below(evidence.len())].clone(),
                1 if !caveats.is_empty() => caveats[seeded.below(caveats.len())].clone(),
                _ => pool[seeded.below(pool.len())].clone(),
            };
            let is_evidence = seeded.below(2) == 0;
            let (one, other): (Vec<Name>, Vec<Name>) = if is_evidence {
                (vec![name.clone()], Vec::new())
            } else {
                (Vec::new(), vec![name.clone()])
            };
            let mut merged = base.clone();
            let by_merge =
                Provenance::from_shared(one, other).and_then(|lineage| merged.merge(&lineage));
            let mut in_place = base.clone();
            let by_name = in_place.merge_name(name, is_evidence);
            match (by_merge, by_name) {
                (Ok(()), Ok(())) => {}
                (Err(by_merge), Err(by_name)) => {
                    assert_eq!(by_merge.message, by_name.message);
                    assert_eq!(in_place, base);
                }
                (by_merge, by_name) => panic!("merged {by_merge:?}, in place {by_name:?}"),
            }
            assert_eq!(in_place, merged);
        }
        // A full lineage: a new name is refused, a held one is not.
        let full = Provenance::from_shared(
            (0..MAX_PROVENANCE_IDENTIFIERS).map(|index| Name::from(format!("e{index}"))),
            [],
        )
        .unwrap();
        let mut lineage = full.clone();
        assert!(lineage
            .merge_name(Name::from("k"), false)
            .unwrap_err()
            .message
            .contains("identifiers"));
        assert_eq!(lineage, full);
        lineage.merge_name(Name::from("e7"), true).unwrap();
        assert_eq!(lineage, full);
        let wide =
            Provenance::from_shared([Name::from("a".repeat(MAX_PROVENANCE_BYTES))], []).unwrap();
        let mut lineage = wide.clone();
        assert!(lineage
            .merge_name(Name::from("k"), false)
            .unwrap_err()
            .message
            .contains("name bytes"));
        assert_eq!(lineage, wide);
        // A name past the byte limit on its own, merged into nothing.
        let mut empty = Provenance::default();
        assert!(empty
            .merge_name(Name::from("a".repeat(MAX_PROVENANCE_BYTES + 1)), true)
            .unwrap_err()
            .message
            .contains("name bytes"));
        assert_eq!(empty, Provenance::default());
    }

    /// Everything a lineage holds, written out: equal for equal lineages,
    /// and holding none of the lineage's sets, as a copy of it would.
    fn written_out(lineage: &Provenance) -> String {
        for set in [
            &lineage.evidence,
            &lineage.caveats,
            &lineage.inherited,
            &lineage.kept,
        ] {
            // Debug builds check the set's order and byte count here.
            set.bytes();
        }
        format!("{lineage:?}")
    }

    /// Merging lineages at once is merging them in turn: the same lineage,
    /// and where a merge in turn is refused, the same refusal, with the
    /// lineage left as the merges before it made it.
    #[test]
    fn merging_lineages_at_once_is_merging_them_in_turn() {
        let mut seeded = Seeded(31);
        let pool = name_pool(1_500);
        let (mut at_once, mut in_turn_only) = (0, 0);
        let (mut past_identifiers, mut past_bytes) = (0, 0);
        // The rounds of each kind that one pass did not join, and the rounds
        // whose lineage holds kept caveats.
        let mut stopped = [0; 8];
        let (mut stopped_alone, mut kept) = (0, 0);
        for round in 0..400 {
            // Three rounds in eight hold small lineages of evidence and
            // caveats only, as the records of a history do. Of the others,
            // one kind has long names, and meets the byte limit; one has
            // long lists, and meets the identifier limit; one has kept
            // caveats, which one pass joins too; and two have what it does
            // not join, each alone, so that each is seen to stop it:
            // inherited evidence, and a marker. In half the rounds of the
            // last three kinds, only the lineage merged into has it.
            let kind = round % 8;
            let alone = kind >= 5 && round % 16 >= 8;
            let lineage = |seeded: &mut Seeded, marked: bool| {
                let names = |seeded: &mut Seeded| {
                    let mut names = some_names(seeded, &pool);
                    if kind != 4 {
                        names.truncate(4);
                    }
                    if kind != 3 {
                        names.retain(|name| name.len() < 100);
                    }
                    names
                };
                let (evidence, caveats) = (names(seeded), names(seeded));
                let mut lineage = Provenance::from_shared(evidence, caveats).ok()?;
                if kind < 5 || !marked {
                    return Some(lineage);
                }
                // The first name, and each other name as often as not.
                if kind == 5 {
                    let evidence = lineage.evidence.iter().cloned().collect::<Vec<_>>();
                    for (index, name) in evidence.iter().enumerate() {
                        if index == 0 || seeded.below(2) == 0 {
                            lineage.inherited.insert(name.clone());
                        }
                    }
                }
                if kind == 6 {
                    let caveats = lineage.caveats.iter().cloned().collect::<Vec<_>>();
                    for (index, name) in caveats.iter().enumerate() {
                        if index == 0 || seeded.below(2) == 0 {
                            lineage.kept.insert(name.clone());
                        }
                    }
                }
                if kind == 7 {
                    lineage.departed.insert(
                        format!("s{}", seeded.below(3)),
                        Marker {
                            read: 1,
                            from: 1,
                            through: 2,
                            departed_at: 3,
                            archive_ref: None,
                        },
                    );
                }
                Some(lineage)
            };
            let mut others: Vec<Provenance> = Vec::new();
            for _ in 0..seeded.below(70) {
                // One in five is a copy of one before it, which shares its
                // sets, as records that rest on the same reads do.
                let other = match seeded.below(5) {
                    0 if !others.is_empty() => Some(others[seeded.below(others.len())].clone()),
                    // One lineage in six has what the round's kind is about,
                    // so that some rounds have none that does.
                    _ => {
                        let marked = !alone && seeded.below(6) == 0;
                        lineage(&mut seeded, marked)
                    }
                };
                others.extend(other);
            }
            let start = match seeded.below(3) {
                _ if alone => lineage(&mut seeded, true).unwrap_or_default(),
                0 => {
                    let marked = seeded.below(6) == 0;
                    lineage(&mut seeded, marked).unwrap_or_default()
                }
                _ => Provenance::default(),
            };
            let mut in_turn = start.clone();
            let by_turn = others.iter().try_for_each(|other| in_turn.merge(other));
            let mut each = start.clone();
            let by_each = each.merge_each(others.iter());
            match (&by_each, &by_turn) {
                (Ok(()), Ok(())) => {}
                (Err(by_each), Err(by_turn)) => {
                    assert_eq!(by_each.message, by_turn.message);
                    if by_turn.message.contains("identifiers") {
                        past_identifiers += 1;
                    } else {
                        assert!(by_turn.message.contains("name bytes"));
                        past_bytes += 1;
                    }
                }
                (by_each, by_turn) => panic!("each {by_each:?}, in turn {by_turn:?}"),
            }
            assert_eq!(written_out(&each), written_out(&in_turn));
            // The one pass alone: done only where no merge in turn is
            // refused, and then it is their lineage; otherwise nothing is
            // changed.
            let joins =
                |lineage: &Provenance| lineage.inherited.is_empty() && lineage.departed.is_empty();
            let mut once = start.clone();
            if once.merged_at_once(&others.iter().collect::<Vec<_>>()) {
                at_once += 1;
                assert!(by_turn.is_ok());
                assert!(joins(&start) && others.iter().all(joins));
                assert_eq!(written_out(&once), written_out(&in_turn));
            } else {
                in_turn_only += 1;
                stopped[kind] += 1;
                stopped_alone += usize::from(alone);
                assert_eq!(written_out(&once), written_out(&start));
            }
            kept += usize::from(!in_turn.kept.is_empty());
        }
        // The rounds did join at once, did not where they could not, and
        // did meet each limit.
        assert!(at_once > 150, "{at_once} at once");
        assert!(in_turn_only > 100, "{in_turn_only} in turn only");
        assert!(past_identifiers > 30, "{past_identifiers} past identifiers");
        assert!(past_bytes > 5, "{past_bytes} past the name bytes");
        // Lineages within the limits are always joined at once, kept caveats
        // and all, and each thing one pass does not join stopped it by
        // itself, also when only the lineage merged into had it.
        assert_eq!(stopped[..3], [0; 3]);
        assert_eq!(stopped[6], 0);
        assert!(stopped[5] > 30 && stopped[7] > 30, "{stopped:?}");
        assert!(stopped_alone > 30, "{stopped_alone} stopped alone");
        assert!(kept > 30, "{kept} rounds with kept caveats");

        // A count of a full history, and one record more than fits.
        let names = (0..=MAX_PROVENANCE_IDENTIFIERS)
            .map(|index| Name::from(format!("r@{}", index + 1)))
            .collect::<Vec<_>>();
        let records = names
            .iter()
            .map(|name| Provenance::from_single_evidence(name.clone()).unwrap())
            .collect::<Vec<_>>();
        let full = &records[..MAX_PROVENANCE_IDENTIFIERS];
        let mut counted = Provenance::default();
        counted.merge_each(full.iter()).unwrap();
        let together =
            Provenance::from_shared(names[..MAX_PROVENANCE_IDENTIFIERS].iter().cloned(), [])
                .unwrap();
        assert_eq!(written_out(&counted), written_out(&together));
        let mut over = Provenance::default();
        assert!(over
            .merge_each(records.iter())
            .unwrap_err()
            .message
            .contains("identifiers"));
        assert_eq!(written_out(&over), written_out(&together));
        // Long lineages that repeat most of each other's names.
        let wide = Provenance::from_shared(names[..600].iter().cloned(), []).unwrap();
        let wider = Provenance::from_shared(names[300..900].iter().cloned(), []).unwrap();
        let repeats = (0..10)
            .flat_map(|_| [wide.clone(), wider.clone()])
            .map(|lineage| lineage.union(&Provenance::default()).unwrap())
            .collect::<Vec<_>>();
        let mut joined = Provenance::default();
        assert!(joined.merged_at_once(&repeats.iter().collect::<Vec<_>>()));
        assert_eq!(
            written_out(&joined),
            written_out(&Provenance::from_shared(names[..900].iter().cloned(), []).unwrap())
        );
        // A join that is one of the sets shares that set: no name is copied.
        let narrow = Provenance::from_shared(names[..3].iter().cloned(), []).unwrap();
        let whole = Provenance::from_shared(names[..5].iter().cloned(), []).unwrap();
        let mut shared = Provenance::default();
        assert!(shared.merged_at_once(&[&narrow, &whole, &narrow]));
        assert!(shared.evidence.shares(&whole.evidence));
        assert_eq!(written_out(&shared), written_out(&whole));
    }

    #[test]
    fn expr_and_node_sizes_stay_compact_with_stored_numbers() {
        // Keeping a parsed number directly in `Number` must not bump `Node`'s
        // alignment to 8 bytes on 32-bit targets (wasm32), which would grow
        // `Expr` from 36 to 48 bytes.
        assert!(std::mem::align_of::<Number>() <= 4);
        #[cfg(target_pointer_width = "32")]
        {
            assert_eq!(std::mem::size_of::<Node>(), 32);
            assert_eq!(std::mem::size_of::<Expr>(), 36);
        }
        #[cfg(target_pointer_width = "64")]
        {
            assert_eq!(std::mem::size_of::<Node>(), 64);
            assert_eq!(std::mem::size_of::<Expr>(), 72);
        }
    }

    #[test]
    fn pre_d034_nodes_counts_exact_argument_duplication_and_4096_boundary() {
        // `fn outer(a) = inner(a + 1); fn inner(b) = b + b;` called as `outer(1 + 2)`:
        // outer arg `1 + 2` = 3; inner arg `a + 1` = 1 + 3 + 1 = 5;
        // inner body `b + b` = 1 + 5 + 5 = 11; inner ExpandedCall = 1 + 5 + 11 = 17;
        // outer ExpandedCall = 1 + 3 + 17 = 21.
        let nested = definitions(&[
            ("outer", &["a"], "inner(a + 1)"),
            ("inner", &["b"], "b + b"),
        ]);
        let expanded = expand(&parse_unresolved("outer(1 + 2)").unwrap(), &nested).unwrap();
        assert_eq!(expanded.pre_d034_nodes(None), 21);
        assert!(!expanded.exceeds_pre_d034_expansion());

        // Right-nested prelude `min`: 7 values = 2,913 nodes (loaded before D034);
        // 8 values = 8,745 nodes (capped at 4,097, refused before D034).
        let seven = parse("min(a, min(b, min(c, min(d, min(e, min(f, g))))))").unwrap();
        assert_eq!(seven.pre_d034_nodes(None), 2913);
        assert!(!seven.exceeds_pre_d034_expansion());
        assert_eq!(seven.first_release(), Release::Before1_1);
        assert!(!seven.has_form_after_rc11(true));

        let eight = parse("min(a, min(b, min(c, min(d, min(e, min(f, min(g, h)))))))").unwrap();
        assert_eq!(eight.pre_d034_nodes(None), MAX_EXPANDED_NODES + 1);
        assert!(eight.exceeds_pre_d034_expansion());
        // Size takes away only the rc.11 allowance (`has_form_after_rc11`);
        // it leaves `first_release`, so a bundle's reading does not change
        // (review of PR #559).
        assert_eq!(eight.first_release(), Release::Before1_1);
        assert!(eight.has_form_after_rc11(true));

        // Exact 4,096 vs 4,097 node boundary using `fn dbl(x) = x + x;`
        // (each nesting maps n -> 3n + 2: 1 -> 5 -> 17 -> 53 -> 161 -> 485 -> 1457).
        let dbl = definitions(&[("dbl", &["x"], "x + x")]);
        let d1 = "dbl(a)";
        let d2 = format!("dbl({d1})");
        let d3 = format!("dbl({d2})");
        let d4 = format!("dbl({d3})");
        let d5 = format!("dbl({d4})");
        let d6 = format!("dbl({d5})");
        let sum_4095 = format!("{d6} + {d6} + {d5} + {d5} + {d4} + {d2} + {d2} + {d1} + a + a");
        let exact_4096 =
            expand(&parse_unresolved(&format!("-({sum_4095})")).unwrap(), &dbl).unwrap();
        let exact_4097 = expand(
            &parse_unresolved(&format!("-(-({sum_4095}))")).unwrap(),
            &dbl,
        )
        .unwrap();
        assert_eq!(exact_4096.pre_d034_nodes(None), MAX_EXPANDED_NODES);
        assert!(!exact_4096.exceeds_pre_d034_expansion());
        assert_eq!(exact_4096.first_release(), Release::Before1_1);
        assert_eq!(exact_4097.pre_d034_nodes(None), MAX_EXPANDED_NODES + 1);
        assert!(exact_4097.exceeds_pre_d034_expansion());
        assert_eq!(exact_4097.first_release(), Release::Before1_1);
        assert!(exact_4097.has_form_after_rc11(true));

        // Deep 4^20 nesting saturates cleanly without overflowing usize.
        let spread = definitions(&[("spread", &["x"], "x + x + x + x")]);
        let mut deep = String::from("a");
        for _ in 0..20 {
            deep = format!("spread({deep})");
        }
        let deep_expanded = expand(&parse_unresolved(&deep).unwrap(), &spread).unwrap();
        assert_eq!(deep_expanded.pre_d034_nodes(None), MAX_EXPANDED_NODES + 1);
        assert!(deep_expanded.exceeds_pre_d034_expansion());
    }

    /// The standard library as a session under each defaults holds it: as it
    /// is, and with `min` and `max` read as choices (Caveat 2's).
    fn standard_under_each_defaults() -> [BTreeMap<String, FunctionDef>; 2] {
        let plain = crate::reactive::prelude_functions().unwrap();
        let mut chosen = plain.clone();
        read_min_and_max_as_choices(&mut chosen);
        [plain, chosen]
    }

    /// How many calls an expanded expression holds marked as choices.
    fn chosen_calls(expression: &Expr) -> usize {
        usize::from(matches!(expression.node, Node::ChosenCall(..)))
            + expression
                .children()
                .into_iter()
                .map(chosen_calls)
                .sum::<usize>()
    }

    /// Under Caveat 2's defaults a `min` or `max` that a program calls
    /// outside a function body is marked as a choice, and the mark changes
    /// nothing a loader or a release bound asks of the expression: its size,
    /// its depth, its type, what it reads and which releases read it are the
    /// call's. A call inside a function body and a fold's reducer are not
    /// marked.
    #[test]
    fn a_chosen_call_is_the_call_in_all_that_is_asked_before_it_is_evaluated() {
        let [plain, chosen] = standard_under_each_defaults();
        take_choice_read();
        for (source, marks) in [
            ("min(a, b)", 1),
            ("max(a, min(b, 3))", 2),
            // 2,913 nodes as releases before 1.5.0 expanded it.
            ("min(a, min(b, min(c, min(d, min(e, min(f, g))))))", 6),
            // More than those releases expanded.
            (
                "min(a, min(b, min(c, min(d, min(e, min(f, min(g, h)))))))",
                7,
            ),
            // `clamp` and `abs` call `min` and `max` in their own bodies.
            ("clamp(max(a, b), 0, min(c, 10)) + abs(min(a, -b))", 3),
            (
                "min(qualified(a, e, risk), latest(h)) + fold_history(h, max(a, limit), max)",
                2,
            ),
            (r#"if(min(a, b) < 2, time_text(max(0, a - b)), "none")"#, 2),
            ("clamp(a, 0, 10) + abs(b) + fold_history(h, 0, min)", 0),
        ] {
            let written = parse_unresolved(source).unwrap();
            let call = expand(&written, &plain).unwrap();
            assert!(!take_choice_read(), "{source}");
            assert_eq!(chosen_calls(&call), 0, "{source}");
            let marked = expand(&written, &chosen).unwrap();
            assert_eq!(take_choice_read(), marks > 0, "{source}");
            assert_eq!(chosen_calls(&marked), marks, "{source}");
            assert_eq!(marked == call, marks == 0, "{source}");

            assert_eq!(marked.depth, call.depth, "{source}");
            assert_eq!(marked.storage_usage(), call.storage_usage(), "{source}");
            assert_eq!(
                marked.pre_d034_nodes(None),
                call.pre_d034_nodes(None),
                "{source}"
            );
            assert_eq!(marked.first_release(), call.first_release(), "{source}");
            assert_eq!(marked.first_release(), Release::Before1_1, "{source}");
            for only_if in [false, true] {
                assert_eq!(
                    marked.has_form_after_rc11(only_if),
                    call.has_form_after_rc11(only_if),
                    "{source}"
                );
            }
            assert_eq!(marked.writes_only_if(), call.writes_only_if(), "{source}");
            let numeric: HashSet<String> = ["a", "b", "c", "d", "e", "f", "g", "h", "limit"]
                .into_iter()
                .map(String::from)
                .collect();
            let checked = |expression: &Expr| expression.validate(&numeric, &|_, _| Ok(()));
            assert_eq!(checked(&marked), checked(&call), "{source}");
            assert!(checked(&marked).is_ok(), "{source}");

            let reads = |expression: &Expr| {
                let mut reads = Reads::default();
                expression.collect_reads(&mut reads);
                reads
            };
            assert_eq!(reads(&marked), reads(&call), "{source}");
            let carried = |expression: &Expr| {
                let mut carried = Carried::default();
                expression.collect_carried(&mut carried);
                carried
            };
            assert_eq!(carried(&marked), carried(&call), "{source}");
            let grounded = |expression: &Expr| {
                let mut grounded = Grounded::default();
                expression.collect_grounded(&mut grounded);
                grounded
            };
            assert_eq!(grounded(&marked), grounded(&call), "{source}");
            let names = |collect: &dyn Fn(&Expr, &mut BTreeSet<String>)| {
                let (mut of_marked, mut of_call) = (BTreeSet::new(), BTreeSet::new());
                collect(&marked, &mut of_marked);
                collect(&call, &mut of_call);
                assert_eq!(of_marked, of_call, "{source}");
            };
            names(&|expression, names| expression.collect_sources(names));
            names(&|expression, names| expression.collect_histories(names));
            names(&|expression, names| expression.qualified_unconditionally(names));
            names(&|expression, names| {
                let mut reads = BTreeSet::new();
                expression.collect_unguarded_reads(&BTreeSet::new(), &mut reads);
                names.extend(reads);
            });
            names(&|expression, names| {
                let mut records = BTreeSet::new();
                expression.collect_record_reads(&mut records);
                names.extend(
                    records
                        .into_iter()
                        .map(|(kind, name)| format!("{kind} {name}")),
                );
            });
            names(&|expression, names| {
                let (mut tested, mut bases) = (BTreeSet::new(), BTreeSet::new());
                expression.collect_withdrawal_reads(&mut tested, &mut bases);
                names.extend(tested.into_iter().map(|name| format!("tested {name}")));
                names.extend(bases.into_iter().map(|name| format!("basis {name}")));
            });
            names(&|expression, names| {
                let (mut examined, mut extras) = (BTreeSet::new(), BTreeSet::new());
                expression.collect_caveat_reads(&mut examined, &mut extras);
                names.extend(examined);
                names.extend(
                    extras
                        .into_iter()
                        .map(|(caveat, evidence)| format!("{caveat} {evidence}")),
                );
            });
            for word in ["a", "risk", "h", "nothing"] {
                assert_eq!(marked.mentions(word), call.mentions(word), "{source}");
            }

            // Renamed for a procedure's call and expanded again, a chosen
            // call stays one, at the size it was.
            let renames: HashMap<String, String> =
                [("a".to_string(), "z".to_string())].into_iter().collect();
            let renamed = marked.rename_symbols(&renames);
            assert_eq!(chosen_calls(&renamed), marks, "{source}");
            assert_eq!(renamed.mentions("z"), marked.mentions("a"), "{source}");
            let again = expand(&marked, &chosen).unwrap();
            take_choice_read();
            assert_eq!(again, marked, "{source}");
        }
    }

    /// The expansion limit falls at the same size under either defaults: a
    /// chosen call is built node for node as the call is, and its mark is no
    /// node.
    #[test]
    fn a_chosen_call_expands_to_the_size_of_the_call() {
        fn balanced(leaves: usize) -> String {
            if leaves == 1 {
                "x".into()
            } else {
                format!(
                    "({} + {})",
                    balanced(leaves / 2),
                    balanced(leaves - leaves / 2)
                )
            }
        }
        let [mut plain, mut chosen] = standard_under_each_defaults();
        for functions in [&mut plain, &mut chosen] {
            for (name, leaves) in [("wide", 100), ("pad", 51)] {
                functions.insert(
                    name.into(),
                    FunctionDef {
                        name: name.into(),
                        parameters: vec!["x".into()],
                        body: parse_unresolved(&balanced(leaves)).unwrap(),
                        choice: None,
                    },
                );
            }
            validate_functions(functions).unwrap();
        }
        // Nineteen `wide(min(a, b))`, each 1 + 8 + 199 nodes, their sum with
        // `pad(a)`, 1 + 1 + 101 nodes, and the nineteen additions: 4,093.
        let sum = format!("{}pad(a)", "wide(min(a, b)) + ".repeat(19));
        let mut limit = None;
        for negations in 0..=8 {
            let source = format!("{}({sum}){}", "-(".repeat(negations), ")".repeat(negations));
            let written = parse_unresolved(&source).unwrap();
            let call = expand(&written, &plain);
            let marked = expand(&written, &chosen);
            assert_eq!(call.is_ok(), marked.is_ok(), "{negations} negations");
            match (&call, &marked) {
                (Ok(call), Ok(marked)) => {
                    assert_eq!(chosen_calls(marked), 19);
                    assert_eq!(call.storage_usage(), marked.storage_usage());
                    assert_eq!(call.storage_usage().0, 4_093 + negations);
                }
                (Err(call), Err(marked)) => {
                    assert_eq!(call, marked);
                    assert!(call.contains("expansion limit"), "{call}");
                    limit.get_or_insert(negations);
                }
                _ => unreachable!(),
            }
        }
        take_choice_read();
        assert_eq!(limit, Some(4), "4,093 + 3 = 4,096 nodes still expand");
    }

    /// A chosen call comes to the call's value and charges an evaluation
    /// what the call charges. Its lineage is the call's: both arguments.
    /// Its grounds are those of the argument it returns, the second on a
    /// tie, where the call's are both arguments'.
    #[test]
    fn a_chosen_call_rests_on_the_argument_it_returns_and_costs_what_the_call_costs() {
        let [plain, chosen] = standard_under_each_defaults();
        let numbers = |name: &str| -> Result<Option<Tracked<f64>>, EvalError> {
            let (value, evidence) = match name {
                "one" => (1.0, "e_one"),
                "two" => (2.0, "e_two"),
                "uno" => (1.0, "e_uno"),
                "flag" => (1.0, "e_flag"),
                _ => return Ok(None),
            };
            Tracked::new(value, provenance(&[evidence], &[])).map(Some)
        };
        let predicate = |_: &str, _: &str| -> Result<Tracked<bool>, EvalError> {
            Err("no predicate is asked".into())
        };
        let qualify = |evidence: &str, caveats: &[String]| -> Result<Provenance, EvalError> {
            Provenance::from_names([evidence.to_string()], caveats.iter().cloned())
        };
        let history = |_: &str, _: HistoryRead| -> Result<Tracked<f64>, EvalError> {
            Err("no history is read".into())
        };
        let identifiers = |_: f64| -> Result<String, String> { Err("no identifier".into()) };
        let host = ClosureHost {
            numbers: &numbers,
            predicate: &predicate,
            qualify: &qualify,
            history: &history,
            identifiers: &identifiers,
        };
        // The nodes an evaluation visits: the least budget it succeeds on.
        let cost = |expression: &Expr, grounds: bool| {
            (1..=64)
                .find(|budget| {
                    expression
                        .evaluate_with_host(&host, grounds, MAX_EVALUATED_NODES - budget)
                        .is_ok()
                })
                .expect("the expression visits at most 64 nodes")
        };
        let rests = |evidence: &[&str]| provenance(evidence, &[]);
        for (source, value, lineage, call_grounds, chosen_grounds) in [
            (
                "min(one, two)",
                1.0,
                rests(&["e_one", "e_two"]),
                rests(&["e_one", "e_two"]),
                rests(&["e_one"]),
            ),
            (
                "max(one, two)",
                2.0,
                rests(&["e_one", "e_two"]),
                rests(&["e_one", "e_two"]),
                rests(&["e_two"]),
            ),
            // A tie returns the second argument.
            (
                "min(one, uno)",
                1.0,
                rests(&["e_one", "e_uno"]),
                rests(&["e_one", "e_uno"]),
                rests(&["e_uno"]),
            ),
            (
                "max(uno, one)",
                1.0,
                rests(&["e_one", "e_uno"]),
                rests(&["e_one", "e_uno"]),
                rests(&["e_one"]),
            ),
            // The inner choices are made first: the outer one returns what
            // one of them returned.
            (
                "max(min(one, two), min(two, uno)) + 0",
                1.0,
                rests(&["e_one", "e_two", "e_uno"]),
                rests(&["e_one", "e_two", "e_uno"]),
                rests(&["e_uno"]),
            ),
            // The caveat of the argument that is not returned stays in the
            // lineage and leaves the grounds.
            (
                "min(qualified(two, e_note, risk), one)",
                1.0,
                provenance(&["e_note", "e_one", "e_two"], &["risk"]),
                provenance(&["e_note", "e_one", "e_two"], &["risk"]),
                rests(&["e_one"]),
            ),
            (
                "max(qualified(two, e_note, risk), one)",
                2.0,
                provenance(&["e_note", "e_one", "e_two"], &["risk"]),
                provenance(&["e_note", "e_one", "e_two"], &["risk"]),
                provenance(&["e_note", "e_two"], &["risk"]),
            ),
            // Inside a function's body the call has plain numbers to choose
            // between, and every argument of the function is its grounds.
            (
                "clamp(one, two, two)",
                2.0,
                rests(&["e_one", "e_two"]),
                rests(&["e_one", "e_two"]),
                rests(&["e_one", "e_two"]),
            ),
            // A condition that only chooses is no grounds under either.
            (
                "only_if(min(flag, two) > 0, max(one, two))",
                2.0,
                rests(&["e_flag", "e_one", "e_two"]),
                rests(&["e_one", "e_two"]),
                rests(&["e_two"]),
            ),
        ] {
            let written = parse_unresolved(source).unwrap();
            let call = expand(&written, &plain).unwrap();
            let marked = expand(&written, &chosen).unwrap();
            take_choice_read();
            for (expression, grounds) in [(&call, &call_grounds), (&marked, &chosen_grounds)] {
                let read = expression.evaluate_with_host(&host, false, 0).unwrap();
                assert_eq!(read.value, Value::Number(value), "{source}");
                assert_eq!(read.provenance, lineage, "{source}");
                let rested = expression.evaluate_with_host(&host, true, 0).unwrap();
                assert_eq!(rested.value, Value::Number(value), "{source}");
                assert_eq!(&rested.provenance, grounds, "{source}");
            }
            for grounds in [false, true] {
                assert_eq!(cost(&marked, grounds), cost(&call, grounds), "{source}");
            }
        }
    }
}
