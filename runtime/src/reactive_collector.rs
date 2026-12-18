//! Draft withdrawal collection. Exact references veto only additional
//! departures; they never become ordinary pins. Owners make record-local
//! metadata conditional, so an unreachable cycle cannot root itself.
//!
//! Only dynamic occurrences of windowed reading streams and windowed renewable
//! evidence can ever be collected (`collector_target`), so the indexes store
//! only edges pointing to those targets while still keeping every live owner
//! that references one. Until a standing withdrawal names a `collector_target`,
//! the collector stays inactive and keeps empty indexes; the first such
//! withdrawal builds the indexes lazily from the session right before
//! collection, and rollback simply drops the copied session.
//!
//! An event decides collection from what it changed. Only an eligible record
//! whose every pin is a withdrawal pin, and whose every holder is an eligible
//! record or departs in `D0`, can be collected: it is *unsupported*. Every
//! other eligible record is a root. Such a record is a key of `reasons`, so an
//! event with no standing withdrawal collects nothing and traces nothing. A
//! record that becomes unreachable lost support in this event, at the last
//! break of every root path it had, and the record just past that break is
//! unsupported: a reason that lost a pin, lost a holder, or retired, or one
//! that a record departing in `D0` held. Those reasons are the seeds. A seed
//! that a supported record holds is reached, with all it reaches, so only the
//! other seeds are traced, and the search stays among unsupported records. A
//! holder that retires breaks no path unless it is unsupported itself, and
//! then it is a reason that retired; a record becomes a reason only while it
//! is current, so becoming one is never a loss. The indexes are written in
//! place inside the event's transaction, with a log that undoes a refusal
//! exactly.
use super::*;

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum CollectorOwner {
    State(Name),
    Record(Name),
    Stream(Name),
    Series(Name),
    Graph(Name),
    Pending(Name),
}

impl CollectorOwner {
    fn record(&self) -> Option<&str> {
        match self {
            Self::Record(name) | Self::Graph(name) => Some(name.as_str()),
            _ => None,
        }
    }
}

// Keep the common low-degree indexes compact without making high-degree
// mutation linear. All forms have the same sorted, unique iteration order;
// canonical promotion/demotion also makes equality independent of history.
const SMALL_REFERENCE_LIMIT: usize = 8;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
enum CollectorSet<T> {
    #[default]
    Empty,
    One(T),
    Small(Vec<T>),
    Many(BTreeSet<T>),
}

impl<T: Ord> CollectorSet<T> {
    fn len(&self) -> usize {
        match self {
            Self::Empty => 0,
            Self::One(_) => 1,
            Self::Small(values) => values.len(),
            Self::Many(values) => values.len(),
        }
    }

    fn is_empty(&self) -> bool {
        matches!(self, Self::Empty)
    }

    fn iter(&self) -> impl Iterator<Item = &T> {
        let (small, many): (&[T], Option<&BTreeSet<T>>) = match self {
            Self::Empty => (&[], None),
            Self::One(value) => (std::slice::from_ref(value), None),
            Self::Small(values) => (values, None),
            Self::Many(values) => (&[], Some(values)),
        };
        small.iter().chain(many.into_iter().flatten())
    }

    fn contains<Q>(&self, value: &Q) -> bool
    where
        T: std::borrow::Borrow<Q>,
        Q: Ord + ?Sized,
    {
        match self {
            Self::Empty => false,
            Self::One(existing) => existing.borrow() == value,
            Self::Small(values) => values
                .binary_search_by(|existing| existing.borrow().cmp(value))
                .is_ok(),
            Self::Many(values) => values.contains(value),
        }
    }

    /// The set of `values`, given in any order and with repeats. Sorted once,
    /// so a large set is built in one pass, not by one insertion per value;
    /// the form is the one inserting them one by one gives.
    fn from_unsorted(mut values: Vec<T>) -> Self {
        values.sort();
        values.dedup();
        match values.len() {
            0 => Self::Empty,
            1 => Self::One(values.pop().expect("one value")),
            len if len <= SMALL_REFERENCE_LIMIT => Self::Small(values),
            _ => Self::Many(values.into_iter().collect()),
        }
    }

    fn insert(&mut self, value: T) -> bool {
        match self {
            Self::Empty => *self = Self::One(value),
            Self::One(existing) if *existing == value => return false,
            Self::One(_) => {
                let Self::One(existing) = std::mem::take(self) else {
                    unreachable!()
                };
                let pair = if existing < value {
                    [existing, value]
                } else {
                    [value, existing]
                };
                *self = Self::Small(Vec::from(pair));
            }
            Self::Small(values) => match values.binary_search(&value) {
                Ok(_) => return false,
                Err(index) if values.len() < SMALL_REFERENCE_LIMIT => values.insert(index, value),
                Err(_) => {
                    let mut many: BTreeSet<_> = std::mem::take(values).into_iter().collect();
                    many.insert(value);
                    *self = Self::Many(many);
                }
            },
            Self::Many(values) => return values.insert(value),
        }
        true
    }

    fn remove<Q>(&mut self, value: &Q) -> bool
    where
        T: std::borrow::Borrow<Q>,
        Q: Ord + ?Sized,
    {
        match self {
            Self::Empty => false,
            Self::One(existing) => {
                if <T as std::borrow::Borrow<Q>>::borrow(existing) != value {
                    return false;
                }
                *self = Self::Empty;
                true
            }
            Self::Small(values) => {
                let Ok(index) = values.binary_search_by(|existing| existing.borrow().cmp(value))
                else {
                    return false;
                };
                values.remove(index);
                if values.len() == 1 {
                    *self = Self::One(values.pop().unwrap());
                }
                true
            }
            Self::Many(values) => {
                if !values.remove(value) {
                    return false;
                }
                if values.len() == SMALL_REFERENCE_LIMIT {
                    *self = Self::Small(std::mem::take(values).into_iter().collect());
                }
                true
            }
        }
    }
}

impl<T: Ord> Extend<T> for CollectorSet<T> {
    fn extend<I: IntoIterator<Item = T>>(&mut self, values: I) {
        for value in values {
            self.insert(value);
        }
    }
}

impl<T: Ord> FromIterator<T> for CollectorSet<T> {
    fn from_iter<I: IntoIterator<Item = T>>(values: I) -> Self {
        let mut references = Self::default();
        references.extend(values);
        references
    }
}

#[cfg(test)]
impl<T: Ord, const N: usize> From<[T; N]> for CollectorSet<T> {
    fn from(values: [T; N]) -> Self {
        values.into_iter().collect()
    }
}

/// Diagnostics describe the last accepted event, not rejected attempts.
#[cfg(feature = "collector-metrics")]
#[derive(Debug, Copy, Clone, Default, PartialEq, Eq, Serialize)]
pub struct WithdrawalCollectionMetrics {
    /// Owners whose references the event changed and that were read again.
    pub dirty_owners: usize,
    /// Names read to keep the indexes: those owners' references, scheduled
    /// guards, relations, and the holders of departing records.
    pub references_scanned: usize,
    /// Unsupported records the search visited: the seeds it traced and the
    /// unsupported records connected to them. A seed a supported record
    /// holds is not visited.
    pub vertices_visited: usize,
    /// Holder and reference edges the search followed, including those of
    /// the pass that finds what a root reaches.
    pub edges_visited: usize,
    /// Seeds checked: the reasons that lost a pin or a holder or retired,
    /// and those a record departing in `D0` held.
    pub candidates_examined: usize,
    /// Records collection added to the batch.
    pub collected: usize,
    /// Live work-set entries at most, not heap bytes.
    pub peak_work_items: usize,
}

#[derive(Debug, Default)]
pub(super) struct WithdrawalCollector {
    /// Whether the reference indexes are built and kept current. Stays false
    /// until the session first reaches collection with a standing withdrawal
    /// whose reason is a `collector_target`.
    active: bool,
    /// Set when a `collector_target` withdrawal reason is added while inactive,
    /// so `collect_withdrawals` checks `withdrawal_reasons` only then.
    pending_activation: bool,
    owners: Arc<BTreeMap<CollectorOwner, CollectorSet<Name>>>,
    incoming: Arc<BTreeMap<Name, CollectorSet<CollectorOwner>>>,
    // Only multiplicity is needed to distinguish withdrawal pins from roots.
    // Exact subject -> reason identities remain in withdrawal_reasons and
    // Record owner references, and in the authoritative withdrawal records.
    reasons: Arc<BTreeMap<Name, usize>>,
    pending: Arc<BTreeMap<String, BTreeMap<Name, usize>>>,
    dirty: BTreeSet<CollectorOwner>,
    /// Withdrawal reasons that lost a pin or a holder, or retired, since the
    /// last collection: each may be unsupported now. Only a reason can be
    /// unsupported, so a loss of any other record is not kept.
    queued: BTreeSet<Name>,
    /// While an event runs, what it wrote, so a refusal puts it back. Not
    /// state: equality leaves it out.
    transaction: Option<Box<Transaction>>,
    #[cfg(feature = "collector-metrics")]
    metrics: WithdrawalCollectionMetrics,
}

