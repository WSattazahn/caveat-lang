//! The defaults sweep of spec/caveat-defaults-0.1.md: drives every reactive
//! program it is given with seeded events twice, in a session under Caveat
//! 1's defaults and in one under Caveat 2's, and checks what the profile
//! says of the two:
//!
//! - a program that is not affected has the same outcomes and saves, to the
//!   byte, under either, and its saves name no defaults;
//! - an affected program has the same outcomes, and the same saves but for
//!   the marker, until an event's outcome differs, and it differs only as
//!   the profile lists: an event Caveat 1's refuse for work, an irreversible
//!   commit Caveat 2's refuse for a caveat in its lineage, or what a `min`
//!   or a `max` rests on;
//! - a program whose text calls `min` or `max` outside a function body is
//!   affected, and under Caveat 2's defaults it reads as that text with
//!   `lowest` and `highest` written for those calls: a third session, under
//!   Caveat 2's defaults too, reads that text and gives the same outcomes
//!   but for the source's identity;
//! - where such a program's outcomes differ only in what its values, its
//!   commitments and the bindings it shows are grounded on, and in what the
//!   journal says a commitment was grounded on, Caveat 2's grounds hold
//!   nothing Caveat 1's do not, and the run goes on, its saves compared no
//!   further since a state save holds the grounds. Where more differs, the
//!   program read those grounds, and the run ends by a choice;
//! - a save restores to the session that wrote it: a marked one under Caveat
//!   2's defaults, an unmarked one under Caveat 1's, whichever is newest;
//! - a runtime whose newest defaults are Caveat 1's refuses a marked save.
//!
//!   git ls-files '*.cav' | cargo run --example defaults_sweep -- [RUNS] [EVENTS] [notes]
//!
//! Each file is linked as the CLI links it, so a program with imports is
//! swept as its bundle. Runs default to 4 and events to 120. One line per
//! program says whether it is affected, how its calls of `min` and `max`
//! were checked and how its runs ended; the last line counts them. `chosen`
//! is a program checked against its text with choices. `own` is one that
//! defines `min`, `max`, `lowest` or `highest` itself, as a module may, so
//! its text alone does not say which function a call names, and `unread` one
//! whose text with choices does not load: neither has a third session. With
//! `notes`, each run that ended by a choice says where its outcomes first
//! differed. The exit status is 1 if any check failed. A debug build also
//! runs the runtime's own debug checks under both defaults.
use caveat_runtime::link;
use caveat_runtime::reactive::{Defaults, ParameterDomain, ReactiveSession, RestoreOptions};
use serde_json::Value;
use std::io::{self, BufRead};

const MARKER: &str = ",\"defaults\":\"2\"";
const LATER: &str = "cannot restore save: its session reads the program under Caveat 2's defaults, which this release does not read; restore it with Caveat 2";

/// The parts of a snapshot that say what a value, a commitment or a shown
/// binding is grounded on. The first three say nothing else; the journal
/// says it in each commitment's `because` and `caveats`.
const GROUNDS: [&str; 4] = [
    "value_grounds",
    "commitment_grounds",
    "binding_explanations",
    "decision_journal",
];

struct Seed(u64);

impl Seed {
    fn next(&mut self) -> u64 {
        // xorshift64*
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545F4914F6CDD1D)
    }

    fn below(&mut self, bound: usize) -> usize {
        (self.next() % bound as u64) as usize
    }
}

fn number(seed: &mut Seed, min: f64, max: f64) -> f64 {
    match seed.below(6) {
        0 => min,
        1 => max,
        2 => (min + (max - min) * (seed.below(1001) as f64 / 1000.0)).round(),
        _ => min + (max - min) * (seed.below(1_000_001) as f64 / 1_000_000.0),
    }
}

fn payload(seed: &mut Seed, parameters: &[caveat_runtime::reactive::Parameter]) -> String {
    let fields: Vec<String> = parameters
        .iter()
        .map(|parameter| {
            let value = match &parameter.domain {
                ParameterDomain::Numeric => {
                    let value = number(seed, parameter.min.value(), parameter.max.value());
                    serde_json::to_string(&value).unwrap()
                }
                ParameterDomain::Entity { members, .. } | ParameterDomain::Member { members } => {
                    serde_json::to_string(&members[seed.below(members.len())]).unwrap()
                }
                ParameterDomain::Identifier { .. } => format!("\"id{}\"", seed.below(12)),
            };
            format!(
                "{}:{value}",
                serde_json::to_string(&parameter.name).unwrap()
            )
        })
        .collect();
    format!("{{{}}}", fields.join(","))
}

