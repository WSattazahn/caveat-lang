//! Defaults 0.1 (spec/caveat-defaults-0.1.md): a session reads its program
//! under Caveat 1's defaults or under Caveat 2's, and keeps the ones it was
//! opened under through every save and restore. Under Caveat 2's a rule the
//! payload routes elsewhere costs no work, as under `work skips other
//! routes;` (spec/caveat-routed-work-0.1.md), every irreversible series
//! reads its whole lineage, as one declared `strict` does
//! (spec/caveat-strict-irreversible-0.1.md), and a `min` or `max` the program
//! calls outside a function body rests on the argument it returns, as
//! `lowest` and `highest` do (spec/caveat-choices-0.1.md). A save names the
//! defaults, `"defaults":"2"`, only where they are Caveat 2's and the program
//! can read differently under Caveat 1's. A save that names none continues
//! under Caveat 1's, so every save a 1.x release wrote goes on as that
//! release read it. This release, Caveat 2, opens every session under Caveat
//! 2's and continues a save that names them; every 1.x release opened under
//! Caveat 1's and refuses such a save. The tests open and restore under
//! either through `from_source_under` and `restore_json_under`, whose last
//! argument is the newest defaults the release they stand for continues. A
//! host may ask for the defaults of a session it opens fresh
//! (`OpenOptions`), which is how a record of events is sent again as the
//! release that accepted them read the program: this release opens under
//! Caveat 1's when asked, and the tests ask as a 1.x release from 1.10.0 did
//! through `from_source_cached_asked`.
use caveat_runtime::link::{self, BundlePart};
use caveat_runtime::reactive::{
    Defaults, ModuleBindings, OpenOptions, ReactiveSession, RestoreOptions,
};
use serde_json::Value;

const V1: Defaults = Defaults::Caveat1;
const V2: Defaults = Defaults::Caveat2;

const DECLARATION: &str = "work skips other routes;\n";

/// The steps of `touch`, the procedure each member's second rule calls.
const TOUCH_STEPS: usize = 40;

/// Members in the tests that reach the work limit.
const MEMBERS: usize = 100;

/// Members in the tests that stay under it.
const PLAY_MEMBERS: usize = 30;

/// The program of `d116_a_true_ends_a_route.rs`: two rules per member, each
/// guarded by `guard`, which may read the event's `report` and `loud`, with
/// `head` before the declarations. A copy whose guard is evaluated counts
/// 2 + `TOUCH_STEPS` steps, so `MEMBERS` members pass the 4,096-step work
/// limit unless the other members' copies cost nothing. `ping` is an event
/// no route reaches.
fn reports(members: usize, declared: bool, head: &str, guard: &str) -> String {
    let mut source = String::new();
    if declared {
        source.push_str(DECLARATION);
    }
    source.push_str(head);
    source.push_str(
        "place desk kind report;\nclaim ok;\nstate n = 0;\nevent retract report kind report, loud min -1 max 1;\nproc touch() {",
    );
    for _ in 0..TOUCH_STEPS {
        source.push_str(" set n = n + 1;");
    }
    source.push_str(" };\n");
    for index in 0..members {
        source.push_str(&format!("entity r{index} kind report at desk;\n"));
    }
    source.push_str(&format!(
        "for report as $r {{\n    state $r_v = 1;\n    on retract when {guard} set $r_v = 0;\n    on retract when {guard} call touch();\n}};\nevent ping;\non ping set n = n + 1;\n"
    ));
    source
}

const PAYLOAD: &str = r#"{"report": "r5", "loud": 0}"#;
const R7: &str = r#"{"report": "r7", "loud": 0}"#;
const BY_MEMBER: &str = "report == report.$r";

/// Guards whose route, read as Routed Work 0.1 reads it, has a term: the
/// payload can route a copy elsewhere, so the count depends on the defaults.
/// Each comes with the definition it needs and whether its route names the
/// member, so that `PAYLOAD` routes the other members' copies elsewhere.
const ROUTED: [(&str, &str, bool); 6] = [
    ("", BY_MEMBER, true),
    ("", "report == report.$r and true", true),
    (
        "define enabled = true;\n",
        "report == report.$r and enabled",
        true,
    ),
    ("", "report == report.$r and true and loud >= 0", true),
    ("", "loud == 0 and report == report.$r", true),
    // The route is `loud == 0`: the `true` ends it before the member term.
    ("", "loud == 0 and true and report == report.$r", false),
];

/// Guards with a `true` before the term that names the member. 1.5.0 read
/// the route past it; Routed Work 0.1 ends the route there, so every copy
/// counts, under either defaults.
const ENDS_AT_TRUE: [(&str, &str); 4] = [
    ("", "true and report == report.$r"),
    ("", "(true and report == report.$r)"),
    (
        "define enabled = true;\n",
        "enabled and report == report.$r",
    ),
    ("", "true and true and report == report.$r"),
];

/// Guards with no route, so every copy counts under either defaults.
const UNROUTED: [(&str, &str); 5] = [
    ("", "1 == 1 and report == report.$r"),
    ("", "not false and report == report.$r"),
    ("", "false or report == report.$r"),
    (
        "fn enabled() = true;\n",
        "enabled() and report == report.$r",
    ),
    ("", "loud >= 0 and report == report.$r"),
];

fn every_guard() -> impl Iterator<Item = (&'static str, &'static str)> {
    ROUTED
        .into_iter()
        .map(|(head, guard, _)| (head, guard))
        .chain(ENDS_AT_TRUE)
        .chain(UNROUTED)
}

fn has_route(guard: &str) -> bool {
    ROUTED.iter().any(|(_, routed, _)| *routed == guard)
}

/// The refund of `strict_irreversible.rs`. The customer's email only counts
/// toward the guard of `pay`, so it is control: the payout's grounds never
/// carry `self_reported`.
fn refund(payout: &str, retaining: &str) -> String {
    format!(
        r#"
claim refund_warranted;
evidence order_record from "the order system";
evidence customer_email from "the customer's own email";
evidence approval from "a supervisor's approval";
caveat self_reported consequence material;
caveat rushed consequence high;
caveat one_click consequence low;
self_reported qualifies customer_email;
rushed qualifies approval;
one_click qualifies order_record;
readings approvals from approval limit 4;
decisions {payout};
state support = 0 min 0 max 10;
state amount = 0 min 0 max 200;
state low_support = 0 min 0 max 10;
event read_order; event read_email; event approve; event pay; event pay_low; event pay_permitted;
on read_order reveal order_record supports refund_warranted;
on read_order set amount = amount + qualified(40, order_record);
on read_order set low_support = low_support + qualified(3, order_record);
on read_email reveal customer_email supports refund_warranted;
on read_email set support = support + qualified(3, customer_email);
on approve sample approvals = 1 supports refund_warranted;
on pay when support >= 3 commit payout because enough using 40{retaining};
on pay_low when low_support >= 3 commit payout because enough using 40;
on pay_permitted commit payout because enough using 40 permitted by latest(approvals);
"#
    )
}

const PLAIN: &str = "payout limit 1 irreversible";
const STRICT: &str = "payout limit 1 irreversible strict";

fn open(source: &str, defaults: Defaults) -> ReactiveSession {
    ReactiveSession::from_source_under(source, defaults)
        .unwrap_or_else(|error| panic!("{defaults:?}: {error}\n{source}"))
}

fn outcome(session: &mut ReactiveSession, event: &str, payload: &str) -> Value {
    serde_json::to_value(session.dispatch_outcome_json(event, payload).unwrap()).unwrap()
}

fn accept(session: &mut ReactiveSession, event: &str, payload: &str) -> Value {
    let result = outcome(session, event, payload);
    assert_eq!(
        result["outcome"], "accepted",
        "{event} {payload}: {}",
        result["message"]
    );
    result
}

/// Refused where the copies of every member count: at rule 196, the call of
/// the 98th member, whose steps take the count past 4,096.
fn refused_at_the_limit(result: &Value, what: &str) {
    assert_eq!(
        result["outcome"], "rejected",
        "{what}: {}",
        result["message"]
    );
    assert_eq!(result["origin"], "limit", "{what}");
    assert_eq!(result["code"], "work_limit", "{what}");
    let message = result["message"].as_str().unwrap_or_default();
    assert!(
        message.starts_with("event retract, rule 196: ")
            && message.ends_with("event exceeds work limit 4096"),
        "{what}: {message}"
    );
}

/// Refused with `caveated_irreversible`, and nothing changed.
fn refuse_irreversible(session: &mut ReactiveSession, event: &str) -> String {
    let before = forms(session);
    let result = outcome(session, event, "{}");
    assert_eq!(result["outcome"], "rejected", "{event}: {result}");
    assert_eq!(result["origin"], "evaluation", "{event}: {result}");
    assert_eq!(result["code"], "caveated_irreversible", "{event}: {result}");
    assert_eq!(forms(session), before, "{event}");
    result["message"].as_str().unwrap().to_string()
}

/// The state save, the named replay save and the positional replay save of a
/// session: what `save()`, `save({ compact: true })` and
/// `save({ compact: true, positional: true })` write.
fn forms(session: &ReactiveSession) -> [String; 3] {
    [
        session.save_json().unwrap(),
        session.save_compact_json().unwrap(),
        session.save_compact_positional_json().unwrap(),
    ]
}