impl PartialEq for WithdrawalCollector {
    fn eq(&self, other: &Self) -> bool {
        #[cfg(feature = "collector-metrics")]
        if self.metrics != other.metrics {
            return false;
        }
        self.active == other.active
            && self.pending_activation == other.pending_activation
            && self.owners == other.owners
            && self.incoming == other.incoming
            && self.reasons == other.reasons
            && self.pending == other.pending
            && self.dirty == other.dirty
            && self.queued == other.queued
    }
}

impl Eq for WithdrawalCollector {}

/// A copy shares the indexes, so the first write to one copies it. The copy
/// has no transaction: only the session an event runs in commits or rolls it
/// back. A session copied while an event runs is a debug check's, read and
/// dropped; the session that replaces this one at the end of an event is the
/// one the event ran in.
impl Clone for WithdrawalCollector {
    fn clone(&self) -> Self {
        Self {
            active: self.active,
            pending_activation: self.pending_activation,
            owners: Arc::clone(&self.owners),
            incoming: Arc::clone(&self.incoming),
            reasons: Arc::clone(&self.reasons),
            pending: Arc::clone(&self.pending),
            dirty: self.dirty.clone(),
            queued: self.queued.clone(),
            transaction: None,
            #[cfg(feature = "collector-metrics")]
            metrics: self.metrics,
        }
    }
}

/// An event's writes to the collector, from `begin`: the indexes are written
/// in place, and `rollback` undoes each write in reverse order. The work
/// queues and diagnostics are small between events and kept whole.
#[derive(Debug)]
struct Transaction {
    undo: Vec<Undo>,
    dirty: BTreeSet<CollectorOwner>,
    queued: BTreeSet<Name>,
    #[cfg(feature = "collector-metrics")]
    metrics: WithdrawalCollectionMetrics,
    /// Debug builds: a copy of the whole collector, which a rollback must
    /// give back exactly.
    #[cfg(debug_assertions)]
    before: WithdrawalCollector,
}

/// One write, as what undoes it.
#[derive(Debug)]
enum Undo {
    /// The owner held this set, or nothing, before.
    Owner(CollectorOwner, Option<CollectorSet<Name>>),
    /// The owner gained this reference.
    OwnerGained(CollectorOwner, Name),
    /// The owner lost this reference and still holds others.
    OwnerLost(CollectorOwner, Name),
    /// The record gained this holder.
    Gained(Name, CollectorOwner),
    /// The record lost this holder.
    Lost(Name, CollectorOwner),
    /// The record's holders, removed whole.
    Incoming(Name, CollectorSet<CollectorOwner>),
    /// So many withdrawals named the reason, or none.
    Reason(Name, Option<usize>),
    /// The pending target's references, or none.
    Pending(String, Option<BTreeMap<Name, usize>>),
}

fn log(transaction: &mut Option<Box<Transaction>>, undo: Undo) {
    if let Some(transaction) = transaction {
        transaction.undo.push(undo);
    }
}

macro_rules! metric {
    ($collector:expr, $field:ident, $count:expr) => {
        #[cfg(feature = "collector-metrics")]
        {
            $collector.metrics.$field += $count;
        }
    };
}

impl WithdrawalCollector {
    pub(super) fn is_active(&self) -> bool {
        self.active
    }

    /// Start an event's transaction. The session moves its collector into
    /// the event instead of copying it, so the indexes are written in place;
    /// every write from here is logged until `commit` or `rollback`.
    pub(super) fn begin(&mut self) {
        debug_assert!(self.transaction.is_none(), "one transaction at a time");
        self.transaction = Some(Box::new(Transaction {
            undo: Vec::new(),
            dirty: self.dirty.clone(),
            queued: self.queued.clone(),
            #[cfg(feature = "collector-metrics")]
            metrics: self.metrics,
            #[cfg(debug_assertions)]
            before: self.deep_copy(),
        }));
    }

    /// The event was accepted: what its writes replaced is dropped.
    pub(super) fn commit(&mut self) {
        self.transaction = None;
    }

    /// The event was refused: undo its writes, newest first, and restore the
    /// queues and diagnostics, so the collector is exactly as it was.
    pub(super) fn rollback(&mut self) {
        let Some(transaction) = self.transaction.take() else {
            return;
        };
        let transaction = *transaction;
        for undo in transaction.undo.into_iter().rev() {
            match undo {
                Undo::Owner(owner, previous) => {
                    let owners = Arc::make_mut(&mut self.owners);
                    match previous {
                        Some(references) => owners.insert(owner, references),
                        None => owners.remove(&owner),
                    };
                }
                Undo::OwnerGained(owner, name) => {
                    let owners = Arc::make_mut(&mut self.owners);
                    let references = owners.get_mut(&owner).expect("a logged reference");
                    references.remove(&name);
                    if references.is_empty() {
                        owners.remove(&owner);
                    }
                }
                Undo::OwnerLost(owner, name) => {
                    Arc::make_mut(&mut self.owners)
                        .entry(owner)
                        .or_default()
                        .insert(name);
                }
                Undo::Gained(name, owner) => {
                    let incoming = Arc::make_mut(&mut self.incoming);
                    let holders = incoming.get_mut(&name).expect("a logged holder");
                    holders.remove(&owner);
                    if holders.is_empty() {
                        incoming.remove(&name);
                    }
                }
                Undo::Lost(name, owner) => {
                    Arc::make_mut(&mut self.incoming)
                        .entry(name)
                        .or_default()
                        .insert(owner);
                }
                Undo::Incoming(name, holders) => {
                    Arc::make_mut(&mut self.incoming).insert(name, holders);
                }
                Undo::Reason(name, previous) => {
                    let reasons = Arc::make_mut(&mut self.reasons);
                    match previous {
                        Some(count) => reasons.insert(name, count),
                        None => reasons.remove(&name),
                    };
                }
                Undo::Pending(target, previous) => {
                    let pending = Arc::make_mut(&mut self.pending);
                    match previous {
                        Some(references) => pending.insert(target, references),
                        None => pending.remove(&target),
                    };
                }
            }
        }
        self.dirty = transaction.dirty;
        self.queued = transaction.queued;
        #[cfg(feature = "collector-metrics")]
        {
            self.metrics = transaction.metrics;
        }
        #[cfg(debug_assertions)]
        debug_assert!(
            *self == transaction.before,
            "a refused event leaves the withdrawal collector exactly as it was"
        );
    }

    /// Debug builds and tests: a copy that shares no index with this
    /// collector, so the transaction still writes its own indexes in place.
    #[cfg(any(debug_assertions, test))]
    fn deep_copy(&self) -> Self {
        Self {
            active: self.active,
            pending_activation: self.pending_activation,
            owners: Arc::new((*self.owners).clone()),
            incoming: Arc::new((*self.incoming).clone()),
            reasons: Arc::new((*self.reasons).clone()),
            pending: Arc::new((*self.pending).clone()),
            dirty: self.dirty.clone(),
            queued: self.queued.clone(),
            transaction: None,
            #[cfg(feature = "collector-metrics")]
            metrics: self.metrics,
        }
    }

    /// A pin `record` had was released. Only a withdrawal reason can be left
    /// with withdrawal pins alone, so only a reason is queued.
    pub(super) fn released(&mut self, record: &str) {
        self.queue_reason(record);
    }

    /// `record` retired, so it is eligible now. Only a reason can be
    /// unsupported, and a retired record never becomes one, so only a reason
    /// is queued. What it holds lost nothing unless it is unsupported itself:
    /// a supported holder still roots what it references, and one departing
    /// in `D0` is a seed of its own.
    pub(super) fn retired(&mut self, record: &str) {
        self.queue_reason(record);
    }

    fn queue_reason(&mut self, record: &str) {
        if let Some((name, _)) = self.reasons.get_key_value(record) {
            self.queued.insert(name.clone());
        }
    }

    /// The name already indexed for `name`, so copies share its text, or a
    /// new one.
    fn name(&self, name: &str) -> Name {
        self.incoming
            .get_key_value(name)
            .map(|(name, _)| name.clone())
            .or_else(|| {
                self.reasons
                    .get_key_value(name)
                    .map(|(name, _)| name.clone())
            })
            .unwrap_or_else(|| name.into())
    }