/// What the text of a program says of its calls of `min` and `max`.
enum Calls {
    /// It calls neither outside a function body.
    Neither,
    /// It defines `min`, `max`, `lowest` or `highest` itself, so the text
    /// alone does not say which function a call names.
    Own,
    /// It calls one outside a function body: the program with `lowest` and
    /// `highest` written for those calls.
    Chosen(String),
}

/// One part's text with `lowest` and `highest` written for its calls of
/// `min` and `max` outside a function body: `Ok(None)` where it has none,
/// `Err` where it defines one of the four names. A call is the name, alone
/// as a word, before a `(`; a function body runs from a statement's `fn` to
/// its `;`; a comment and a quoted text hold no call.
fn chosen(text: &str) -> Result<Option<String>, ()> {
    let word = |byte: u8| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'$' | b'.');
    let bytes = text.as_bytes();
    let mut written = String::new();
    let (mut offset, mut copied) = (0, 0);
    // Whether a statement starts here, whether this one is a function, and
    // whether its name has been read.
    let (mut starts, mut function, mut named) = (true, false, false);
    while offset < bytes.len() {
        let byte = bytes[offset];
        if byte == b'#' || (byte == b'/' && bytes.get(offset + 1) == Some(&b'/')) {
            while offset < bytes.len() && bytes[offset] != b'\n' {
                offset += 1;
            }
        } else if byte == b'"' {
            offset += 1;
            while offset < bytes.len() && bytes[offset] != b'"' {
                offset += if bytes[offset] == b'\\' { 2 } else { 1 };
            }
            offset += 1;
            starts = false;
        } else if word(byte) {
            let start = offset;
            while offset < bytes.len() && word(bytes[offset]) {
                offset += 1;
            }
            let name = &text[start..offset];
            let choice = match name {
                "min" => Some("lowest"),
                "max" => Some("highest"),
                _ => None,
            };
            if starts && name == "fn" {
                (function, named) = (true, false);
            } else if function {
                if !named && matches!(name, "min" | "max" | "lowest" | "highest") {
                    return Err(());
                }
                named = true;
            } else if let Some(choice) = choice {
                let mut next = offset;
                while next < bytes.len() && bytes[next].is_ascii_whitespace() {
                    next += 1;
                }
                if bytes.get(next) == Some(&b'(') {
                    written.push_str(&text[copied..start]);
                    written.push_str(choice);
                    copied = offset;
                }
            }
            starts = false;
        } else {
            if byte == b';' {
                function = false;
            }
            if matches!(byte, b';' | b'{' | b'}') {
                starts = true;
            } else if !byte.is_ascii_whitespace() {
                starts = false;
            }
            offset += 1;
        }
    }
    if copied == 0 {
        return Ok(None);
    }
    written.push_str(&text[copied..]);
    Ok(Some(written))
}

/// `chosen` of a whole source: of each part of a bundle, put together again
/// with the lengths its headers need.
fn calls(source: &str) -> Calls {
    if !source.starts_with(link::BUNDLE_MARKER) {
        return match chosen(source) {
            Ok(None) => Calls::Neither,
            Ok(Some(text)) => Calls::Chosen(text),
            Err(()) => Calls::Own,
        };
    }
    let Ok(mut parts) = link::split_bundle(source) else {
        return Calls::Neither;
    };
    let mut found = false;
    for part in &mut parts {
        match chosen(&part.source) {
            Ok(None) => {}
            Ok(Some(text)) => {
                part.source = text;
                found = true;
            }
            Err(()) => return Calls::Own,
        }
    }
    if found {
        Calls::Chosen(link::bundle(&parts))
    } else {
        Calls::Neither
    }
}

/// The three saves a session writes: the state save, the compact save and
/// the positional compact save. A failure to write one is compared as text.
fn forms(session: &ReactiveSession) -> [String; 3] {
    [
        session.save_json(),
        session.save_compact_json(),
        session.save_compact_positional_json(),
    ]
    .map(|save| save.unwrap_or_else(|error| format!("save failed {error}")))
}