const FORMS: [&str; 3] = [
    "caveat-reactive-save/0.1",
    "caveat-replay-save/0.1",
    "caveat-replay-save/0.2",
];

fn schema(saved: &str) -> String {
    let saved: Value = serde_json::from_str(saved).unwrap();
    saved["schema"].as_str().unwrap().to_owned()
}

/// What a session restored from the save of form `form` writes, when the
/// session that wrote it would have written `written`: a state save restores
/// no replay log, so every form is then the state save.
fn rewritten(form: usize, written: &[String; 3]) -> [String; 3] {
    if form == 0 {
        [0, 0, 0].map(|_| written[0].clone())
    } else {
        written.clone()
    }
}

const MARKER: &str = r#","defaults":"2""#;

/// `saved` with the defaults marker where the runtime writes it: after the
/// route marker, else after the module bindings, else right after the source
/// digest.
fn marked(saved: &str) -> String {
    let after = |key: &str| {
        saved.find(key).map(|at| {
            let value = at + key.len();
            value + saved[value..].find('"').unwrap() + 1
        })
    };
    let end = after("\"routes\":\"")
        .or_else(|| after("\"module_bindings\":\""))
        .or_else(|| after("\"source_sha256\":\""))
        .or_else(|| after("\"sha256\":\""))
        .unwrap();
    format!("{}{MARKER}{}", &saved[..end], &saved[end..])
}

fn unmarked(saved: &str) -> String {
    let without = saved.replacen(MARKER, "", 1);
    assert_ne!(without, saved, "{saved}");
    without
}

/// `saved` restored by a runtime that continues saves up to `newest`.
fn restore(source: &str, saved: &str, newest: Defaults) -> Result<ReactiveSession, String> {
    ReactiveSession::restore_json_under(source, saved, &RestoreOptions::default(), newest)
}

fn restored(source: &str, saved: &str, newest: Defaults) -> ReactiveSession {
    restore(source, saved, newest).unwrap_or_else(|error| panic!("{saved} ({newest:?}): {error}"))
}

const LATER: &str = "cannot restore save: its session reads the program under Caveat 2's defaults, which this release does not read; restore it with Caveat 2";

#[test]
fn this_release_opens_a_session_under_caveat_2s_defaults() {
    assert_eq!(Defaults::FRESH, V2);
    assert!(V1 < V2);
    // A copy the payload routes elsewhere costs no work, and the saves name
    // the defaults.
    let source = reports(MEMBERS, false, "", BY_MEMBER);
    for mut session in [
        ReactiveSession::from_source(&source).unwrap(),
        ReactiveSession::from_source_cached(&source).unwrap(),
    ] {
        let mut under = open(&source, V2);
        assert_eq!(
            accept(&mut session, "retract", PAYLOAD),
            accept(&mut under, "retract", PAYLOAD)
        );
        let written = forms(&session);
        assert_eq!(written, forms(&under));
        for saved in &written {
            assert!(saved.contains(MARKER), "{saved}");
        }
    }
    // An irreversible commit reads its whole lineage, its guard included:
    // the payout whose gate rests on the customer's own email is refused.
    let source = refund(PLAIN, "");
    for mut session in [
        ReactiveSession::from_source(&source).unwrap(),
        ReactiveSession::from_source_cached(&source).unwrap(),
    ] {
        accept(&mut session, "read_email", "{}");
        refuse_irreversible(&mut session, "pay");
        for saved in forms(&session) {
            assert!(saved.contains(MARKER), "{saved}");
        }
    }
}

const LATER_ASKED: &str = "cannot open a session under Caveat 2's defaults, which this release does not read a program under; open it with Caveat 2";

/// A session of `source` that a host opens asking for `asked`, in a release
/// whose fresh sessions have `fresh`.
fn asked(
    source: &str,
    asked: Option<Defaults>,
    fresh: Defaults,
) -> Result<ReactiveSession, String> {
    ReactiveSession::from_source_cached_asked(source, &OpenOptions { defaults: asked }, fresh)
}

#[test]
fn this_release_opens_under_caveat_1s_defaults_when_asked() {
    // Asked for none or for Caveat 2's, a host gets the session it gets
    // unasked: a copy routed elsewhere costs no work, and the payout whose
    // gate rests on an unchecked email is refused.
    let limited = reports(MEMBERS, false, "", BY_MEMBER);
    let paid = refund(PLAIN, "");
    for defaults in [None, Some(V2)] {
        let options = OpenOptions { defaults };
        let mut session =
            ReactiveSession::from_source_cached_with_options(&limited, &options).unwrap();
        accept(&mut session, "retract", PAYLOAD);
        let mut session =
            ReactiveSession::from_source_cached_with_options(&paid, &options).unwrap();
        let mut unasked = ReactiveSession::from_source(&paid).unwrap();
        assert_eq!(forms(&session), forms(&unasked), "{defaults:?}");
        for event in ["read_email", "pay"] {
            assert_eq!(
                outcome(&mut session, event, "{}"),
                outcome(&mut unasked, event, "{}"),
                "{event} ({defaults:?})"
            );
        }
        assert_eq!(forms(&session), forms(&unasked), "{defaults:?}");
    }
    // Asked for Caveat 1's, it reads as every 1.x release did: every copy
    // counts, a guard's caveat is not asked about, and its saves name no
    // defaults.
    let options = OpenOptions { defaults: Some(V1) };
    let mut session = ReactiveSession::from_source_cached_with_options(&limited, &options).unwrap();
    refused_at_the_limit(&outcome(&mut session, "retract", PAYLOAD), "asked");
    let mut session = ReactiveSession::from_source_cached_with_options(&paid, &options).unwrap();
    let mut released = open(&paid, V1);
    assert_eq!(forms(&session), forms(&released));
    for event in ["read_email", "pay"] {
        assert_eq!(
            accept(&mut session, event, "{}"),
            accept(&mut released, event, "{}"),
            "{event}"
        );
    }
    let written = forms(&session);
    assert_eq!(written, forms(&released));
    for saved in &written {
        assert!(!saved.contains("defaults"), "{saved}");
    }
    // A program that does not load fails as it does unasked.
    for defaults in [None, Some(V1), Some(V2)] {
        assert_eq!(
            ReactiveSession::from_source_cached_with_options(
                "not a program",
                &OpenOptions { defaults }
            )
            .err(),
            ReactiveSession::from_source_cached("not a program").err()
        );
    }
    // A 1.x release asked for Caveat 2's refused, whatever the source was.
    for source in [limited.as_str(), paid.as_str(), "not a program"] {
        assert_eq!(
            asked(source, Some(V2), V1).err().as_deref(),
            Some(LATER_ASKED)
        );
    }
    assert_eq!(OpenOptions::default(), OpenOptions { defaults: None });
}

#[test]
fn a_release_that_opens_under_caveat_2s_defaults_opens_under_caveat_1s_when_asked() {
    // Unasked, or asked for Caveat 2's, the session reads under Caveat 2's.
    let limited = reports(MEMBERS, false, "", BY_MEMBER);
    for defaults in [None, Some(V2)] {
        let mut session = asked(&limited, defaults, V2).unwrap();
        accept(&mut session, "retract", PAYLOAD);
        for saved in forms(&session) {
            assert!(saved.contains(MARKER), "{defaults:?}: {saved}");
        }
    }
    // Asked for Caveat 1's, it reads as a 1.x session does: every copy
    // counts, a guard's caveat is not asked about, and its saves name no
    // defaults.
    let mut session = asked(&limited, Some(V1), V2).unwrap();
    refused_at_the_limit(&outcome(&mut session, "retract", PAYLOAD), "asked");
    let paid = refund(PLAIN, "");
    let mut session = asked(&paid, Some(V1), V2).unwrap();
    let mut released = open(&paid, V1);
    assert_eq!(forms(&session), forms(&released));
    for event in ["read_email", "pay"] {
        assert_eq!(
            accept(&mut session, event, "{}"),
            accept(&mut released, event, "{}"),
            "{event}"
        );
    }
    let written = forms(&session);
    assert_eq!(written, forms(&released));
    for saved in &written {
        assert!(!saved.contains("defaults"), "{saved}");
    }
    // So they restore to Caveat 1's, there and in a 1.x release.
    for newest in [V1, V2] {
        for (form, saved) in written.iter().enumerate() {
            let again = restored(&paid, saved, newest);
            assert_eq!(
                forms(&again),
                rewritten(form, &written),
                "{} ({newest:?})",
                FORMS[form]
            );
        }
    }
    // Nothing later than that release's own is opened there either.
    assert_eq!(
        asked(&paid, Some(V2), V1).err().as_deref(),
        Some(LATER_ASKED)
    );
}