    fn replace(&mut self, owner: CollectorOwner, references: CollectorSet<Name>) {
        // Compare borrowed sets before any write, including when this owner
        // has no references. Keep the old set borrowed for the diff too.
        let previous = self.owners.get(&owner);
        if previous.map_or(references.is_empty(), |previous| previous == &references) {
            return;
        }
        let mut gained = Vec::new();
        let mut lost = Vec::new();
        {
            // Both iterators are ordered. Merge once instead of looking up
            // each old/new member again when an owner has many references.
            let mut before = previous.into_iter().flat_map(CollectorSet::iter).peekable();
            let mut after = references.iter().peekable();
            loop {
                let order = match (before.peek(), after.peek()) {
                    (Some(old), Some(new)) => old.cmp(new),
                    (Some(_), None) => std::cmp::Ordering::Less,
                    (None, Some(_)) => std::cmp::Ordering::Greater,
                    (None, None) => break,
                };
                match order {
                    std::cmp::Ordering::Less => lost.push(before.next().unwrap().clone()),
                    std::cmp::Ordering::Greater => gained.push(after.next().unwrap().clone()),
                    std::cmp::Ordering::Equal => {
                        before.next();
                        after.next();
                    }
                }
            }
        }
        let incoming = Arc::make_mut(&mut self.incoming);
        for name in gained {
            incoming
                .entry(name.clone())
                .or_default()
                .insert(owner.clone());
            log(&mut self.transaction, Undo::Gained(name, owner.clone()));
        }
        for name in lost {
            let holders = incoming.get_mut(&name).expect("indexed reference");
            holders.remove(&owner);
            if holders.is_empty() {
                incoming.remove(&name);
            }
            // A reason that loses a holder may be left unsupported.
            if self.reasons.contains_key(&name) {
                self.queued.insert(name.clone());
            }
            log(&mut self.transaction, Undo::Lost(name, owner.clone()));
        }
        let owners = Arc::make_mut(&mut self.owners);
        let previous = if references.is_empty() {
            owners.remove(&owner)
        } else {
            owners.insert(owner.clone(), references)
        };
        log(&mut self.transaction, Undo::Owner(owner, previous));
    }

    /// Add `names` to what `owner` references. Only a name it does not hold
    /// yet is written, so the work is what changes, not what the owner holds.
    fn extend<'a>(&mut self, owner: &CollectorOwner, names: impl IntoIterator<Item = &'a str>) {
        for name in names {
            if self
                .owners
                .get(owner)
                .is_some_and(|references| references.contains(name))
            {
                continue;
            }
            let name = self.name(name);
            Arc::make_mut(&mut self.owners)
                .entry(owner.clone())
                .or_default()
                .insert(name.clone());
            log(
                &mut self.transaction,
                Undo::OwnerGained(owner.clone(), name.clone()),
            );
            Arc::make_mut(&mut self.incoming)
                .entry(name.clone())
                .or_default()
                .insert(owner.clone());
            log(&mut self.transaction, Undo::Gained(name, owner.clone()));
        }
    }

    pub(super) fn withdrawal(&mut self, subject: &str, reason: &str, add: bool) {
        let name = self
            .reasons
            .get_key_value(reason)
            .map_or_else(|| reason.into(), |(name, _)| name.clone());
        let reasons = Arc::make_mut(&mut self.reasons);
        let previous = reasons.get(reason).copied();
        // Callers add only the first withdrawal of a subject, and remove only
        // after removing its authoritative subject -> reason entry. Duplicate
        // language effects therefore never increment this derived count.
        if add {
            reasons.insert(name.clone(), previous.unwrap_or(0) + 1);
        } else {
            let count = previous.expect("indexed withdrawal reason");
            if count == 1 {
                reasons.remove(reason);
            } else {
                reasons.insert(name.clone(), count - 1);
            }
        }
        log(&mut self.transaction, Undo::Reason(name, previous));
        self.dirty.insert(CollectorOwner::Record(subject.into()));
        // An added reason is not queued: a withdrawal names its reason's
        // current occurrence, which is not eligible, so nothing it gains can
        // leave it unsupported. If it retires later in this event, `retired`
        // queues it then.
    }

    fn peak(&mut self, count: usize) {
        #[cfg(feature = "collector-metrics")]
        {
            self.metrics.peak_work_items = self.metrics.peak_work_items.max(count);
        }
        #[cfg(not(feature = "collector-metrics"))]
        let _ = count;
    }

    /// The references of `record`'s own owners (`Record` and `Graph`) that are
    /// withdrawal reasons: the only records its retirement or departure can
    /// leave unsupported. Read from whichever side is smaller.
    fn reason_references(&self, record: &Name) -> Vec<Name> {
        let mut found = Vec::new();
        for owner in [
            CollectorOwner::Record(record.clone()),
            CollectorOwner::Graph(record.clone()),
        ] {
            let Some(references) = self.owners.get(&owner) else {
                continue;
            };
            if references.len() <= self.reasons.len() {
                found.extend(
                    references
                        .iter()
                        .filter(|name| self.reasons.contains_key(*name))
                        .cloned(),
                );
            } else {
                found.extend(
                    self.reasons
                        .keys()
                        .filter(|reason| {
                            self.incoming
                                .get(*reason)
                                .is_some_and(|holders| holders.contains(&owner))
                        })
                        .cloned(),
                );
            }
        }
        found
    }

    fn forget(&mut self, departing: &BTreeMap<String, (String, u64)>) {
        // Compaction removes exactly these names from all surviving holders.
        // Visit their inverse references instead of scanning the session.
        for record in departing.keys() {
            // Unrelated departures must not copy the shared reverse index
            // merely to remove a key that is absent from it.
            if !self.incoming.contains_key(record.as_str()) {
                continue;
            }
            let (name, holders) = Arc::make_mut(&mut self.incoming)
                .remove_entry(record.as_str())
                .expect("checked above");
            for owner in holders.iter() {
                metric!(self, references_scanned, 1);
                if let CollectorOwner::Pending(target) = owner {
                    if self
                        .pending
                        .get(target.as_str())
                        .is_some_and(|references| references.contains_key(record.as_str()))
                    {
                        let pending = Arc::make_mut(&mut self.pending);
                        let references = pending.get_mut(target.as_str()).expect("checked above");
                        let previous = references.clone();
                        references.remove(record.as_str());
                        if references.is_empty() {
                            pending.remove(target.as_str());
                        }
                        log(
                            &mut self.transaction,
                            Undo::Pending(target.to_string(), Some(previous)),
                        );
                    }
                }
                let Some(references) = self.owners.get(owner) else {
                    continue;
                };
                if !references.contains(record.as_str()) {
                    continue;
                }
                let owners = Arc::make_mut(&mut self.owners);
                if references_len(owners, owner) == 1 {
                    let previous = owners.remove(owner);
                    log(&mut self.transaction, Undo::Owner(owner.clone(), previous));
                } else {
                    owners
                        .get_mut(owner)
                        .expect("checked above")
                        .remove(record.as_str());
                    log(
                        &mut self.transaction,
                        Undo::OwnerLost(owner.clone(), name.clone()),
                    );
                }
            }
            log(&mut self.transaction, Undo::Incoming(name, holders));
        }
        for record in departing.keys() {
            self.replace(
                CollectorOwner::Record(record.as_str().into()),
                CollectorSet::default(),
            );
            self.replace(
                CollectorOwner::Graph(record.as_str().into()),
                CollectorSet::default(),
            );
        }
        self.dirty.clear();
        // Every affected component was considered against the full prospective
        // batch already; no established work is deferred to a later event.
        self.queued.clear();
    }
}

fn references_len(
    owners: &BTreeMap<CollectorOwner, CollectorSet<Name>>,
    owner: &CollectorOwner,
) -> usize {
    owners.get(owner).map_or(0, CollectorSet::len)
}

impl ReactiveSession {
    #[cfg(feature = "collector-metrics")]
    pub fn withdrawal_collection_metrics(&self) -> WithdrawalCollectionMetrics {
        self.collector.metrics
    }

    pub(super) fn collector_begin(&mut self) {
        #[cfg(feature = "collector-metrics")]
        {
            self.collector.metrics = WithdrawalCollectionMetrics::default();
        }
    }

    /// Whether `name` can ever be collected: a non-journal dynamic occurrence
    /// of a windowed reading stream or windowed renewable evidence. Declarations
    /// (including a node literally named `foo@2` beside renewable `foo`, D102),
    /// a renewable's first occurrence, non-windowed histories, decision
    /// revisions, and journal entries can never be collected.
    pub(super) fn collector_target(&self, name: &str) -> bool {
        !self.journal_entry_name(name)
            && self.record_parts(name).is_some_and(|(history, _)| {
                self.windows.contains(history) && !self.decision_series.contains_key(history)
            })
    }

    fn has_collectible_withdrawal_reason(&self) -> bool {
        self.withdrawal_reasons
            .values()
            .any(|reason| self.collector_target(reason))
    }