/// An outcome as the sweep compares it: the whole outcome, or the fatal
/// error that ended the session.
fn outcome(session: &mut ReactiveSession, event: &str, body: &str) -> (String, bool) {
    match session.dispatch_outcome_json(event, body) {
        Ok(outcome) => (serde_json::to_string(&outcome).unwrap(), false),
        Err(error) => (format!("fatal {error:?}"), true),
    }
}

fn parsed(outcome: &str) -> Value {
    serde_json::from_str(outcome).unwrap_or_else(|_| Value::String(outcome.into()))
}

fn field<'a>(outcome: &'a Value, name: &str) -> &'a str {
    outcome[name].as_str().unwrap_or("")
}

/// The two names a snapshot gives its source's text.
fn identity(session: &ReactiveSession) -> [String; 2] {
    let snapshot = session.snapshot();
    [snapshot.source_id, snapshot.source_sha256]
}

/// An outcome without the names of its source's text, wherever it holds
/// them.
fn unsourced(outcome: &str, identity: &[String; 2]) -> Value {
    fn clear(value: &mut Value, identity: &[String; 2]) {
        match value {
            Value::String(text) if identity.contains(text) => text.clear(),
            Value::Array(items) => items.iter_mut().for_each(|item| clear(item, identity)),
            Value::Object(members) => members
                .values_mut()
                .for_each(|member| clear(member, identity)),
            _ => {}
        }
    }
    let mut value = parsed(outcome);
    clear(&mut value, identity);
    value
}

/// Where two outcomes first differ, as a path into them.
fn difference(before: &Value, after: &Value) -> Option<String> {
    fn differs(before: &Value, after: &Value, path: &mut String) -> bool {
        match (before, after) {
            (Value::Object(first), Value::Object(second)) => {
                let added = second.keys().filter(|key| !first.contains_key(*key));
                for key in first.keys().chain(added) {
                    let length = path.len();
                    path.push('.');
                    path.push_str(key);
                    match (first.get(key), second.get(key)) {
                        (Some(one), Some(two)) if !differs(one, two, path) => {}
                        _ => return true,
                    }
                    path.truncate(length);
                }
                false
            }
            (Value::Array(first), Value::Array(second)) => {
                for (index, (one, two)) in first.iter().zip(second).enumerate() {
                    let length = path.len();
                    path.push_str(&format!("[{index}]"));
                    if differs(one, two, path) {
                        return true;
                    }
                    path.truncate(length);
                }
                if first.len() != second.len() {
                    path.push_str(&format!("[{}]", first.len().min(second.len())));
                }
                first.len() != second.len()
            }
            _ => before != after,
        }
    }
    let mut path = String::new();
    differs(before, after, &mut path).then_some(path)
}

/// Whether `narrow` holds nothing `wide` does not: each member of an object
/// under its key, each item of a list somewhere in the other list.
fn within(narrow: &Value, wide: &Value) -> bool {
    match (narrow, wide) {
        (Value::Object(narrow), Value::Object(wide)) => narrow
            .iter()
            .all(|(key, member)| wide.get(key).is_some_and(|other| within(member, other))),
        (Value::Array(narrow), Value::Array(wide)) => narrow.iter().all(|item| wide.contains(item)),
        _ => narrow == wide,
    }
}

/// Whether the journal `narrow` is the journal `wide` but for what its
/// commitments say they were grounded on, which lies within what `wide`'s
/// say.
fn journal_within(narrow: &Value, wide: &Value) -> bool {
    let (Some(narrow), Some(wide)) = (narrow.as_array(), wide.as_array()) else {
        return narrow == wide;
    };
    narrow.len() == wide.len()
        && narrow.iter().zip(wide).all(|(narrow, wide)| {
            let (Some(entry), Some(other)) = (narrow.as_object(), wide.as_object()) else {
                return narrow == wide;
            };
            narrow == wide
                || (narrow["change"] == "committed"
                    && entry.len() == other.len()
                    && entry.iter().all(|(key, member)| {
                        other.get(key).is_some_and(|theirs| {
                            if key == "because" || key == "caveats" {
                                within(member, theirs)
                            } else {
                                member == theirs
                            }
                        })
                    }))
        })
}