#[test]
fn a_session_names_the_defaults_that_open_a_session_reading_as_it_does() {
    let routed = reports(PLAY_MEMBERS, false, "", BY_MEMBER);
    let paid = refund(PLAIN, "");
    let declared = reports(PLAY_MEMBERS, true, "", BY_MEMBER);
    let strict = refund(STRICT, "");
    let record = |source: &String| -> Vec<(&str, &str)> {
        if source.contains("event retract") {
            vec![("retract", PAYLOAD), ("ping", "{}"), ("retract", R7)]
        } else {
            vec![("read_email", "{}"), ("pay", "{}"), ("read_order", "{}")]
        }
    };
    for (source, affected) in [
        (&routed, true),
        (&paid, true),
        (&declared, false),
        (&strict, false),
    ] {
        // Under Caveat 1's defaults a session names Caveat 1's. Under Caveat
        // 2's it names them where the two read the program differently, and
        // Caveat 1's where they read it alike: what its saves name.
        assert_eq!(open(source, V1).named_defaults(), V1);
        let mut session = open(source, V2);
        let named = session.named_defaults();
        assert_eq!(named, if affected { V2 } else { V1 });
        // A session opened asking for them reads the program as this one
        // does: the same outcomes, and the same saves to the byte.
        let mut again = asked(source, Some(named), V2).unwrap();
        assert_eq!(again.named_defaults(), named);
        for (event, payload) in record(source) {
            assert_eq!(
                outcome(&mut again, event, payload),
                outcome(&mut session, event, payload),
                "{event} {payload}"
            );
        }
        let written = forms(&session);
        assert_eq!(forms(&again), written);
        // A restored session names what the session that wrote the save
        // named, so the answer does not change over a save and a restore.
        for saved in &written {
            assert_eq!(saved.contains(MARKER), affected, "{saved}");
            assert_eq!(restored(source, saved, V2).named_defaults(), named);
        }
    }
    // A save a 1.x release wrote names none, so its session names Caveat
    // 1's wherever it is restored.
    for source in [&routed, &paid, &declared, &strict] {
        let session = open(source, V1);
        for saved in forms(&session) {
            for newest in [V1, V2] {
                assert_eq!(restored(source, &saved, newest).named_defaults(), V1);
            }
        }
    }
    // A session this release opens names no later defaults than the
    // release opens under, so asking for them is never refused.
    for source in [&routed, &paid, &declared, &strict] {
        let session = ReactiveSession::from_source(source).unwrap();
        let named = session.named_defaults();
        assert!(named <= Defaults::FRESH, "{named:?}");
        let options = OpenOptions {
            defaults: Some(named),
        };
        let again = ReactiveSession::from_source_cached_with_options(source, &options).unwrap();
        assert_eq!(forms(&again), forms(&session));
    }
}

/// A record of the events a session accepted, as a host that keeps events
/// rather than saves holds it.
const PAYOUT_RECORD: [&str; 2] = ["read_email", "pay"];

#[test]
fn a_record_of_events_is_sent_again_as_the_release_that_accepted_it_read_the_program() {
    // A 1.x session accepted a payout whose gate rests on an unchecked
    // email. A fresh session of a release that opens under Caveat 2's
    // refuses the payout when the record is sent again.
    let source = refund(PLAIN, "");
    let mut recorded = open(&source, V1);
    let outcomes: Vec<Value> = PAYOUT_RECORD
        .iter()
        .map(|event| accept(&mut recorded, event, "{}"))
        .collect();
    let mut fresh = asked(&source, None, V2).unwrap();
    accept(&mut fresh, PAYOUT_RECORD[0], "{}");
    refuse_irreversible(&mut fresh, PAYOUT_RECORD[1]);
    // Asked for the defaults the record was made under, it accepts every
    // event again, with the same outcomes and the same saves.
    let mut again = asked(&source, Some(V1), V2).unwrap();
    for (event, outcome) in PAYOUT_RECORD.iter().zip(&outcomes) {
        assert_eq!(&accept(&mut again, event, "{}"), outcome, "{event}");
    }
    assert_eq!(forms(&again), forms(&recorded));
    assert_eq!(snapshot(&again), snapshot(&recorded));
}

#[test]
fn under_caveat_2_a_rule_routed_elsewhere_costs_no_work() {
    for (head, guard, by_member) in ROUTED {
        let source = reports(MEMBERS, false, head, guard);
        // Where the route names the member, the other members' copies are
        // routed elsewhere and one copy runs. Where it is `loud == 0` alone,
        // a loud event routes every copy elsewhere, and a quiet one none.
        let payload = if by_member {
            PAYLOAD
        } else {
            r#"{"report": "r5", "loud": 1}"#
        };
        refused_at_the_limit(&outcome(&mut open(&source, V1), "retract", payload), guard);
        let mut session = open(&source, V2);
        let result = accept(&mut session, "retract", payload);
        let values = &result["snapshot"]["values"];
        let ran = if by_member { 1.0 } else { 0.0 };
        assert_eq!(values["r5_v"], 1.0 - ran, "{guard}");
        assert_eq!(values["r4_v"], 1.0, "{guard}");
        assert_eq!(values["r99_v"], 1.0, "{guard}");
        assert_eq!(values["n"], ran * TOUCH_STEPS as f64, "{guard}");
        if !by_member {
            for defaults in [V1, V2] {
                refused_at_the_limit(
                    &outcome(&mut open(&source, defaults), "retract", PAYLOAD),
                    &format!("{guard} ({defaults:?})"),
                );
            }
        }
        // The program that says so counts the same under either defaults.
        let declared = reports(MEMBERS, true, head, guard);
        for defaults in [V1, V2] {
            let result = accept(&mut open(&declared, defaults), "retract", payload);
            assert_eq!(&result["snapshot"]["values"], values, "{guard}");
        }
    }
}

#[test]
fn under_caveat_2_a_route_ends_at_a_true_and_a_rule_without_one_counts() {
    // Caveat 2's defaults count by the routes Routed Work 0.1 describes, not
    // by 1.5.0's reading of them: a copy that only a term after a `true`
    // would route elsewhere counts, as does one with no route.
    for (head, guard) in ENDS_AT_TRUE.into_iter().chain(UNROUTED) {
        for declared in [false, true] {
            let source = reports(MEMBERS, declared, head, guard);
            for defaults in [V1, V2] {
                refused_at_the_limit(
                    &outcome(&mut open(&source, defaults), "retract", PAYLOAD),
                    &format!("{guard} (declared {declared}, {defaults:?})"),
                );
            }
        }
    }
}