    pub(super) fn collector_withdrawal(&mut self, subject: &str, reason: &str, add: bool) {
        if !self.collector_target(reason) {
            return;
        }
        if !self.collector.active {
            if add {
                self.collector.pending_activation = true;
            }
            return;
        }
        self.collector.withdrawal(subject, reason, add);
    }

    /// Queues an owner whose references may have changed for a recount at
    /// the next collection. Inactive collectors (including unwindowed programs)
    /// do not even build the owner.
    pub(super) fn collector_dirty(&mut self, owner: impl FnOnce(&Self) -> CollectorOwner) {
        if self.collector.active {
            let owner = owner(self);
            self.collector.dirty.insert(owner);
        }
    }

    pub(super) fn collector_effect(&mut self, effect: &Effect) {
        if !self.collector.active {
            return;
        }
        let owner = match effect {
            Effect::Set { name, .. } | Effect::Unset { name } => {
                CollectorOwner::State(name.as_str().into())
            }
            Effect::Sample { stream, .. } => {
                let dirty = &mut self.collector.dirty;
                dirty.insert(CollectorOwner::Stream(stream.as_str().into()));
                if let Some(current) = self.reading_streams[stream].current.as_deref() {
                    dirty.insert(CollectorOwner::Record(current.into()));
                }
                return;
            }
            Effect::Qualify {
                evidence,
                latest: true,
                ..
            } => match self.latest_target(evidence) {
                Some(name) => CollectorOwner::Record(name.into()),
                None => return,
            },
            Effect::Reveal { evidence, .. }
            | Effect::Observe { evidence }
            | Effect::Renew { evidence }
            | Effect::Reinstate { evidence, .. }
            | Effect::Qualify { evidence, .. } => {
                CollectorOwner::Record(self.occurrence(evidence).into())
            }
            Effect::Examine { caveat, .. } => CollectorOwner::Record(caveat.as_str().into()),
            // `resolve` marks the exact revision `CollectorOwner::Record(id)`
            // dirty itself so a departing revision releases its outcome's
            // lineage in the same batch (spec/caveat-decision-windows-0.1.md).
            Effect::Resolve(_) => return,
            Effect::Commit { action, .. } | Effect::Reopen { action, .. } => {
                self.collector
                    .dirty
                    .insert(CollectorOwner::Series(action.as_str().into()));
                let current = self
                    .decision_series
                    .get(action)
                    .and_then(|series| series.current.as_deref())
                    .unwrap_or(action);
                CollectorOwner::Record(current.into())
            }
            Effect::Withdraw {
                target: EvidenceSelector::Every(name),
                ..
            } => {
                for occurrence in self.every_occurrence(name).unwrap_or_default() {
                    self.collector
                        .dirty
                        .insert(CollectorOwner::Record(occurrence.into()));
                }
                return;
            }
            Effect::Withdraw { target, .. } => {
                let Some(name) = self.withdrawal_target(target) else {
                    return;
                };
                CollectorOwner::Record(name.into())
            }
            _ => return,
        };
        self.collector.dirty.insert(owner);
    }

    pub(super) fn collector_schedule(&mut self, scheduled: &ScheduledQualification, add: bool) {
        if !self.collector.active {
            return;
        }
        metric!(
            self.collector,
            references_scanned,
            scheduled.guard.evidence.len()
        );
        let targets = scheduled
            .guard
            .evidence
            .iter()
            .filter(|name| self.collector_target(name.as_str()))
            .cloned()
            .collect::<Vec<_>>();
        if targets.is_empty() {
            return;
        }
        let collector = &mut self.collector;
        let pending = Arc::make_mut(&mut collector.pending);
        let previous = pending.get(&scheduled.evidence).cloned();
        let references = pending.entry(scheduled.evidence.clone()).or_default();
        for name in targets {
            if add {
                *references.entry(name).or_default() += 1;
            } else {
                let count = references
                    .get_mut(name.as_str())
                    .expect("scheduled dependency");
                *count -= 1;
                if *count == 0 {
                    references.remove(name.as_str());
                }
            }
        }
        let refs = CollectorSet::from_unsorted(references.keys().cloned().collect());
        if references.is_empty() {
            pending.remove(&scheduled.evidence);
        }
        log(
            &mut collector.transaction,
            Undo::Pending(scheduled.evidence.clone(), previous),
        );
        collector.replace(
            CollectorOwner::Pending(scheduled.evidence.as_str().into()),
            refs,
        );
    }