/// Where two outcomes differ beyond narrower grounds: the first place they
/// differ once each of the `GROUNDS` of the second's snapshot that lies
/// within the first's is set aside. `None` where the second outcome is the
/// first on narrower grounds, or the same.
fn beyond(before: &Value, after: &Value) -> Option<String> {
    let (mut before, mut after) = (before.clone(), after.clone());
    for part in GROUNDS {
        let wide = before
            .get_mut("snapshot")
            .and_then(|snapshot| snapshot.get_mut(part))
            .map(Value::take);
        let narrow = after
            .get_mut("snapshot")
            .and_then(|snapshot| snapshot.get_mut(part))
            .map(Value::take);
        let apart = match (&wide, &narrow) {
            (Some(wide), Some(narrow)) if part == "decision_journal" => {
                !journal_within(narrow, wide)
            }
            (Some(wide), Some(narrow)) => !within(narrow, wide),
            (_, None) => false,
            (None, Some(_)) => true,
        };
        if apart {
            // Put back what is not narrower, so that it is found.
            for (outcome, grounds) in [(&mut before, wide), (&mut after, narrow)] {
                if let Some(grounds) = grounds {
                    outcome["snapshot"][part] = grounds;
                }
            }
        }
    }
    difference(&before, &after)
}

/// How the runs of one program ended, and what was checked on the way.
#[derive(Default)]
struct Ends {
    alike: usize,
    narrowed: usize,
    work: usize,
    strict: usize,
    chose: usize,
    events: usize,
    restores: usize,
    bound: usize,
    failures: Vec<String>,
    notes: Vec<String>,
}

/// The saves of the two sessions agree: byte for byte for a program that is
/// not affected, and but for the marker for one that is. The marker's bytes
/// can make a compact save a state save where the other is still a replay
/// save; that is counted, and then the state saves have said the same. Once
/// the grounds of the two sessions are `apart`, only the marker is checked.
fn check_saves(
    one: &ReactiveSession,
    two: &ReactiveSession,
    affected: bool,
    apart: bool,
    ends: &mut Ends,
) {
    let (ones, twos) = (forms(one), forms(two));
    for (form, (first, second)) in ones.iter().zip(&twos).enumerate() {
        if first.contains(MARKER) {
            ends.failures.push(format!(
                "form {form}: a save under Caveat 1's names defaults"
            ));
        }
        if second.contains(MARKER) != affected {
            ends.failures.push(format!(
                "form {form}: marker {} for a program that is {}affected",
                if affected { "missing" } else { "present" },
                if affected { "" } else { "not " }
            ));
        }
        if apart || *first == second.replacen(MARKER, "", 1) {
            continue;
        }
        if form > 0 && affected && (*first == ones[0]) != (*second == twos[0]) {
            ends.bound += 1;
            continue;
        }
        ends.failures
            .push(format!("form {form}: the saves differ beyond the marker"));
    }
}

/// Whether a session restored from `save` is the one that wrote it. A replay
/// save restores to a session that writes all three saves again. A state
/// save holds no events to send again, so its session writes that state save
/// again, as its compact save too.
fn restored_alike(restored: &ReactiveSession, save: &str, written: &[String; 3]) -> bool {
    let again = forms(restored);
    if *save == written[0] {
        again[0] == written[0]
    } else {
        again == *written
    }
}

/// Each save restores to the session that wrote it, whichever defaults are
/// the newest the restore continues, and a runtime whose newest are Caveat
/// 1's refuses a marked save and takes an unmarked one.
fn check_restores(
    source: &str,
    one: &ReactiveSession,
    two: &ReactiveSession,
    affected: bool,
    ends: &mut Ends,
) {
    let options = RestoreOptions::default();
    for (name, session) in [("Caveat 1", one), ("Caveat 2", two)] {
        let written = forms(session);
        for (form, save) in written.iter().enumerate() {
            if save.starts_with("save failed") {
                continue;
            }
            ends.restores += 1;
            match ReactiveSession::restore_json_under(source, save, &options, Defaults::Caveat2) {
                Ok(restored) => {
                    if !restored_alike(&restored, save, &written) {
                        ends.failures.push(format!(
                            "form {form}: a save under {name}'s restores to other saves"
                        ));
                    }
                }
                Err(error) => ends.failures.push(format!(
                    "form {form}: a save under {name}'s does not restore: {error}"
                )),
            }
            let earlier =
                ReactiveSession::restore_json_under(source, save, &options, Defaults::Caveat1);
            match (save.contains(MARKER), earlier) {
                (true, Err(error)) if error == LATER => {}
                (false, Ok(restored)) if restored_alike(&restored, save, &written) => {}
                (marked, result) => ends.failures.push(format!(
                    "form {form}: Caveat 1's newest {} a save under {name}'s (marked: {marked}, affected: {affected})",
                    if result.is_ok() { "restores otherwise" } else { "refuses" }
                )),
            }
        }
    }
}