/// Every outcome, whole, of three events under the limit and one more that
/// no route reaches, then the saves.
fn play(source: &str, defaults: Defaults) -> (Vec<Value>, [String; 3]) {
    let mut session = open(source, defaults);
    let outcomes = [
        ("retract", r#"{"report": "r5", "loud": 0}"#),
        ("retract", r#"{"report": "r7", "loud": 1}"#),
        ("ping", "{}"),
        ("retract", r#"{"report": "r0", "loud": -1}"#),
    ]
    .iter()
    .map(|(event, payload)| accept(&mut session, event, payload))
    .collect();
    (outcomes, forms(&session))
}

#[test]
fn under_the_limit_the_defaults_change_nothing_but_the_marker() {
    for (head, guard) in every_guard() {
        for declared in [false, true] {
            let source = reports(PLAY_MEMBERS, declared, head, guard);
            let (outcomes_1, saves_1) = play(&source, V1);
            let (outcomes_2, saves_2) = play(&source, V2);
            let what = format!("{guard} (declared {declared})");
            assert_eq!(outcomes_1, outcomes_2, "{what}");
            // Only a program that does not say how it counts, and has a
            // route to count by, names its defaults.
            let affected = !declared && has_route(guard);
            for form in 0..3 {
                assert!(!saves_1[form].contains("defaults"), "{what}");
                let expected = if affected {
                    marked(&saves_1[form])
                } else {
                    saves_1[form].clone()
                };
                assert_eq!(saves_2[form], expected, "{what}: {}", FORMS[form]);
                assert_eq!(saves_2[form].contains("defaults"), affected, "{what}");
            }
        }
    }
}

#[test]
fn under_caveat_2_a_skipped_call_in_a_windowed_program_counts_no_work() {
    // The withdrawal collector reads a skipped effect and each step of a
    // procedure it calls; a rule routed elsewhere counts none of that.
    let mut source = String::from(
        "journal window 4;\nstate n = 0;\nstate last = -1;\nproc bump(member) { set n = n + 1; set last = member; };\nplace desk kind report;\nclaim ok;\nevent retract report kind report;\n",
    );
    for index in 0..4_200 {
        source.push_str(&format!("entity r{index} kind report at desk;\n"));
    }
    source.push_str(
        "for report as $r routed by report {\n    state $r_v = 1;\n    on retract set $r_v = 0;\n    on retract call bump($index);\n};\n",
    );
    let payload = r#"{"report": "r7"}"#;
    let result = outcome(&mut open(&source, V1), "retract", payload);
    assert_eq!(result["code"], "work_limit", "{}", result["message"]);
    let result = accept(&mut open(&source, V2), "retract", payload);
    assert_eq!(result["snapshot"]["values"]["n"], 1.0);
    // `$index` counts members from 1, and r7 is the eighth.
    assert_eq!(result["snapshot"]["values"]["last"], 8.0);
    assert_eq!(result["snapshot"]["values"]["r7_v"], 0.0);
    let declared = format!("{DECLARATION}{source}");
    for defaults in [V1, V2] {
        let same = accept(&mut open(&declared, defaults), "retract", payload);
        assert_eq!(
            same["snapshot"]["values"], result["snapshot"]["values"],
            "{defaults:?}"
        );
    }
}

#[test]
fn under_caveat_2_an_irreversible_commit_reads_its_whole_lineage() {
    const GUARD: &str =
        "irreversible payout rests on self_reported (material), which its commit does not retain";
    const GRANT: &str =
        "irreversible payout rests on rushed (high), which its commit does not retain";
    // Caveat 1's defaults read only the grounds, as Foreclosure 0.1 says.
    let mut session = open(&refund(PLAIN, ""), V1);
    accept(&mut session, "read_email", "{}");
    accept(&mut session, "pay", "{}");
    let mut session = open(&refund(PLAIN, ""), V1);
    accept(&mut session, "approve", "{}");
    accept(&mut session, "pay_permitted", "{}");
    // Caveat 2's refuse what `strict` refuses, in the same words.
    for (payout, defaults) in [(PLAIN, V2), (STRICT, V2), (STRICT, V1)] {
        let what = format!("{payout} ({defaults:?})");
        let mut session = open(&refund(payout, ""), defaults);
        accept(&mut session, "read_email", "{}");
        let message = refuse_irreversible(&mut session, "pay");
        assert!(message.ends_with(GUARD), "{what}: {message}");
        let snapshot = serde_json::to_value(session.snapshot()).unwrap();
        assert_eq!(
            snapshot["decision_series"]["payout"]["revisions"],
            serde_json::json!([]),
            "{what}"
        );
        // A permission grant is lineage too.
        let mut session = open(&refund(payout, ""), defaults);
        accept(&mut session, "approve", "{}");
        let message = refuse_irreversible(&mut session, "pay_permitted");
        assert!(message.ends_with(GRANT), "{what}: {message}");
        // A `low` caveat is not read, and a retained one commits on purpose.
        let mut session = open(&refund(payout, ""), defaults);
        accept(&mut session, "read_order", "{}");
        accept(&mut session, "pay_low", "{}");
        let mut session = open(&refund(payout, " retaining self_reported"), defaults);
        accept(&mut session, "read_email", "{}");
        accept(&mut session, "pay", "{}");
        let snapshot = serde_json::to_value(session.snapshot()).unwrap();
        assert_eq!(
            snapshot["commitment_grounds"]["payout@1"]["caveats"],
            serde_json::json!(["self_reported"]),
            "{what}"
        );
    }
}

#[test]
fn only_a_program_the_defaults_can_change_names_them() {
    // The same events, accepted under either defaults: the outcomes are the
    // same to the byte, and the saves differ by the marker alone, which only
    // the series that does not say `strict` has.
    for (payout, affected) in [(PLAIN, true), (STRICT, false)] {
        let source = refund(payout, " retaining self_reported");
        let mut one = open(&source, V1);
        let mut two = open(&source, V2);
        for (form, saved) in forms(&two).into_iter().enumerate() {
            let before = &forms(&one)[form];
            let expected = if affected {
                marked(before)
            } else {
                before.clone()
            };
            assert_eq!(saved, expected, "{payout}: {}", FORMS[form]);
        }
        for event in ["read_order", "read_email", "approve", "pay"] {
            assert_eq!(
                accept(&mut one, event, "{}"),
                accept(&mut two, event, "{}"),
                "{payout}: {event}"
            );
            for (form, saved) in forms(&two).into_iter().enumerate() {
                let before = &forms(&one)[form];
                assert!(!before.contains("defaults"), "{before}");
                let expected = if affected {
                    marked(before)
                } else {
                    before.clone()
                };
                assert_eq!(saved, expected, "{payout} after {event}: {}", FORMS[form]);
            }
        }
    }
    // A program with nothing the defaults read differently.
    let source = "claim ok;\nstate n = 0;\nevent ping amount min 0 max 9;\non ping when amount == 3 set n = n + 1;\non ping set n = n + amount;\n";
    let mut one = open(source, V1);
    let mut two = open(source, V2);
    for amount in [3, 9, 9, 0, 3] {
        let payload = format!(r#"{{"amount": {amount}}}"#);
        assert_eq!(
            accept(&mut one, "ping", &payload),
            accept(&mut two, "ping", &payload)
        );
    }
    // Its first rule has a route, so its count can depend on the defaults.
    assert_eq!(forms(&two), forms(&one).map(|saved| marked(&saved)));
    let unrouted = source.replace("when amount == 3 ", "when amount >= 3 ");
    assert_ne!(unrouted, source);
    assert_eq!(forms(&open(&unrouted, V2)), forms(&open(&unrouted, V1)));
}

/// A session that has accepted `ping`, under `defaults`.
fn pinged(source: &str, defaults: Defaults) -> ReactiveSession {
    let mut session = open(source, defaults);
    accept(&mut session, "ping", "{}");
    session
}

#[test]
fn a_session_keeps_the_defaults_it_was_opened_under() {
    let source = reports(MEMBERS, false, "", BY_MEMBER);
    let written_1 = forms(&pinged(&source, V1));
    let written_2 = forms(&pinged(&source, V2));
    for form in 0..3 {
        assert_eq!(schema(&written_1[form]), FORMS[form]);
        assert_eq!(written_2[form], marked(&written_1[form]), "{}", FORMS[form]);
        // Marked, it goes on under Caveat 2's: the other members' copies
        // cost nothing, and its saves keep the marker.
        let mut session = restored(&source, &written_2[form], V2);
        assert_eq!(
            forms(&session),
            rewritten(form, &written_2),
            "{}",
            FORMS[form]
        );
        let result = accept(&mut session, "retract", PAYLOAD);
        assert_eq!(result["snapshot"]["values"]["n"], (TOUCH_STEPS + 1) as f64);
        for saved in forms(&session) {
            assert!(saved.contains(MARKER), "{saved}");
            // And so on, through a second restore.
            let mut again = restored(&source, &saved, V2);
            accept(&mut again, "retract", R7);
        }
        // Unmarked, it is a save a 1.x release wrote, or one of a session
        // that continued such a save: it goes on under Caveat 1's whatever
        // the runtime opens fresh sessions under, and writes the bytes that
        // release would.
        for newest in [V1, V2] {
            let mut session = restored(&source, &written_1[form], newest);
            assert_eq!(
                forms(&session),
                rewritten(form, &written_1),
                "{}",
                FORMS[form]
            );
            refused_at_the_limit(
                &outcome(&mut session, "retract", PAYLOAD),
                &format!("unmarked {} ({newest:?})", FORMS[form]),
            );
            assert_eq!(
                forms(&session),
                rewritten(form, &written_1),
                "{}",
                FORMS[form]
            );
        }
    }
}

#[test]
fn a_replay_save_is_sent_again_under_its_own_defaults() {
    // An event only Caveat 2's defaults accept.
    let source = reports(MEMBERS, false, "", BY_MEMBER);
    let mut session = pinged(&source, V2);
    accept(&mut session, "retract", PAYLOAD);
    let written = forms(&session);
    for form in 1..3 {
        assert_eq!(schema(&written[form]), FORMS[form]);
        let again = restored(&source, &written[form], V2);
        assert_eq!(forms(&again), written, "{}", FORMS[form]);
        let error = restore(&source, &unmarked(&written[form]), V2)
            .err()
            .unwrap_or_else(|| panic!("{} restored unmarked", FORMS[form]));
        assert!(
            error.starts_with("cannot restore save: event 2 (retract) is not accepted: ")
                && error.ends_with("event exceeds work limit 4096"),
            "{error}"
        );
    }
    // An event only Caveat 1's accept: a replay save a 1.x release wrote of
    // a payout that passed a caveated gate restores, payout and all, under a
    // runtime that opens fresh sessions under Caveat 2's.
    let source = refund(PLAIN, "");
    let mut session = open(&source, V1);
    accept(&mut session, "read_email", "{}");
    accept(&mut session, "pay", "{}");
    let written = forms(&session);
    for form in 1..3 {
        assert_eq!(schema(&written[form]), FORMS[form]);
        for newest in [V1, V2] {
            let again = restored(&source, &written[form], newest);
            assert_eq!(forms(&again), written, "{} ({newest:?})", FORMS[form]);
        }
        let error = restore(&source, &marked(&written[form]), V2)
            .err()
            .unwrap_or_else(|| panic!("{} restored marked", FORMS[form]));
        assert!(
            error.starts_with("cannot restore save: event 2 (pay) is not accepted: ")
                && error.ends_with(
                    "irreversible payout rests on self_reported (material), which its commit does not retain"
                ),
            "{error}"
        );
    }
    // The state save holds the payout itself, so it restores either way, and
    // the marker only says how the session goes on.
    let state = &written[0];
    assert_eq!(forms(&restored(&source, state, V2))[0], *state);
    assert_eq!(
        forms(&restored(&source, &marked(state), V2))[0],
        marked(state)
    );
}

#[test]
fn a_restored_session_goes_on_under_the_defaults_its_save_names() {
    let source = refund(PLAIN, "");
    let mut one = open(&source, V1);
    let mut two = open(&source, V2);
    accept(&mut one, "read_email", "{}");
    accept(&mut two, "read_email", "{}");
    let written_1 = forms(&one);
    let written_2 = forms(&two);
    for form in 0..3 {
        assert_eq!(written_2[form], marked(&written_1[form]), "{}", FORMS[form]);
        let mut session = restored(&source, &written_2[form], V2);
        refuse_irreversible(&mut session, "pay");
        assert_eq!(
            forms(&session),
            rewritten(form, &written_2),
            "{}",
            FORMS[form]
        );
        for newest in [V1, V2] {
            let mut session = restored(&source, &written_1[form], newest);
            accept(&mut session, "pay", "{}");
            for saved in forms(&session) {
                assert!(!saved.contains("defaults"), "{saved}");
            }
        }
    }
}

#[test]
fn this_release_continues_a_save_that_names_caveat_2s_defaults() {
    for source in [
        reports(MEMBERS, false, "", BY_MEMBER),
        refund(PLAIN, ""),
        // A program the defaults read alike: its marker changes nothing.
        refund(STRICT, ""),
    ] {
        let mut session = open(&source, V1);
        let (event, next, payload) = if source.contains("event ping") {
            ("ping", "retract", PAYLOAD)
        } else {
            ("read_email", "pay", "{}")
        };
        accept(&mut session, event, "{}");
        for (form, saved) in forms(&session).into_iter().enumerate() {
            let saved = marked(&saved);
            // As a release that continues Caveat 2's saves restores it.
            let mut expected = restored(&source, &saved, V2);
            let mut continued = ReactiveSession::restore_json(&source, &saved)
                .unwrap_or_else(|error| panic!("{}: {error}", FORMS[form]));
            assert_eq!(continued.named_defaults(), expected.named_defaults());
            assert_eq!(forms(&continued), forms(&expected), "{}", FORMS[form]);
            assert_eq!(
                outcome(&mut continued, next, payload),
                outcome(&mut expected, next, payload),
                "{}",
                FORMS[form]
            );
            assert_eq!(forms(&continued), forms(&expected), "{}", FORMS[form]);
            let scoped = ReactiveSession::restore_json_with_options(
                &source,
                &saved,
                &RestoreOptions {
                    module_bindings: Some(ModuleBindings::Scoped),
                },
            )
            .unwrap_or_else(|error| panic!("{}: {error}", FORMS[form]));
            assert_eq!(scoped.named_defaults(), expected.named_defaults());
            // Every 1.x release refuses it.
            assert_eq!(
                restore(&source, &saved, V1).err().as_deref(),
                Some(LATER),
                "{}",
                FORMS[form]
            );
            // A save of another source is refused as that first: no runtime
            // could restore it here.
            let other = format!("{source}\n");
            let error = ReactiveSession::restore_json(&other, &saved)
                .err()
                .unwrap_or_else(|| panic!("{saved} restored onto another source"));
            assert!(
                error == "cannot restore save: it belongs to a different program"
                    || error == "cannot restore save: its source digest is not this source's",
                "{}: {error}",
                FORMS[form]
            );
        }
        // The save as the runtime holds it, not only as text.
        let mut save = session.save().unwrap();
        assert_eq!(save.defaults, None);
        save.defaults = Some(V2);
        assert!(ReactiveSession::restore(&source, &save).is_ok());
        let options = RestoreOptions::default();
        assert_eq!(
            ReactiveSession::restore_under(&source, &save, &options, V1)
                .err()
                .as_deref(),
            Some(LATER)
        );
    }
}

#[test]
fn a_malformed_marker_is_refused() {
    let source = refund(PLAIN, "");
    let mut session = open(&source, V2);
    accept(&mut session, "read_email", "{}");
    for saved in forms(&session) {
        for wrong in [
            r#""defaults":"1""#,
            r#""defaults":"3""#,
            r#""defaults":"2.0""#,
            r#""defaults":"Caveat2""#,
            r#""defaults":"caveat-2""#,
            r#""defaults":"""#,
            r#""defaults":null"#,
            r#""defaults":2"#,
            r#""defaults":true"#,
            r#""defaults":["2"]"#,
            r#""defaults":"2","defaults":"2""#,
        ] {
            let edited = saved.replacen(&MARKER[1..], wrong, 1);
            assert_ne!(edited, saved);
            for newest in [V1, V2] {
                let error = restore(&source, &edited, newest)
                    .err()
                    .unwrap_or_else(|| panic!("{edited} restored"));
                assert!(error.starts_with("cannot restore save: "), "{error}");
                assert_ne!(error, LATER, "{edited}");
            }
        }
    }
}

#[test]
fn a_marker_where_the_defaults_agree_is_dropped() {
    // As for `module_bindings` and `routes`: both defaults read such a
    // program alike, so a marker on its save changes nothing and is not
    // written again.
    for (source, events) in [
        (
            reports(PLAY_MEMBERS, true, "", BY_MEMBER),
            vec![("ping", "{}"), ("retract", PAYLOAD)],
        ),
        (
            reports(PLAY_MEMBERS, false, "", "true and report == report.$r"),
            vec![("ping", "{}"), ("retract", PAYLOAD)],
        ),
        (
            refund(STRICT, " retaining self_reported"),
            vec![("read_email", "{}"), ("pay", "{}")],
        ),
    ] {
        let mut session = open(&source, V2);
        accept(&mut session, events[0].0, events[0].1);
        let written = forms(&session);
        for (form, saved) in written.iter().enumerate() {
            assert!(!saved.contains("defaults"), "{saved}");
            let mut with = restored(&source, &marked(saved), V2);
            let mut without = restored(&source, saved, V2);
            assert_eq!(forms(&with), rewritten(form, &written), "{}", FORMS[form]);
            assert_eq!(forms(&with), forms(&without), "{}", FORMS[form]);
            assert_eq!(
                outcome(&mut with, events[1].0, events[1].1),
                outcome(&mut without, events[1].0, events[1].1),
                "{}",
                FORMS[form]
            );
            assert_eq!(forms(&with), forms(&without), "{}", FORMS[form]);
        }
    }
}

#[test]
fn the_program_cache_keeps_each_defaults_to_their_own_sessions() {
    // Opening and restoring share the programs this thread loaded, so each
    // order is tried on a thread of its own.
    let caveat_1_first = std::thread::spawn(|| {
        let source = reports(MEMBERS, false, "", BY_MEMBER);
        let cached = |defaults| ReactiveSession::from_source_cached_under(&source, defaults);
        refused_at_the_limit(
            &outcome(&mut cached(V1).unwrap(), "retract", PAYLOAD),
            "first",
        );
        accept(&mut cached(V2).unwrap(), "retract", PAYLOAD);
        refused_at_the_limit(
            &outcome(&mut cached(V1).unwrap(), "retract", PAYLOAD),
            "again",
        );
        let saved = forms(&pinged(&source, V2));
        accept(&mut restored(&source, &saved[1], V2), "retract", PAYLOAD);
        refused_at_the_limit(
            &outcome(&mut cached(V1).unwrap(), "retract", PAYLOAD),
            "after a restore",
        );
        // A session this release opens fresh shares Caveat 2's program.
        accept(
            &mut ReactiveSession::from_source_cached(&source).unwrap(),
            "retract",
            PAYLOAD,
        );
        refused_at_the_limit(
            &outcome(&mut cached(V1).unwrap(), "retract", PAYLOAD),
            "after a fresh session",
        );
    });
    let caveat_2_first = std::thread::spawn(|| {
        let source = refund(PLAIN, "");
        let cached = |defaults| {
            let mut session = ReactiveSession::from_source_cached_under(&source, defaults).unwrap();
            accept(&mut session, "read_email", "{}");
            session
        };
        refuse_irreversible(&mut cached(V2), "pay");
        accept(&mut cached(V1), "pay", "{}");
        refuse_irreversible(&mut cached(V2), "pay");
        let saved = forms(&cached(V1));
        accept(&mut restored(&source, &saved[0], V2), "pay", "{}");
        refuse_irreversible(&mut cached(V2), "pay");
        let saved = forms(&cached(V2));
        refuse_irreversible(&mut restored(&source, &saved[2], V2), "pay");
        accept(&mut cached(V1), "pay", "{}");
    });
    caveat_1_first.join().unwrap();
    caveat_2_first.join().unwrap();
}

#[test]
fn a_bundle_is_read_under_the_defaults_too() {
    let bundle = |root: String| {
        link::bundle(&[
            BundlePart {
                name: "notes".into(),
                source: "module notes;\nclaim noted;\n".into(),
            },
            BundlePart {
                name: "main".into(),
                source: format!("use notes;\n{root}"),
            },
        ])
    };
    let source = bundle(reports(MEMBERS, false, "", BY_MEMBER));
    refused_at_the_limit(
        &outcome(&mut open(&source, V1), "retract", PAYLOAD),
        "bundle",
    );
    let mut session = pinged(&source, V2);
    for saved in forms(&session) {
        assert!(saved.contains(MARKER), "{saved}");
        assert!(!saved.contains("module_bindings"), "{saved}");
        accept(&mut restored(&source, &saved, V2), "retract", PAYLOAD);
        refused_at_the_limit(
            &outcome(
                &mut restored(&source, &unmarked(&saved), V2),
                "retract",
                PAYLOAD,
            ),
            &saved,
        );
    }
    accept(&mut session, "retract", PAYLOAD);
    let source = bundle(refund(PLAIN, ""));
    let mut session = open(&source, V2);
    accept(&mut session, "read_email", "{}");
    refuse_irreversible(&mut session, "pay");
}

/// Module `m` of tests/fixtures/module-bindings/collision.bundle. The root
/// below declares a `hold` too, so the module-binding correction reads the
/// bundle and its saves say `"module_bindings":"scoped"`.
const COLLIDING: &str = "module m;\nstate hold = 7;\nstate v = 0;\nfn add(a,b) = a+b;\nevent go;\non go set v = add( hold , because );\n";

/// A bundle every marker applies to: the module-binding correction reads it,
/// it declares `work skips other routes;` with a route 1.5.0 read past a
/// `true` (finding D116), and it has an irreversible series that does not
/// say `strict`.
fn every_marker() -> String {
    link::bundle(&[
        BundlePart {
            name: "m".into(),
            source: COLLIDING.into(),
        },
        BundlePart {
            name: "main".into(),
            source: format!(
                "use m;\nstate because = 3;\nstate hold = 11;\ndecisions ship limit 1 irreversible;\n{}",
                reports(
                    MEMBERS,
                    true,
                    "define enabled = true;\n",
                    "enabled and report == report.$r"
                )
            ),
        },
    ])
}

#[test]
fn the_defaults_marker_follows_the_module_and_route_markers() {
    const ALL: &str = r#""module_bindings":"scoped","routes":"end-at-true","defaults":"2","#;
    const LEGACY: &str =
        r#""module_bindings":"legacy-hold-capture","routes":"end-at-true","defaults":"2","#;
    let source = every_marker();
    let before = forms(&pinged(&source, V1));
    let written = forms(&pinged(&source, V2));
    for form in 0..3 {
        assert!(
            before[form].contains(r#""module_bindings":"scoped","routes":"end-at-true","#),
            "{}",
            before[form]
        );
        assert!(written[form].contains(ALL), "{}", written[form]);
        assert_eq!(written[form], marked(&before[form]), "{}", FORMS[form]);
        let mut session = restored(&source, &written[form], V2);
        assert_eq!(
            forms(&session),
            rewritten(form, &written),
            "{}",
            FORMS[form]
        );
        // The route marker still chooses the route reading: with it the
        // copies after the `true` count, and the event passes the limit.
        let result = outcome(&mut session, "retract", PAYLOAD);
        assert_eq!(result["code"], "work_limit", "{}", result["message"]);
        // Each marker chooses its own reading, whatever the others say:
        // without the route marker the session counts as 1.5.0 did, and
        // with the other module binding it reads the module's `hold` as the
        // program's, still under Caveat 2's defaults.
        let as_1_5_0 = written[form].replacen(r#""routes":"end-at-true","#, "", 1);
        assert_ne!(as_1_5_0, written[form]);
        let mut session = restored(&source, &as_1_5_0, V2);
        accept(&mut session, "retract", PAYLOAD);
        assert!(!forms(&session)[0].contains("routes"));
        assert!(forms(&session)[0].contains(MARKER));
        let legacy = written[form].replacen(
            r#""module_bindings":"scoped","#,
            r#""module_bindings":"legacy-hold-capture","#,
            1,
        );
        assert_ne!(legacy, written[form]);
        let mut session = restored(&source, &legacy, V2);
        assert!(
            forms(&session)[0].contains(LEGACY),
            "{}",
            forms(&session)[0]
        );
        let result = accept(&mut session, "m__go", "{}");
        assert_eq!(result["snapshot"]["values"]["m__v"], 14.0);
        let mut session = restored(&source, &written[form], V2);
        let result = accept(&mut session, "m__go", "{}");
        assert_eq!(result["snapshot"]["values"]["m__v"], 10.0);
    }
}

/// A program whose state save outgrows 4,096 bytes with its first event, so
/// that its compact save is the replay save for as long as that fits. Its
/// one routed rule makes its count depend on the defaults.
fn outgrown() -> String {
    let mut source = String::from(
        "claim ok;\nstate z = 0;\nevent fill;\nevent ping;\nevent pong a min 0 max 99999, b min 0 max 99999, c min 0 max 99999, d min 0 max 99999;\non ping set z = z + 1;\non pong when a == 1 set z = 0;\n",
    );
    for index in 0..200 {
        source.push_str(&format!("state s{index} = 0;\non fill set s{index} = 1;\n"));
    }
    source
}

#[test]
fn the_marker_counts_toward_a_replay_saves_bytes() {
    // The marker's 15 bytes are among a replay save's 4,096, so near that
    // bound a session under Caveat 2's defaults writes its state save where
    // the same session under Caveat 1's still writes a replay save.
    const BOUND: usize = 4096;
    const PONG: &str = r#"{"a": 99999, "b": 99999, "c": 99999, "d": 99999}"#;
    let source = outgrown();
    for (form, name) in FORMS.into_iter().enumerate().skip(1) {
        let compact = |session: &ReactiveSession| forms(session)[form].clone();
        let mut one = open(&source, V1);
        let mut two = open(&source, V2);
        accept(&mut one, "fill", "{}");
        accept(&mut two, "fill", "{}");
        assert!(forms(&one)[0].len() > BOUND);
        let mut crossed = false;
        loop {
            let (before, saved) = (compact(&one), compact(&two));
            if schema(&before) != name {
                break;
            }
            assert!(before.len() <= BOUND);
            if schema(&saved) == name {
                assert!(saved.len() <= BOUND, "{}", saved.len());
                assert_eq!(saved, marked(&before), "{}", name);
            } else {
                // Only the marker keeps it from fitting.
                assert_eq!(saved, forms(&two)[0], "{}", name);
                assert!(before.len() + MARKER.len() > BOUND, "{}", before.len());
                crossed = true;
            }
            assert_eq!(forms(&restored(&source, &saved, V2))[0], forms(&two)[0]);
            // Long entries up to the bound, then short ones through the
            // last bytes before it.
            let (event, payload) = if before.len() + 128 < BOUND {
                ("pong", PONG)
            } else {
                ("ping", "{}")
            };
            accept(&mut one, event, payload);
            accept(&mut two, event, payload);
        }
        assert!(crossed, "{}", name);
        assert_eq!(compact(&two), forms(&two)[0], "{}", name);
    }
}

fn snapshot(session: &ReactiveSession) -> Value {
    serde_json::to_value(session.snapshot()).unwrap()
}

fn names(value: &Value) -> Vec<String> {
    value
        .as_array()
        .unwrap_or_else(|| panic!("not a list: {value}"))
        .iter()
        .map(|item| item.as_str().unwrap().to_string())
        .collect()
}

/// Two readings and every way of taking the smaller or the larger: the
/// choices of Choices 0.1, the standard `min` and `max` written in a rule,
/// `min` through a wrapper, `clamp`, whose body calls both, a fold with `max`
/// as its reducer, and a `define` that calls `min`.
const EXTREMA: &str = r#"
evidence ea from "a";
evidence eb from "b";
readings a from ea limit 2;
readings b from eb limit 2;
readings trail from ea limit 4;
state lo = 0;
state hi = 0;
state m_lo = 0;
state m_hi = 0;
state wrapped = 0;
state clamped = 0;
state folded = 0;
state defined = 0;
state nested = 0;
fn worst(x, y) = min(x, y);
define smaller = min(latest(a), latest(b));
event put x min -10000000 max 10000000, y min -10000000 max 10000000;
on put sample a = x;
on put sample b = y;
on put sample trail = x;
on put sample trail = y;
on put set lo = lowest(latest(a), latest(b));
on put set hi = highest(latest(a), latest(b));
on put set m_lo = min(latest(a), latest(b));
on put set m_hi = max(latest(a), latest(b));
on put set wrapped = worst(latest(a), latest(b));
on put set clamped = clamp(latest(a), -20000000, latest(b));
on put set folded = fold_history(trail, -20000000, max);
on put set defined = smaller;
on put set nested = max(min(latest(a), latest(b)), -20000000);
"#;

const EXTREMA_STATES: [&str; 9] = [
    "lo", "hi", "m_lo", "m_hi", "wrapped", "clamped", "folded", "defined", "nested",
];

/// Item 2 of docs/2.0-CANDIDATES.md. Under Caveat 2's defaults a `min` or
/// `max` the program calls outside a function body rests on what `lowest` or
/// `highest` rests on: the argument it returned, with the other in its
/// lineage, and the same value, bit for bit. Under Caveat 1's it rests on
/// both, as it always has. A wrapper, `clamp` and a fold's reducer rest on
/// what they did, under either.
#[test]
fn under_caveat_2_min_and_max_rest_on_the_argument_they_return() {
    let pairs = [
        (3.0, 8.0),
        (8.0, 3.0),
        (5.0, 5.0),
        (0.0, -0.0),
        (-0.0, 0.0),
        (-10000000.0, 10000000.0),
        (-2.5, -2.25),
        (41.75, 41.5),
    ];
    for (x, y) in pairs {
        let payload = serde_json::json!({ "x": x, "y": y }).to_string();
        let views = [V1, V2].map(|defaults| {
            let mut session = open(EXTREMA, defaults);
            accept(&mut session, "put", &payload);
            snapshot(&session)
        });
        let grounds = |view: &Value, state: &str| names(&view["value_grounds"][state]["evidence"]);
        let lineage = |view: &Value, state: &str| {
            names(&view["qualified_values"][state]["provenance"]["evidence"])
        };
        let both = ["a@1", "b@1"].map(String::from).to_vec();
        for state in EXTREMA_STATES {
            assert_eq!(
                views[0]["values"][state].as_f64().unwrap().to_bits(),
                views[1]["values"][state].as_f64().unwrap().to_bits(),
                "{state} of ({x:?}, {y:?})"
            );
        }
        // Caveat 1's: the standard functions rest on both arguments.
        for state in ["m_lo", "m_hi", "defined", "nested"] {
            assert_eq!(grounds(&views[0], state), both, "{state} ({x:?}, {y:?})");
        }
        // Caveat 2's: on what `lowest` and `highest` rest on, ties included,
        // and the argument that was only compared stays in the lineage.
        for (state, choice) in [
            ("m_lo", "lo"),
            ("m_hi", "hi"),
            ("defined", "lo"),
            ("nested", "lo"),
        ] {
            assert_eq!(
                grounds(&views[1], state),
                grounds(&views[1], choice),
                "{state} ({x:?}, {y:?})"
            );
            assert_eq!(grounds(&views[1], state).len(), 1, "{state}");
            assert_eq!(lineage(&views[1], state), both, "{state} ({x:?}, {y:?})");
        }
        // The choices themselves, and everything that is not a call the
        // program wrote outside a function body, read alike under both.
        for state in ["lo", "hi", "wrapped", "clamped", "folded"] {
            for of in ["value_grounds", "qualified_values"] {
                assert_eq!(
                    views[0][of][state], views[1][of][state],
                    "{of} of {state} ({x:?}, {y:?})"
                );
            }
        }
        for state in ["wrapped", "clamped"] {
            assert_eq!(grounds(&views[1], state), both, "{state} ({x:?}, {y:?})");
        }
    }
}

/// A program from before 1.6.0 may define its own `fn lowest` or `fn highest`,
/// and Choices 0.1 keeps them. They have no part in how Caveat 2's defaults
/// read `min` and `max`: the call is still the standard one, with its value,
/// resting on the argument it returns, and the program's functions are
/// called where the program calls them, resting on both arguments.
#[test]
fn under_caveat_2_a_programs_own_lowest_is_not_what_min_becomes() {
    const OWN: &str = r#"
evidence ea from "a";
evidence eb from "b";
readings a from ea limit 2;
readings b from eb limit 2;
state least = 0;
state most = 0;
state own_low = 0;
state own_high = 0;
fn lowest(x, y) = x + y + 1000;
fn highest(x, y) = x - y - 1000;
event put x min -100 max 100, y min -100 max 100;
on put sample a = x;
on put sample b = y;
on put set least = min(latest(a), latest(b));
on put set most = max(latest(a), latest(b));
on put set own_low = lowest(latest(a), latest(b));
on put set own_high = highest(latest(a), latest(b));
"#;
    let views = [V1, V2].map(|defaults| {
        let mut session = open(OWN, defaults);
        accept(&mut session, "put", r#"{"x":3,"y":8}"#);
        (snapshot(&session), session.save_json().unwrap())
    });
    let grounds = |view: &Value, state: &str| names(&view["value_grounds"][state]["evidence"]);
    let both = ["a@1", "b@1"].map(String::from).to_vec();
    for (view, _) in &views {
        for (state, value) in [
            ("least", 3.0),
            ("most", 8.0),
            ("own_low", 1011.0),
            ("own_high", -1005.0),
        ] {
            assert_eq!(view["values"][state], serde_json::json!(value), "{state}");
        }
        for state in ["own_low", "own_high"] {
            assert_eq!(grounds(view, state), both, "{state}");
        }
    }
    for state in ["least", "most"] {
        assert_eq!(grounds(&views[0].0, state), both, "{state}");
    }
    assert_eq!(grounds(&views[1].0, "least"), ["a@1"]);
    assert_eq!(grounds(&views[1].0, "most"), ["b@1"]);
    assert!(!views[0].1.contains("\"defaults\""));
    assert!(views[1].1.contains("\"defaults\":\"2\""));
}

/// What the change is for (third agent test): withdrawing a report that was
/// not the lowest no longer flags what was decided on the lowest, and no
/// longer hands its caveat to the decision. Withdrawing the report that was
/// returned still does.
#[test]
fn under_caveat_2_withdrawing_the_report_min_did_not_return_flags_nothing() {
    let source = r#"
evidence ea from "low";
evidence eb from "high";
evidence audit from "audit";
caveat stale consequence material;
stale qualifies eb;
readings a from ea limit 1;
readings b from eb limit 1;
decisions rating limit 2;
state flagged = 0;
event load;
event decide;
event retract_a;
event retract_b;
event probe;
on load sample a = 12;
on load sample b = 40;
on decide commit rating because enough using min(latest(a), latest(b));
on retract_a when not observed(audit) reveal audit;
on retract_a withdraw latest(a) because audit;
on retract_b when not observed(audit) reveal audit;
on retract_b withdraw latest(b) because audit;
on probe set flagged = if(rests_on_withdrawn(rating), 1, 0);
"#;
    for (defaults, on_both) in [(V1, true), (V2, false)] {
        let mut session = open(source, defaults);
        for event in ["load", "decide"] {
            accept(&mut session, event, "{}");
        }
        let view = snapshot(&session);
        assert_eq!(view["commitment_bases"]["rating@1"]["value"], 12.0);
        let grounds = &view["commitment_grounds"]["rating@1"];
        let expected: &[&str] = if on_both { &["a@1", "b@1"] } else { &["a@1"] };
        assert_eq!(names(&grounds["evidence"]), expected, "{defaults:?}");
        let expected: &[&str] = if on_both { &["stale"] } else { &[] };
        assert_eq!(names(&grounds["caveats"]), expected, "{defaults:?}");
        assert_eq!(
            names(&view["commitment_bases"]["rating@1"]["provenance"]["evidence"]),
            ["a@1", "b@1"],
            "{defaults:?}"
        );
        for event in ["retract_b", "probe"] {
            accept(&mut session, event, "{}");
        }
        assert_eq!(
            snapshot(&session)["values"]["flagged"],
            if on_both { 1.0 } else { 0.0 },
            "{defaults:?}"
        );
        for event in ["retract_a", "probe"] {
            accept(&mut session, event, "{}");
        }
        assert_eq!(snapshot(&session)["values"]["flagged"], 1.0, "{defaults:?}");
    }
}

/// A program is affected by the reading of `min` and `max` exactly when it
/// writes a call of one outside a function body: only then do its saves name
/// Caveat 2's defaults. The choices, a wrapper, `clamp`, `time_text`, a
/// fold's reducer and a module's own `min` read alike under both, and their
/// saves keep their bytes.
#[test]
fn only_a_min_or_max_the_program_calls_outside_a_function_names_the_defaults() {
    let head = "evidence ea from \"a\";\nevidence eb from \"b\";\nreadings a from ea limit 4;\nreadings b from eb limit 4;\nstate v = 0;\nevent put x min -100 max 100, y min -100 max 100;\non put sample a = x;\non put sample b = y;\n";
    let program = |rest: &str| format!("{head}{rest}");
    let payloads = [r#"{"x":3,"y":8}"#, r#"{"x":9,"y":-4}"#, r#"{"x":5,"y":5}"#];
    let played = |source: &str, defaults: Defaults| {
        let mut session = open(source, defaults);
        let mut written = vec![forms(&session)];
        for payload in payloads {
            accept(&mut session, "put", payload);
            written.push(forms(&session));
        }
        written
    };
    let affected = [
        ("min in a rule", "on put set v = min(latest(a), latest(b));\n"),
        ("max in a rule", "on put set v = max(latest(a), latest(b));\n"),
        ("a guard", "on put when min(latest(a), latest(b)) > 0 set v = 1;\n"),
        (
            "an argument of a wrapper",
            "fn twice(x) = x * 2;\non put set v = twice(max(latest(a), latest(b)));\n",
        ),
        (
            "a define a rule reads",
            "define smaller = min(latest(a), latest(b));\non put set v = smaller;\n",
        ),
        (
            "a define nothing reads",
            "define smaller = min(latest(a), latest(b));\non put set v = latest(a);\n",
        ),
        (
            "a fold's start",
            "fn sum(acc, value) = acc + value;\non put set v = fold_history(a, min(latest(a), latest(b)), sum);\n",
        ),
        (
            "a procedure a rule calls",
            "proc pick() { set v = max(latest(a), latest(b)); };\non put call pick();\n",
        ),
        (
            "a procedure nothing calls",
            "proc pick() { set v = max(latest(a), latest(b)); };\non put set v = latest(a);\n",
        ),
        (
            "a binding",
            "bind clock.text = time_text(min(latest(a), latest(b))) when has_sample(b);\n",
        ),
        (
            "a binding's condition",
            "bind clock.text = time_text(latest(a)) when has_sample(b) and max(latest(a), latest(b)) > 0;\n",
        ),
        (
            "a state's first value",
            "state w = min(1, 2);\non put set v = latest(a) + w;\n",
        ),
    ];
    for (name, rest) in affected {
        let source = program(rest);
        let (one, two) = (played(&source, V1), played(&source, V2));
        for (before, after) in one.iter().zip(&two) {
            for (form, saved) in after.iter().enumerate() {
                assert!(saved.contains(MARKER), "{name}: {saved}");
                assert!(!before[form].contains(MARKER), "{name}");
            }
        }
    }
    let alike = [
        ("lowest", "on put set v = lowest(latest(a), latest(b));\n"),
        ("highest", "on put set v = highest(latest(a), latest(b));\n"),
        (
            "choose",
            "on put set v = choose(latest(a) < latest(b), latest(a), latest(b));\n",
        ),
        (
            "if",
            "on put set v = if(latest(a) < latest(b), latest(a), latest(b));\n",
        ),
        (
            "a wrapper",
            "fn worst(x, y) = min(x, y);\non put set v = worst(latest(a), latest(b));\n",
        ),
        (
            "a wrapper of a wrapper",
            "fn worst(x, y) = max(min(x, y), 0);\nfn twice(x, y) = worst(x, y) * 2;\non put set v = twice(latest(a), latest(b));\n",
        ),
        ("clamp", "on put set v = clamp(latest(a), -200, latest(b));\n"),
        (
            "time_text",
            "bind clock.text = time_text(latest(a)) when has_sample(a);\n",
        ),
        (
            "a fold's reducer",
            "on put set v = fold_history(a, -200, max);\n",
        ),
        (
            "a fold's reducer that calls min",
            "fn least(acc, value) = min(acc, value);\non put set v = fold_history(b, 200, least);\n",
        ),
        ("no call", "on put set v = latest(a) + latest(b);\n"),
    ];
    for (name, rest) in alike {
        let source = program(rest);
        let (one, two) = (played(&source, V1), played(&source, V2));
        assert_eq!(one, two, "{name}");
        assert!(
            one.iter().flatten().all(|saved| !saved.contains(MARKER)),
            "{name}"
        );
    }
    // A module may declare its own `min`: its calls are that function's, with
    // both arguments as grounds, under either defaults.
    let bundle = link::bundle(&[
        BundlePart {
            name: "gauge".into(),
            source: "module gauge;\nfn min(x, y) = x + y;\nstate sum = 0;\nevent add left min 0 max 9, right min 0 max 9;\non add set sum = min(left, right);\n".into(),
        },
        BundlePart {
            name: "main".into(),
            source: "use gauge;\nstate seen = 0;\nevent look;\non look set seen = seen + 1;\n".into(),
        },
    ]);
    let play = |defaults: Defaults| {
        let mut session = open(&bundle, defaults);
        accept(&mut session, "gauge__add", r#"{"left":4,"right":3}"#);
        assert_eq!(snapshot(&session)["values"]["gauge__sum"], 7.0);
        forms(&session)
    };
    let (one, two) = (play(V1), play(V2));
    assert_eq!(one, two);
    assert!(one.iter().all(|saved| !saved.contains(MARKER)));
}

/// A session keeps its reading of `min` and `max` with its defaults: a save
/// under Caveat 2's names them and restores to a session whose minimum rests
/// on the argument returned, through every form, and a save under Caveat 1's
/// names none and goes on resting on both, whichever defaults are newest.
#[test]
fn a_restored_session_keeps_its_reading_of_min_and_max() {
    let first = r#"{"x":3,"y":8}"#;
    let second = r#"{"x":9,"y":-4}"#;
    let grounds =
        |session: &ReactiveSession| names(&snapshot(session)["value_grounds"]["m_lo"]["evidence"]);
    for (defaults, expected) in [(V1, vec!["a@2", "b@2"]), (V2, vec!["b@2"])] {
        let mut session = open(EXTREMA, defaults);
        accept(&mut session, "put", first);
        let written = forms(&session);
        let mut straight = session.clone();
        accept(&mut straight, "put", second);
        assert_eq!(grounds(&straight), expected, "{defaults:?}");
        for (form, saved) in written.iter().enumerate() {
            assert_eq!(saved.contains(MARKER), defaults == V2, "{saved}");
            let mut again = restored(EXTREMA, saved, V2);
            assert_eq!(
                forms(&again),
                rewritten(form, &written),
                "{defaults:?} {form}"
            );
            accept(&mut again, "put", second);
            assert_eq!(grounds(&again), expected, "{defaults:?} {form}");
            assert_eq!(forms(&again)[0], forms(&straight)[0], "{defaults:?} {form}");
            if defaults == V2 {
                assert_eq!(restore(EXTREMA, saved, V1).unwrap_err(), LATER);
                // Without its marker the save is one Caveat 1's wrote: the
                // session then reads `min` as resting on both.
                let mut other = restored(EXTREMA, &unmarked(saved), V2);
                accept(&mut other, "put", second);
                assert_eq!(grounds(&other), ["a@2", "b@2"], "{form}");
            } else {
                let mut again = restored(EXTREMA, saved, V1);
                accept(&mut again, "put", second);
                assert_eq!(grounds(&again), expected, "{form}");
            }
        }
    }
}

/// D139 (#617) made a `resolve` value expand the program's functions as every
/// other expression does. Its `min` is then the standard one, which Caveat
/// 2's defaults read as resting on the argument it returns: a session under
/// them names them, and `caveat check --caveat-2` reports the line
/// (`c016_is_reported_where_a_call_of_min_or_max_is_written` in
/// runtime/tests/check.rs).
const RESOLVED_MIN: &str = r#"claim pilot_working;
evidence plan_review from "planning review";
evidence usage_feed from "weekly active users";
evidence seats_feed from "seats on the plan";
readings usage from usage_feed limit 4;
readings seats from seats_feed limit 4;
decisions pilot limit 2;
event plan score min 0 max 10;
event count users min 0 max 1000, cap min 0 max 1000;
event close;
on plan reveal plan_review supports pilot_working;
on plan commit pilot because enough using qualified(score, plan_review);
on count sample usage = users;
on count sample seats = cap;
on close resolve pilot = min(latest(usage), latest(seats)) because latest(usage);
bind pilot.outcome = outcome(pilot) when resolved(pilot);
"#;

#[test]
fn d139_a_resolve_value_that_calls_min_is_read_under_the_sessions_defaults() {
    let record = [
        ("plan", r#"{"score":7}"#),
        ("count", r#"{"users":60,"cap":80}"#),
        ("close", "{}"),
    ];
    let sessions = [V1, V2].map(|defaults| {
        let mut session = open(RESOLVED_MIN, defaults);
        for (event, payload) in record {
            accept(&mut session, event, payload);
        }
        session
    });
    assert_eq!(sessions[0].named_defaults(), V1);
    assert_eq!(sessions[1].named_defaults(), V2);
    for (session, named) in sessions.iter().zip([false, true]) {
        assert_eq!(snapshot(session)["bindings"]["pilot"]["outcome"], 60.0);
        for saved in forms(session) {
            assert_eq!(saved.contains(MARKER), named, "{saved}");
        }
    }
    // This release opens it under Caveat 2's.
    let fresh = ReactiveSession::from_source(RESOLVED_MIN).unwrap();
    assert_eq!(fresh.named_defaults(), V2);
}

/// The project's own ledger (ledger/README.md) is an affected program: it
/// has routes and does not declare `work skips other routes;`. Its whole
/// record replays under Caveat 2's defaults as it does under Caveat 1's.
/// Every event is accepted and leaves the same view, and at the end the
/// snapshots are the same and the saves differ by the marker alone, so 2.0
/// reads the record as 1.x wrote it.
///
/// Ignored in the usual runs: the jobs that run them keep the ledger's
/// events out of reach, so that a push which only adds events need not run
/// them again (scripts/ci-reuse/README.md). The optimized-builds job of
/// .github/workflows/runtime.yml runs it on every push. If it fails after a
/// change to ledger/project.cav, the ledger has come to read differently
/// under Caveat 2's defaults: spec/caveat-defaults-0.1.md says how.
#[test]
#[ignore = "reads ledger/events.jsonl; the optimized-builds job runs it"]
fn the_projects_own_ledger_replays_alike_under_both_defaults() {
    let ledger = concat!(env!("CARGO_MANIFEST_DIR"), "/../ledger/");
    let read = |name: &str| std::fs::read_to_string(format!("{ledger}{name}")).unwrap();
    let (source, record) = (read("project.cav"), read("events.jsonl"));
    let (mut one, mut two) = (open(&source, V1), open(&source, V2));
    let mut events = 0;
    for (index, line) in record.lines().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        let entry: Value = serde_json::from_str(line).unwrap();
        let event = entry["event"].as_str().unwrap();
        let payload = entry
            .get("payload")
            .map_or_else(|| "{}".to_string(), Value::to_string);
        let [before, after] = [&mut one, &mut two].map(|session| {
            let outcome = session.dispatch_view_outcome_json(event, &payload).unwrap();
            serde_json::to_string(&outcome).unwrap()
        });
        let at = format!("line {}: {event} {payload}", index + 1);
        assert!(before.contains(r#""outcome":"accepted""#), "{at}: {before}");
        assert!(before == after, "{at}");
        events += 1;
    }
    assert!(events >= 760, "{events}");
    assert!(snapshot(&one) == snapshot(&two));
    let (ones, twos) = (forms(&one), forms(&two));
    for (form, saved) in twos.iter().enumerate() {
        assert!(!ones[form].contains(MARKER), "{}", FORMS[form]);
        // The marker's bytes count toward a replay save's 4,096, so at that
        // bound the session under Caveat 2's writes its state save where the
        // one under Caveat 1's still writes a replay save.
        let crossed = form > 0 && *saved == twos[0] && ones[form] != ones[0];
        assert!(crossed || unmarked(saved) == ones[form], "{}", FORMS[form]);
    }
}