    pub(super) fn collector_reopens<'a>(
        &mut self,
        action: &str,
        reasons: impl ExactSizeIterator<Item = &'a str>,
    ) {
        if !self.collector.active {
            return;
        }
        metric!(self.collector, references_scanned, reasons.len());
        let targets = reasons
            .filter(|name| self.collector_target(name))
            .collect::<Vec<_>>();
        if targets.is_empty() {
            return;
        }
        self.collector
            .extend(&CollectorOwner::Graph(action.into()), targets);
    }

    fn collector_references(&self, owner: &CollectorOwner) -> (CollectorSet<Name>, usize) {
        let mut references = Vec::new();
        let mut scanned = 0;
        let mut include = |provenance: &Provenance| {
            scanned += provenance.evidence.len();
            references.extend(
                provenance
                    .evidence
                    .iter()
                    .filter(|name| self.collector_target(name.as_str()))
                    .cloned(),
            );
        };
        match owner {
            CollectorOwner::State(name) => {
                if let Some(cell) = self.states.get(name) {
                    include(&cell.value.provenance);
                    include(&cell.grounds);
                }
            }
            CollectorOwner::Stream(name) => {
                if let Some(stream) = self.reading_streams.get(name.as_str()) {
                    include(&stream.selection_qualifications);
                }
            }
            CollectorOwner::Series(name) => {
                if let Some(series) = self.decision_series.get(name.as_str()) {
                    include(&series.selection_qualifications);
                }
            }
            CollectorOwner::Record(name) => {
                for map in [
                    &self.observation_qualifications,
                    &self.examination_qualifications,
                    &self.reopening_qualifications,
                ] {
                    if let Some(provenance) = map.get(name.as_str()) {
                        include(provenance);
                    }
                }
                for targets in self.predicate_qualifications.values() {
                    if let Some(provenance) = targets.get(name.as_str()) {
                        include(provenance);
                    }
                }
                if let Some(basis) = self.commitment_bases.get(name.as_str()) {
                    include(&basis.provenance);
                }
                if let Some(grounds) = self.commitment_grounds.get(name.as_str()) {
                    include(grounds);
                }
                if let Some((history, number)) = save::occurrence_parts(name) {
                    if let Some(stream) = self.reading_streams.get(history) {
                        if let Ok(index) = stream
                            .occurrences
                            .binary_search_by_key(&(number as u64), |reading| reading.ordinal)
                        {
                            include(&stream.occurrences[index].provenance);
                        }
                    } else if let Some(series) = self.decision_series.get(history) {
                        // An outcome's lineage holds what its value read, as a
                        // basis does, so it vetoes collection while its revision
                        // is held (rule 4 of spec/caveat-withdrawal-collection-0.1.md).
                        if let Ok(index) = series
                            .revisions
                            .binary_search_by_key(&(number as u64), |revision| revision.ordinal)
                        {
                            if let Some(outcome) = &series.revisions[index].outcome {
                                include(&outcome.lineage);
                            }
                        }
                    }
                }
                if let Some(reason) = self.withdrawal_reasons.get(name.as_str()) {
                    scanned += 1;
                    if self.collector_target(reason) {
                        references.push(self.collector.name(reason));
                    }
                }
                if let Some(reason) = self.reinstatement_reasons.get(name.as_str()) {
                    scanned += 1;
                    if self.collector_target(reason) {
                        references.push(self.collector.name(reason));
                    }
                }
            }
            CollectorOwner::Graph(_) | CollectorOwner::Pending(_) => {
                let held = self
                    .collector
                    .owners
                    .get(owner)
                    .cloned()
                    .unwrap_or_default();
                scanned += held.len();
                return (held, scanned);
            }
        }
        (CollectorSet::from_unsorted(references), scanned)
    }

    pub(super) fn rebuild_withdrawal_collector(&mut self) {
        self.collector = WithdrawalCollector::default();
        if !self.windowed() || !self.has_collectible_withdrawal_reason() {
            return;
        }
        self.rebuild_collector_indexes();
    }

    fn rebuild_collector_indexes(&mut self) {
        self.collector = WithdrawalCollector {
            active: true,
            ..WithdrawalCollector::default()
        };
        let mut owners = BTreeSet::new();
        owners.extend(
            self.states
                .names()
                .map(|name| CollectorOwner::State(name.as_str().into())),
        );
        owners.extend(
            self.reading_streams
                .keys()
                .map(|name| CollectorOwner::Stream(name.into())),
        );
        owners.extend(
            self.decision_series
                .keys()
                .map(|name| CollectorOwner::Series(name.as_str().into())),
        );
        owners.extend(
            self.symbols
                .keys()
                .map(|name| CollectorOwner::Record(name.into())),
        );
        // A skipped one-off commitment has predicate metadata before its
        // symbol exists. Rebuild from actual holder keys as well as symbols.
        for map in [
            &self.observation_qualifications,
            &self.examination_qualifications,
            &self.reopening_qualifications,
        ] {
            owners.extend(map.keys().map(|name| CollectorOwner::Record(name.into())));
        }
        for targets in self.predicate_qualifications.values() {
            owners.extend(
                targets
                    .keys()
                    .map(|name| CollectorOwner::Record(name.as_str().into())),
            );
        }
        owners.extend(
            self.commitment_bases
                .keys()
                .map(|name| CollectorOwner::Record(name.into())),
        );
        owners.extend(
            self.commitment_grounds
                .keys()
                .map(|name| CollectorOwner::Record(name.as_str().into())),
        );
        for reason in self.withdrawal_reasons.values() {
            if !self.collector_target(reason) {
                continue;
            }
            let name = self.collector.name(reason);
            *Arc::make_mut(&mut self.collector.reasons)
                .entry(name)
                .or_default() += 1;
        }
        for owner in owners {
            let references = self.collector_references(&owner).0;
            if !references.is_empty() {
                self.collector.replace(owner, references);
            }
        }
        for scheduled in self.scheduled.as_ref().clone() {
            self.collector_schedule(&scheduled, true);
        }
        let names = self
            .symbols
            .iter()
            .map(|(name, id)| (*id, name.to_owned()))
            .collect::<HashMap<_, _>>();
        let edges = self.graph.edges.clone();
        for edge in edges.iter() {
            if edge.relation == Relation::Reopens {
                self.collector_reopens(&names[&edge.to], [names[&edge.from].as_str()].into_iter());
            } else if edge.relation == Relation::ReliesOn {
                self.collector_reopens(&names[&edge.from], [names[&edge.to].as_str()].into_iter());
            }
        }
        // The first accepted event considers every retired record that can
        // be unsupported: a withdrawal reason, as every pinned record is
        // otherwise a root and an unpinned one departs ordinarily.
        let seeds = self
            .collector
            .reasons
            .keys()
            .filter(|name| self.is_retired(name.as_str()))
            .cloned()
            .collect::<Vec<_>>();
        self.collector.queued.extend(seeds);
        self.collector.dirty.clear();
        self.collector_begin();
    }

    fn collector_eligible(&self, name: &str, ordinary: &BTreeMap<String, (String, u64)>) -> bool {
        // Rule 1 of spec/caveat-withdrawal-collection-0.1.md: a decision
        // revision is never added by collection.
        let eligible = self.is_retired(name)
            && !ordinary.contains_key(name)
            && save::occurrence_parts(name)
                .is_some_and(|(history, _)| !self.decision_series.contains_key(history));
        debug_assert!(
            !eligible || self.collector_target(name),
            "eligible record {name} must be a collector target"
        );
        eligible
    }

    /// Whether `record` is eligible and nothing roots it directly: every pin
    /// it has is a withdrawal pin, and every holder departs ordinarily or is
    /// an eligible record. Only such a record can be collected. Decided
    /// against this event's `D0`, once per record per collection.
    fn collector_unsupported(
        &self,
        record: &Name,
        ordinary: &BTreeMap<String, (String, u64)>,
        known: &mut BTreeMap<Name, bool>,
    ) -> bool {
        if let Some(unsupported) = known.get(record) {
            return *unsupported;
        }
        let unsupported = self.collector_eligible(record, ordinary)
            && self.pin_counts.get(record.as_str()).copied().unwrap_or(0)
                <= self.collector.reasons.get(record).copied().unwrap_or(0)
            && self.collector.incoming.get(record).is_none_or(|holders| {
                holders.iter().all(|owner| {
                    owner.record().is_some_and(|holder| {
                        ordinary.contains_key(holder) || self.collector_eligible(holder, ordinary)
                    })
                })
            });
        known.insert(record.clone(), unsupported);
        unsupported
    }

    /// The unsupported records this event's losses reach: each queued reason,
    /// and each reason a record departing in `D0` held, that is unsupported
    /// and that no supported record holds. One a supported record holds is
    /// reached, with all it reaches, so it cannot lead to a collectible
    /// record: what became unreachable lies past a seed that is unreached
    /// itself.
    fn collector_candidates(
        &self,
        queued: BTreeSet<Name>,
        ordinary: &BTreeMap<String, (String, u64)>,
        known: &mut BTreeMap<Name, bool>,
    ) -> (BTreeSet<Name>, usize) {
        let mut examined = 0;
        let mut candidates = BTreeSet::new();
        let held = ordinary.keys().flat_map(|record| {
            self.collector
                .reason_references(&self.collector.name(record))
        });
        for seed in queued.into_iter().chain(held) {
            examined += 1;
            if self.collector_unsupported(&seed, ordinary, known)
                && !self.collector_entered(&seed, ordinary, known)
            {
                candidates.insert(seed);
            }
        }
        (candidates, examined)
    }

    /// Whether a supported record holds unsupported `record`. Every holder of
    /// an unsupported record departs in `D0` or is an eligible record, and a
    /// supported eligible record is a root.
    fn collector_entered(
        &self,
        record: &Name,
        ordinary: &BTreeMap<String, (String, u64)>,
        known: &mut BTreeMap<Name, bool>,
    ) -> bool {
        self.collector.incoming.get(record).is_some_and(|holders| {
            holders.iter().any(|owner| match owner {
                CollectorOwner::Record(holder) => {
                    !ordinary.contains_key(holder.as_str())
                        && !self.collector_unsupported(holder, ordinary, known)
                }
                _ => false,
            })
        })
    }

    /// Every unsupported record connected to `candidates` through unsupported
    /// records, and those of them that a root holds. A root path into this
    /// region enters it at an unsupported record a root holds, so nothing
    /// outside it decides what inside it is reachable.
    fn collector_region(
        &self,
        candidates: BTreeSet<Name>,
        ordinary: &BTreeMap<String, (String, u64)>,
        known: &mut BTreeMap<Name, bool>,
    ) -> (BTreeSet<Name>, BTreeSet<Name>, usize, usize) {
        let mut stack = candidates.iter().cloned().collect::<Vec<_>>();
        let mut region = candidates;
        let mut entered = BTreeSet::new();
        let (mut vertices, mut edges) = (0, 0);
        while let Some(record) = stack.pop() {
            vertices += 1;
            if let Some(holders) = self.collector.incoming.get(&record) {
                for owner in holders.iter() {
                    edges += 1;
                    // Every holder of an unsupported record departs ordinarily
                    // or is an eligible record; only a record's own references
                    // are dependencies.
                    let CollectorOwner::Record(holder) = owner else {
                        continue;
                    };
                    if ordinary.contains_key(holder.as_str()) {
                        continue;
                    }
                    if self.collector_unsupported(holder, ordinary, known) {
                        if region.insert(holder.clone()) {
                            stack.push(holder.clone());
                        }
                    } else {
                        entered.insert(record.clone());
                    }
                }
            }
            if let Some(references) = self
                .collector
                .owners
                .get(&CollectorOwner::Record(record.clone()))
            {
                for name in references.iter() {
                    edges += 1;
                    if !region.contains(name) && self.collector_unsupported(name, ordinary, known) {
                        region.insert(name.clone());
                        stack.push(name.clone());
                    }
                }
            }
        }
        (region, entered, vertices, edges)
    }

    /// The records of `region` that no record of `entered` reaches through
    /// records' own references.
    fn collector_unreached(
        &self,
        region: &BTreeSet<Name>,
        entered: BTreeSet<Name>,
    ) -> (BTreeSet<Name>, usize) {
        let mut reached = BTreeSet::new();
        let mut stack = entered.into_iter().collect::<Vec<_>>();
        let mut edges = 0;
        while let Some(record) = stack.pop() {
            if !reached.insert(record.clone()) {
                continue;
            }
            if let Some(references) = self.collector.owners.get(&CollectorOwner::Record(record)) {
                for name in references.iter() {
                    edges += 1;
                    if region.contains(name) && !reached.contains(name) {
                        stack.push(name.clone());
                    }
                }
            }
        }
        (region.difference(&reached).cloned().collect(), edges)
    }

    /// Collect what this event left unreachable. Only unsupported records are
    /// traced, starting from what lost support; a root release can expose an
    /// entire old region. No work cap changes the event's acceptance or
    /// defers established departures. Only a program with a window has a
    /// collector, so the caller asks first and an event elsewhere does not
    /// pay for the call.
    pub(super) fn collect_withdrawals(
        &mut self,
        departing: &mut BTreeMap<String, (String, u64)>,
    ) -> bool {
        debug_assert!(self.windowed(), "only a windowed program collects");
        if !self.collector.active {
            if !self.collector.pending_activation {
                #[cfg(debug_assertions)]
                self.check_collection(departing, &BTreeSet::new());
                return false;
            }
            self.collector.pending_activation = false;
            if !self.has_collectible_withdrawal_reason() {
                #[cfg(debug_assertions)]
                self.check_collection(departing, &BTreeSet::new());
                return false;
            }
            #[cfg(feature = "collector-metrics")]
            let metrics = self.collector.metrics;
            self.rebuild_collector_indexes();
            #[cfg(feature = "collector-metrics")]
            {
                self.collector.metrics = metrics;
            }
        }
        for owner in std::mem::take(&mut self.collector.dirty) {
            let (refs, _scanned) = self.collector_references(&owner);
            metric!(self.collector, dirty_owners, 1);
            metric!(self.collector, references_scanned, _scanned);
            self.collector.replace(owner, refs);
        }
        let queued = std::mem::take(&mut self.collector.queued);
        // Every eligible record has a pin, or it would depart in D0, so an
        // unsupported record has withdrawal pins and is a reason.
        if self.collector.reasons.is_empty() {
            #[cfg(debug_assertions)]
            self.check_collection(departing, &BTreeSet::new());
            return false;
        }
        let mut known = BTreeMap::new();
        let (candidates, _examined) = self.collector_candidates(queued, departing, &mut known);
        metric!(self.collector, candidates_examined, _examined);
        let (region, entered, _vertices, _edges) =
            self.collector_region(candidates, departing, &mut known);
        metric!(self.collector, vertices_visited, _vertices);
        metric!(self.collector, edges_visited, _edges);
        let work = region.len() + entered.len() + known.len();
        let (additional, _reaching) = self.collector_unreached(&region, entered);
        metric!(self.collector, edges_visited, _reaching);
        self.collector.peak(work + additional.len());
        #[cfg(debug_assertions)]
        self.check_collection(departing, &additional);
        metric!(self.collector, collected, additional.len());
        let mut released_reinstatement = false;
        for record in additional {
            let record = record.to_string();
            if let Some(reason) = Arc::make_mut(&mut self.withdrawal_reasons).remove(&record) {
                self.collector_withdrawal(&record, &reason, false);
                self.release_pin(&reason);
            }
            if let Some(reason) = Arc::make_mut(&mut self.reinstatement_reasons).remove(&record) {
                self.release_pin(&reason);
                released_reinstatement = true;
            }
            let place = self.departable(&record).expect("eligible candidate");
            departing.insert(record, place);
        }
        released_reinstatement
    }

    pub(super) fn collector_departed(&mut self, departing: &BTreeMap<String, (String, u64)>) {
        if self.collector.active {
            self.collector.forget(departing);
        }
        Arc::make_mut(&mut self.departure_candidates)
            .retain(|record| !departing.contains_key(record));
    }

    /// Debug builds: the records collection takes are exactly the eligible
    /// records that no root reaches, found from every eligible record rather
    /// than from what the event changed.
    #[cfg(debug_assertions)]
    fn check_collection(
        &self,
        ordinary: &BTreeMap<String, (String, u64)>,
        collected: &BTreeSet<Name>,
    ) {
        if !self.collector.active {
            debug_assert!(
                !self.has_collectible_withdrawal_reason(),
                "inactive collector has a standing collectible withdrawal reason"
            );
        }
        let eligible = self
            .retired
            .keys()
            .map(String::as_str)
            .filter(|name| self.collector_eligible(name, ordinary))
            .collect::<BTreeSet<_>>();
        let mut stack = eligible
            .iter()
            .copied()
            .filter(|name| {
                self.pin_counts.get(*name).copied().unwrap_or(0)
                    > self.collector.reasons.get(*name).copied().unwrap_or(0)
                    || self.collector.incoming.get(*name).is_some_and(|holders| {
                        holders.iter().any(|owner| {
                            owner.record().is_none_or(|holder| {
                                !ordinary.contains_key(holder) && !eligible.contains(holder)
                            })
                        })
                    })
            })
            .collect::<Vec<_>>();
        let mut reached = BTreeSet::new();
        while let Some(name) = stack.pop() {
            if !reached.insert(name) {
                continue;
            }
            if let Some(references) = self
                .collector
                .owners
                .get(&CollectorOwner::Record(name.into()))
            {
                stack.extend(
                    references
                        .iter()
                        .map(Name::as_str)
                        .filter(|reference| eligible.contains(reference)),
                );
            }
        }
        let unreached = eligible.difference(&reached).copied().collect::<Vec<_>>();
        let collected = collected.iter().map(Name::as_str).collect::<Vec<_>>();
        debug_assert_eq!(
            collected, unreached,
            "collection takes exactly the eligible records no root reaches"
        );
    }

    #[cfg(debug_assertions)]
    pub(super) fn check_withdrawal_collector(&self) {
        if !self.windowed() {
            return;
        }
        debug_assert!(
            self.collector.dirty.is_empty()
                && self.collector.queued.is_empty()
                && !self.collector.pending_activation,
            "collection leaves no work for a later event"
        );
        if !self.collector.active {
            debug_assert!(
                !self.has_collectible_withdrawal_reason(),
                "inactive collector has a standing collectible withdrawal reason"
            );
            debug_assert!(
                self.collector.owners.is_empty()
                    && self.collector.incoming.is_empty()
                    && self.collector.reasons.is_empty()
                    && self.collector.pending.is_empty(),
                "inactive collector keeps empty indexes"
            );
            return;
        }
        let mut rebuilt = self.clone();
        rebuilt.rebuild_collector_indexes();
        debug_assert_eq!(
            self.collector.owners, rebuilt.collector.owners,
            "collector owner references"
        );
        debug_assert_eq!(
            self.collector.incoming, rebuilt.collector.incoming,
            "collector inverse references"
        );
        debug_assert_eq!(
            self.collector.reasons, rebuilt.collector.reasons,
            "collector withdrawal sources"
        );
        debug_assert_eq!(
            self.collector.pending, rebuilt.collector.pending,
            "collector scheduled sources"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn name(text: &str) -> Name {
        text.into()
    }

    fn assert_same_references(actual: &CollectorSet<String>, expected: &BTreeSet<String>) {
        assert_eq!(
            actual.iter().collect::<Vec<_>>(),
            expected.iter().collect::<Vec<_>>()
        );
        assert_eq!(actual.len(), expected.len());
        assert_eq!(actual.is_empty(), expected.is_empty());
        assert_eq!(actual, &expected.iter().cloned().collect());
        assert_eq!(
            actual,
            &CollectorSet::from_unsorted(expected.iter().rev().cloned().collect()),
            "a set built at once has the form inserting one by one gives"
        );
        for value in expected {
            assert!(actual.contains(value.as_str()));
        }
    }

    #[test]
    fn compact_reference_transitions_match_an_ordered_set() {
        let mut actual = CollectorSet::default();
        let mut expected = BTreeSet::new();
        // Grow and shrink through every representation boundary, in different
        // orders, with duplicate additions and absent removals at each step.
        for _ in 0..3 {
            for number in (0..32).rev() {
                let name = format!("record@{number:02}");
                assert_eq!(actual.insert(name.clone()), expected.insert(name.clone()));
                assert!(!actual.insert(name));
                assert_same_references(&actual, &expected);
            }
            let original = actual.clone();
            for step in 0..32 {
                let name = format!("record@{:02}", (step * 17) % 32);
                assert_eq!(actual.remove(name.as_str()), expected.remove(name.as_str()));
                assert!(!actual.remove(name.as_str()));
                assert!(!actual.contains(name.as_str()));
                assert_same_references(&actual, &expected);
                assert_eq!(original.len(), 32, "mutating a clone preserves its source");
            }
        }

        // Mixed membership changes exercise promotion after demotion, rather
        // than only monotonically growing or emptying a set.
        let mut seed = 73_u32;
        for _ in 0..1024 {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            let name = format!("record@{:02}", (seed >> 16) % 32);
            if seed & 0x100 != 0 {
                assert_eq!(actual.insert(name.clone()), expected.insert(name));
            } else {
                assert_eq!(actual.remove(name.as_str()), expected.remove(name.as_str()));
            }
            assert_same_references(&actual, &expected);
        }
    }

    #[test]
    fn unchanged_references_preserve_shared_indexes_and_do_not_queue_work() {
        for count in [1, 2, SMALL_REFERENCE_LIMIT, SMALL_REFERENCE_LIMIT + 1, 32] {
            let owner = CollectorOwner::Record(name("holder@2"));
            let references: CollectorSet<_> =
                (0..count).map(|n| name(&format!("record@{n}"))).collect();
            let mut original = WithdrawalCollector::default();
            original.replace(owner.clone(), references.clone());
            original.queued.clear();
            let mut transaction = original.clone();

            transaction.replace(owner, references);
            transaction.replace(
                CollectorOwner::Graph(name("absent")),
                CollectorSet::default(),
            );

            assert!(transaction.queued.is_empty());
            assert!(transaction.dirty.is_empty());
            assert!(Arc::ptr_eq(&transaction.owners, &original.owners));
            assert!(Arc::ptr_eq(&transaction.incoming, &original.incoming));
            assert_eq!(transaction, original);
        }
    }

    #[test]
    fn withdrawal_counts_remove_one_subject_at_a_time_and_rollback_with_clone() {
        let mut original = WithdrawalCollector::default();
        original.withdrawal("subject@2", "reason@2", true);
        original.withdrawal("subject@3", "reason@2", true);
        original.withdrawal("reason@2", "reason@2", true);
        assert_eq!(original.reasons.get("reason@2"), Some(&3));

        let mut transaction = original.clone();
        transaction.withdrawal("subject@2", "reason@2", false);
        assert_eq!(transaction.reasons.get("reason@2"), Some(&2));
        transaction.withdrawal("subject@3", "reason@2", false);
        assert_eq!(transaction.reasons.get("reason@2"), Some(&1));
        transaction.withdrawal("reason@2", "reason@2", false);
        assert!(!transaction.reasons.contains_key("reason@2"));
        assert_eq!(original.reasons.get("reason@2"), Some(&3));
        assert!(!Arc::ptr_eq(&transaction.reasons, &original.reasons));
    }

    #[test]
    fn forget_absent_record_preserves_shared_indexes() {
        let owner = CollectorOwner::State(name("kept"));
        let mut original = WithdrawalCollector::default();
        original.replace(owner, CollectorSet::from([name("held@2")]));
        let mut transaction = original.clone();

        transaction.forget(&BTreeMap::from([(
            "unrelated@2".into(),
            ("unrelated".into(), 2),
        )]));

        assert_eq!(transaction.incoming, original.incoming);
        assert_eq!(transaction.owners, original.owners);
        assert!(Arc::ptr_eq(&transaction.incoming, &original.incoming));
        assert!(Arc::ptr_eq(&transaction.owners, &original.owners));
    }

    #[test]
    fn forget_present_record_preserves_original_shared_indexes() {
        let owner = CollectorOwner::State(name("kept"));
        let references = CollectorSet::from([name("held@2"), name("other@2")]);
        let mut original = WithdrawalCollector::default();
        original.replace(owner.clone(), references.clone());
        let mut transaction = original.clone();

        transaction.forget(&BTreeMap::from([("held@2".into(), ("held".into(), 2))]));

        assert_eq!(original.owners.get(&owner), Some(&references));
        assert_eq!(
            original.incoming.get("held@2"),
            Some(&CollectorSet::from([owner.clone()]))
        );
        assert_eq!(
            transaction.owners.get(&owner),
            Some(&CollectorSet::from([name("other@2")]))
        );
        assert!(!transaction.incoming.contains_key("held@2"));
        assert_eq!(
            transaction.incoming.get("other@2"),
            Some(&CollectorSet::from([owner]))
        );
        assert!(!Arc::ptr_eq(&transaction.incoming, &original.incoming));
        assert!(!Arc::ptr_eq(&transaction.owners, &original.owners));
    }

    /// A collector holding a little of everything an event can write.
    fn populated() -> WithdrawalCollector {
        let mut collector = WithdrawalCollector::default();
        let many = (0..12)
            .map(|n| name(&format!("held@{n}")))
            .collect::<CollectorSet<_>>();
        collector.replace(CollectorOwner::State(name("state")), many);
        collector.replace(
            CollectorOwner::Record(name("holder@3")),
            CollectorSet::from([name("held@1"), name("held@2")]),
        );
        collector.extend(&CollectorOwner::Graph(name("decision@1")), ["held@4"]);
        collector.withdrawal("held@1", "held@2", true);
        collector.withdrawal("held@3", "held@2", true);
        Arc::make_mut(&mut collector.pending).insert(
            "target@1".into(),
            BTreeMap::from([(name("held@5"), 2), (name("held@6"), 1)]),
        );
        collector.replace(
            CollectorOwner::Pending(name("target@1")),
            CollectorSet::from([name("held@5"), name("held@6")]),
        );
        collector.dirty.clear();
        collector.queued.clear();
        collector
    }

    #[test]
    fn a_rollback_restores_every_index_and_queue_exactly() {
        let original = populated();
        let mut collector = original.deep_copy();
        let (owners, incoming) = (
            Arc::as_ptr(&collector.owners),
            Arc::as_ptr(&collector.incoming),
        );
        collector.begin();
        // Grow and shrink sets through their representation boundaries.
        collector.replace(
            CollectorOwner::State(name("state")),
            (3..20).map(|n| name(&format!("held@{n}"))).collect(),
        );
        collector.replace(
            CollectorOwner::Record(name("holder@3")),
            CollectorSet::default(),
        );
        collector.replace(
            CollectorOwner::Record(name("new@1")),
            CollectorSet::from([name("held@1")]),
        );
        collector.extend(
            &CollectorOwner::Graph(name("decision@1")),
            ["held@4", "held@7", "held@30"],
        );
        collector.withdrawal("held@1", "held@2", false);
        collector.withdrawal("held@9", "held@9", true);
        collector.released("held@2");
        collector.retired("held@9");
        collector
            .dirty
            .insert(CollectorOwner::Record(name("held@8")));
        assert_eq!(
            collector.queued,
            BTreeSet::from([name("held@2"), name("held@9")])
        );
        collector.forget(&BTreeMap::from([
            ("held@5".into(), ("held".into(), 5)),
            ("held@4".into(), ("held".into(), 4)),
            ("new@1".into(), ("new".into(), 1)),
        ]));
        assert!(collector.queued.is_empty() && collector.dirty.is_empty());
        assert_ne!(collector, original);
        // The transaction wrote the indexes it alone holds in place.
        assert_eq!(Arc::as_ptr(&collector.owners), owners);
        assert_eq!(Arc::as_ptr(&collector.incoming), incoming);

        collector.rollback();
        assert_eq!(collector, original);
        assert_eq!(*collector.owners, *original.owners);
        assert_eq!(*collector.incoming, *original.incoming);
        assert_eq!(*collector.reasons, *original.reasons);
        assert_eq!(*collector.pending, *original.pending);
        assert!(collector.transaction.is_none());

        // A committed transaction keeps what it wrote.
        collector.begin();
        collector.withdrawal("held@9", "held@9", true);
        collector.commit();
        assert_eq!(collector.reasons.get("held@9"), Some(&1));
        assert!(collector.transaction.is_none());
    }

    #[test]
    fn only_withdrawal_reasons_are_queued_by_losses() {
        let mut collector = populated();
        collector.released("held@1");
        collector.replace(
            CollectorOwner::Record(name("holder@3")),
            CollectorSet::from([name("held@2")]),
        );
        assert!(collector.queued.is_empty(), "held@1 names no reason");
        collector.replace(
            CollectorOwner::Record(name("holder@3")),
            CollectorSet::default(),
        );
        assert_eq!(
            collector.queued,
            BTreeSet::from([name("held@2")]),
            "a lost holder"
        );
        collector.queued.clear();
        collector.released("held@2");
        assert_eq!(
            collector.queued,
            BTreeSet::from([name("held@2")]),
            "a lost pin"
        );
        collector.queued.clear();
        // Becoming a reason is no loss; retiring is one only for a reason.
        collector.withdrawal("held@7", "held@7", true);
        collector.retired("held@8");
        assert!(collector.queued.is_empty());
        collector.retired("held@7");
        assert_eq!(collector.queued, BTreeSet::from([name("held@7")]));
    }

    fn run_empty(session: &mut ReactiveSession, event: &str) {
        session
            .apply(event, &BTreeMap::new())
            .unwrap_or_else(|error| panic!("{event}: {error}"));
    }

    fn assert_collector_inactive(session: &ReactiveSession) {
        assert!(!session.collector.active, "expected inactive collector");
        assert!(
            !session.collector.pending_activation,
            "expected no pending activation"
        );
        assert!(session.collector.owners.is_empty());
        assert!(session.collector.incoming.is_empty());
        assert!(session.collector.reasons.is_empty());
        assert!(session.collector.pending.is_empty());
        assert!(session.collector.dirty.is_empty());
        assert!(session.collector.queued.is_empty());
    }

    #[test]
    fn collector_stays_inactive_without_collectible_withdrawal_reasons() {
        let source = "\
            claim seen;\n\
            evidence ci from \"ci\"; renewable ci limit 16;\n\
            evidence w from \"w\"; renewable w window 1;\n\
            evidence plain from \"p\";\n\
            evidence reason from \"r\";\n\
            journal window 2;\n\
            decisions d window 1;\n\
            event ci_step;\n\
            on ci_step when observed(ci) renew ci;\n\
            on ci_step reveal ci supports seen;\n\
            event decide;\n\
            on decide when observed(ci) commit d because enough using 1;\n\
            event wd_plain;\n\
            on wd_plain reveal plain supports seen;\n\
            on wd_plain reveal reason supports seen;\n\
            on wd_plain withdraw plain because reason;\n\
            event wd_ci;\n\
            on wd_ci reveal plain supports seen;\n\
            on wd_ci withdraw plain because ci;\n\
            event wd_w_first;\n\
            on wd_w_first reveal plain supports seen;\n\
            on wd_w_first reveal w supports seen;\n\
            on wd_w_first withdraw plain because w;\n";
        let base = ReactiveSession::from_source(source).unwrap();
        assert!(!base.collector_target("ci"));
        assert!(!base.collector_target("ci@2"));
        assert!(!base.collector_target("w"));
        assert!(base.collector_target("w@2"));
        assert!(!base.collector_target("d"));
        assert!(!base.collector_target("d@1"));
        assert!(!base.collector_target("journal@1"));
        assert!(!base.collector_target("plain"));
        assert_collector_inactive(&base);

        for event in ["wd_plain", "wd_ci", "wd_w_first"] {
            let mut session = ReactiveSession::from_source(source).unwrap();
            for _ in 0..4 {
                run_empty(&mut session, "ci_step");
            }
            run_empty(&mut session, "decide");
            run_empty(&mut session, event);
            assert_collector_inactive(&session);
            let restored =
                ReactiveSession::restore_json(source, &session.save_json().unwrap()).unwrap();
            assert_collector_inactive(&restored);
        }
    }

    #[test]
    fn d102_declared_occurrence_spelling_is_not_a_collector_target() {
        let source = "\
            claim c;\n\
            claim d;\n\
            evidence foo from \"f\"; renewable foo window 1;\n\
            evidence foo@2 from \"d\";\n\
            foo@2 supports d;\n\
            commit hold because enough;\n\
            reopen hold because foo@2;\n\
            evidence a from \"a\"; renewable a window 1;\n\
            event cycle;\n\
            on cycle renew a;\n\
            on cycle reveal a supports c;\n\
            on cycle withdraw a because a;\n";
        let mut session = ReactiveSession::from_source(source).unwrap();
        assert!(!session.collector_target("foo"));
        assert!(!session.collector_target("foo@2"));
        session.collector_withdrawal("foo", "foo@2", true);
        assert_collector_inactive(&session);
        run_empty(&mut session, "cycle");
        assert!(session.collector.active);
        assert!(!session.collector.incoming.contains_key("foo@2"));
    }

    #[test]
    fn active_collector_filters_targets_and_retains_non_windowed_holders() {
        let source = "\
            claim seen;\n\
            evidence ci from \"ci\"; renewable ci limit 16;\n\
            evidence anchor from \"anchor\"; renewable anchor limit 16;\n\
            evidence a from \"a\"; renewable a window 1;\n\
            event ci_step;\n\
            on ci_step when observed(ci) renew ci;\n\
            on ci_step reveal ci supports seen;\n\
            event cycle;\n\
            on cycle renew a;\n\
            on cycle reveal a supports seen;\n\
            on cycle withdraw a because a;\n\
            event hold;\n\
            on hold when observed(a) renew anchor;\n\
            on hold when observed(a) reveal anchor supports seen;\n";
        let mut session = ReactiveSession::from_source(source).unwrap();
        for _ in 0..3 {
            run_empty(&mut session, "ci_step");
        }
        assert_collector_inactive(&session);

        run_empty(&mut session, "cycle");
        assert!(session.collector.active);
        assert_eq!(session.collector.reasons.get("a@2"), Some(&1));
        for target in session.collector.incoming.keys() {
            assert!(
                session.collector_target(target.as_str()),
                "non-target {target} indexed in incoming"
            );
        }
        for targets in session.collector.owners.values() {
            for target in targets.iter() {
                assert!(
                    session.collector_target(target.as_str()),
                    "non-target {target} indexed in owners"
                );
            }
        }
        assert!(!session.collector.incoming.contains_key("ci@2"));
        assert!(!session.collector.incoming.contains_key("ci@3"));

        run_empty(&mut session, "hold");
        assert!(session
            .collector
            .incoming
            .get("a@2")
            .is_some_and(|holders| holders.contains(&CollectorOwner::Record(name("anchor@2")))));
        run_empty(&mut session, "cycle");
        assert!(
            session.snapshot().retired.contains_key("a@2"),
            "non-windowed holder anchor@2 must still veto collecting a@2"
        );
    }

    #[test]
    fn lazy_activation_handles_same_event_d0_rollback_and_restore() {
        // Withdrawal whose subject departs in D0 in the same event leaves the
        // collector inactive (no standing collectible reason at collection).
        let d0_source = "\
            claim seen;\n\
            evidence r from \"r\"; renewable r window 1;\n\
            evidence s from \"s\"; renewable s window 1;\n\
            event r_step;\n\
            on r_step renew r;\n\
            on r_step reveal r supports seen;\n\
            event transient;\n\
            on transient renew s;\n\
            on transient reveal s supports seen;\n\
            on transient withdraw s because r;\n\
            on transient renew s;\n";
        let mut d0 = ReactiveSession::from_source(d0_source).unwrap();
        run_empty(&mut d0, "r_step");
        run_empty(&mut d0, "transient");
        assert_collector_inactive(&d0);

        // Refusal before collection (reject) and after collection (binding
        // failure) both leave an inactive collector untouched.
        let source = "\
            claim seen;\n\
            evidence a from \"a\"; renewable a window 1;\n\
            state divisor = 1;\n\
            state fail_before = 0;\n\
            state fail_after = 0;\n\
            event arm_before; on arm_before set fail_before = 1;\n\
            event arm_after; on arm_after set fail_after = 1;\n\
            event boom;\n\
            on boom renew a;\n\
            on boom reveal a supports seen;\n\
            on boom withdraw a because a;\n\
            on boom renew a;\n\
            on boom when fail_before == 1 reject \"stop\";\n\
            on boom when fail_after == 1 set divisor = 0;\n\
            event cycle;\n\
            on cycle renew a;\n\
            on cycle reveal a supports seen;\n\
            on cycle withdraw a because a;\n\
            bind hud.guard = 1 / divisor;\n";
        for arm in ["arm_before", "arm_after"] {
            let mut session = ReactiveSession::from_source(source).unwrap();
            run_empty(&mut session, arm);
            let before_save = session.save_json().unwrap();
            #[cfg(feature = "collector-metrics")]
            let before_metrics = session.withdrawal_collection_metrics();
            assert!(session.apply("boom", &BTreeMap::new()).is_err(), "{arm}");
            assert_collector_inactive(&session);
            assert_eq!(session.save_json().unwrap(), before_save, "{arm}");
            #[cfg(feature = "collector-metrics")]
            assert_eq!(
                session.withdrawal_collection_metrics(),
                before_metrics,
                "{arm}"
            );
        }

        // Accepted same-event withdrawal + retirement activates and collects
        // a@2 immediately, leaving reasons empty while staying active; a
        // fresh restore of that empty-reasons save starts inactive again.
        let mut live = ReactiveSession::from_source(source).unwrap();
        run_empty(&mut live, "boom");
        assert!(live.collector.active);
        assert!(live.collector.reasons.is_empty());
        assert!(!live.snapshot().retired.contains_key("a@2"));
        let mut from_empty =
            ReactiveSession::restore_json(source, &live.save_json().unwrap()).unwrap();
        assert_collector_inactive(&from_empty);

        // Next cycle creates a standing collectible withdrawal on both; a
        // restore of that save activates immediately and matches live state.
        run_empty(&mut live, "cycle");
        run_empty(&mut from_empty, "cycle");
        assert!(from_empty.collector.active);
        assert_eq!(live.save_json().unwrap(), from_empty.save_json().unwrap());
        let mut from_standing =
            ReactiveSession::restore_json(source, &live.save_json().unwrap()).unwrap();
        assert!(from_standing.collector.active);
        assert_eq!(from_standing.collector.reasons.get("a@4"), Some(&1));
        run_empty(&mut live, "cycle");
        run_empty(&mut from_standing, "cycle");
        assert_eq!(
            live.save_json().unwrap(),
            from_standing.save_json().unwrap()
        );
    }
}