/// What the sweep found of one program: whether it is affected, how its
/// calls of `min` and `max` were checked, and how its runs ended.
struct Swept {
    affected: bool,
    reading: &'static str,
    ends: Ends,
}

fn sweep(source: &str, runs: u64, events: usize) -> Option<Swept> {
    let first = ReactiveSession::from_source_under(source, Defaults::Caveat1);
    let second = ReactiveSession::from_source_under(source, Defaults::Caveat2);
    let mut ends = Ends::default();
    let (one, two) = match (first, second) {
        (Ok(one), Ok(two)) => (one, two),
        (Err(first), Err(second)) if first == second => return None,
        (first, second) => {
            ends.failures.push(format!(
                "loads differ: {:?} under Caveat 1's, {:?} under Caveat 2's",
                first.err(),
                second.err()
            ));
            return Some(Swept {
                affected: false,
                reading: "",
                ends,
            });
        }
    };
    let signatures = one.snapshot().events;
    let affected = forms(&two)[0].contains(MARKER);
    // The program as Caveat 2's defaults read its calls of `min` and `max`,
    // in a third session, where its text says what that is.
    let (chooses, reading, third) = match calls(source) {
        Calls::Neither => (false, "", None),
        Calls::Own => (true, " own", None),
        Calls::Chosen(text) => {
            if !affected {
                ends.failures.push(
                    "it calls min or max outside a function body, and its saves name no defaults"
                        .into(),
                );
            }
            match ReactiveSession::from_source_under(&text, Defaults::Caveat2) {
                Ok(third) => (true, " chosen", Some(third)),
                Err(error) => {
                    ends.notes
                        .push(format!("with choices it does not load: {error}"));
                    (true, " unread", None)
                }
            }
        }
    };
    let identities = (identity(&two), third.as_ref().map(identity));
    check_saves(&one, &two, affected, false, &mut ends);
    check_restores(source, &one, &two, affected, &mut ends);
    let swept = |ends| {
        Some(Swept {
            affected,
            reading,
            ends,
        })
    };
    if signatures.is_empty() {
        return swept(ends);
    }
    for run in 0..runs {
        let mut seed = Seed(0x9E3779B97F4A7C15 ^ (run + 1).wrapping_mul(0xD1B54A32D192ED03));
        let (mut one, mut two, mut third) = (one.clone(), two.clone(), third.clone());
        // Whether the run ended at outcomes that differ, and whether the
        // grounds of the two sessions have differed in it.
        let (mut ended, mut apart) = (false, false);
        for step in 0..events {
            let signature = &signatures[seed.below(signatures.len())];
            let body = payload(&mut seed, &signature.parameters);
            let (first, first_ended) = outcome(&mut one, &signature.name, &body);
            let (second, second_ended) = outcome(&mut two, &signature.name, &body);
            ends.events += 1;
            if let (Some(third), Some(theirs)) = (third.as_mut(), &identities.1) {
                let (with_choices, _) = outcome(third, &signature.name, &body);
                let place = difference(
                    &unsourced(&second, &identities.0),
                    &unsourced(&with_choices, theirs),
                );
                if let Some(place) = place {
                    ends.failures.push(format!(
                        "run {run} event {step} {}: Caveat 2's defaults read a min or a max otherwise than a lowest or a highest, at {place}",
                        signature.name
                    ));
                    ended = true;
                    break;
                }
            }
            if first != second {
                let (before, after) = (parsed(&first), parsed(&second));
                let place = if affected && chooses {
                    beyond(&before, &after)
                } else {
                    difference(&before, &after)
                };
                if let Some(place) = place {
                    if !affected {
                        ends.failures.push(format!(
                            "run {run} event {step} {}: outcomes differ for a program that is not affected, at {place}",
                            signature.name
                        ));
                    } else if field(&before, "outcome") == "rejected"
                        && field(&before, "code") == "work_limit"
                    {
                        ends.work += 1;
                    } else if field(&before, "outcome") == "accepted"
                        && field(&after, "outcome") == "rejected"
                        && field(&after, "code") == "caveated_irreversible"
                    {
                        ends.strict += 1;
                    } else if chooses {
                        ends.chose += 1;
                        ends.notes.push(format!(
                            "run {run} event {step} {}: ended by a choice, at {place}",
                            signature.name
                        ));
                    } else {
                        ends.failures.push(format!(
                            "run {run} event {step} {}: outcomes differ otherwise than the profile lists, at {place}: {} {}/{} under Caveat 1's, {} {}/{} under Caveat 2's",
                            signature.name,
                            field(&before, "outcome"),
                            field(&before, "origin"),
                            field(&before, "code"),
                            field(&after, "outcome"),
                            field(&after, "origin"),
                            field(&after, "code"),
                        ));
                    }
                    ended = true;
                    break;
                }
                // The same outcome on narrower grounds: the run goes on.
                apart = true;
            }
            if first_ended || second_ended {
                break;
            }
            check_saves(&one, &two, affected, apart, &mut ends);
            if step % 16 == 15 || step + 1 == events {
                check_restores(source, &one, &two, affected, &mut ends);
            }
        }
        if !ended {
            if apart {
                ends.narrowed += 1;
            } else {
                ends.alike += 1;
            }
        }
    }
    swept(ends)
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let runs = args
        .first()
        .and_then(|value| value.parse().ok())
        .unwrap_or(4);
    let events = args
        .get(1)
        .and_then(|value| value.parse().ok())
        .unwrap_or(120);
    let notes = args.get(2).is_some_and(|value| value == "notes");
    let (mut programs, mut skipped, mut marked, mut failed) = (0usize, 0usize, 0usize, 0usize);
    let (mut work, mut strict, mut total, mut restores) = (0usize, 0usize, 0usize, 0usize);
    let (mut chose, mut narrowed, mut chosen, mut unchecked) = (0usize, 0usize, 0usize, 0usize);
    for line in io::stdin().lock().lines() {
        let path = line.unwrap();
        let path = path.trim();
        if path.is_empty() {
            continue;
        }
        // The bundle the CLI loads: imports resolved, a file without them
        // byte for byte. A file whose imports do not resolve is skipped.
        let Ok(source) = caveat_runtime::link::disk::load(std::path::Path::new(path)) else {
            println!("{path} skipped");
            skipped += 1;
            continue;
        };
        let Some(Swept {
            affected,
            reading,
            ends,
        }) = sweep(&source, runs, events)
        else {
            println!("{path} skipped");
            skipped += 1;
            continue;
        };
        programs += 1;
        marked += usize::from(affected);
        chosen += usize::from(reading == " chosen");
        unchecked += usize::from(reading == " own" || reading == " unread");
        work += ends.work;
        strict += ends.strict;
        chose += ends.chose;
        narrowed += ends.narrowed;
        total += ends.events;
        restores += ends.restores;
        println!(
            "{path} {}{reading} alike={} narrowed={} work={} strict={} chose={} events={} restores={} bound={}{}",
            if affected { "affected" } else { "plain" },
            ends.alike,
            ends.narrowed,
            ends.work,
            ends.strict,
            ends.chose,
            ends.events,
            ends.restores,
            ends.bound,
            if ends.failures.is_empty() {
                ""
            } else {
                " FAILED"
            }
        );
        if !ends.failures.is_empty() {
            failed += 1;
            for failure in ends.failures.iter().take(8) {
                println!("  {failure}");
            }
        }
        if notes {
            for note in &ends.notes {
                println!("  {note}");
            }
        }
    }
    println!(
        "defaults sweep: {programs} programs ({marked} affected), {skipped} skipped, {total} events, {restores} restores, {chosen} programs checked against their text with choices and {unchecked} not, runs ended on narrower grounds {narrowed}, by work {work}, by a strict commit {strict}, by a choice {chose}, failed {failed}"
    );
    if failed > 0 {
        std::process::exit(1);
    }
}
