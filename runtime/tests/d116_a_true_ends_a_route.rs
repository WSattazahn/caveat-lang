//! D116: Routed Work 0.1 says a guard's route ends at the first term of any
//! other form, and a `true` is one, but 1.5.0 read past a `true`, written out,
//! in parentheses or named by a define. Under `work skips other routes;` it
//! counted no work for the copies that a term after such a `true` routed
//! elsewhere, where the text counts them. A fresh session now counts as the
//! text says and marks its saves `"routes":"end-at-true"`. A save 1.5.0 wrote
//! has no marker and continues as 1.5.0 would have continued it, its count and
//! its bytes (spec/caveat-routed-work-0.1.md "Compatibility",
//! spec/caveat-save-0.1.md "Route reading"). The saves and outcomes below
//! marked as 1.5.0's were written by the published 1.5.0 package (sha256
//! 96d62570…, docs/releases/v1.5.0-npm-publication.json).
use caveat_runtime::link::{self, BundlePart};
use caveat_runtime::reactive::{Defaults, ModuleBindings, ReactiveSession, RestoreOptions};
use serde_json::Value;

const DECLARATION: &str = "work skips other routes;\n";

/// The steps of `touch`, the procedure each member's second rule calls.
const TOUCH_STEPS: usize = 40;

/// Members in the tests that reach the work limit.
const MEMBERS: usize = 100;

/// Two rules per member, each guarded by `guard`, which may read the event's
/// `report` and `loud`, with `head` before the declarations. The first sets
/// the member's value and the second calls `touch`. A copy whose guard is
/// evaluated counts 2 + `TOUCH_STEPS` steps, whether its guard holds or not
/// (Reactive 0.7), so `MEMBERS` members pass the 4,096-step work limit unless
/// the route sends the other members' copies elsewhere.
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
        "for report as $r {{\n    state $r_v = 1;\n    on retract when {guard} set $r_v = 0;\n    on retract when {guard} call touch();\n}};\n"
    ));
    source
}

/// Loaded under Caveat 1's defaults, where the declaration decides whether a
/// copy routed elsewhere counts. Under Caveat 2's none counts, declared or
/// not (spec/caveat-defaults-0.1.md; `tests/defaults.rs` reads both).
fn load(source: &str, guard: &str, declared: bool) -> ReactiveSession {
    ReactiveSession::from_source_under(source, Defaults::Caveat1)
        .unwrap_or_else(|error| panic!("{guard} (declared {declared}): {error:?}"))
}

fn outcome(session: &mut ReactiveSession, event: &str, payload: &str) -> Value {
    serde_json::to_value(session.dispatch_outcome_json(event, payload).unwrap()).unwrap()
}

const PAYLOAD: &str = r#"{"report": "r5", "loud": 0}"#;
const ENABLED: &str = "define enabled = true;\n";
const BY_MEMBER: &str = "report == report.$r";
const BY_MEMBER_WHEN_QUIET: &str = "loud == 0 and report == report.$r";
const BY_MEMBER_WHEN_NOT_LOW: &str = "loud >= 0 and report == report.$r";

/// Whether `message` refuses the event where the copies of every member
/// count: at rule 196, the call of the 98th member, whose steps take the count
/// past 4,096. The message also names the procedure's step when that copy's
/// guard holds and the call runs.
fn over_the_limit(message: &Value) -> bool {
    let message = message.as_str().unwrap_or_default();
    message.starts_with("event retract, rule 196: ")
        && message.ends_with("event exceeds work limit 4096")
}

fn refused_at_the_limit(result: &Value, what: &str) {
    assert_eq!(
        result["outcome"], "rejected",
        "{what}: {}",
        result["message"]
    );
    assert_eq!(result["origin"], "limit", "{what}");
    assert_eq!(result["code"], "work_limit", "{what}");
    assert!(
        over_the_limit(&result["message"]),
        "{what}: {}",
        result["message"]
    );
}

/// Guards with a `true` before the term that names the member: the define
/// each needs, the guard, and the same guard without its `true`. 1.5.0 read
/// the route past the `true` to the member term; the route now ends there,
/// so the program is affected.
const ENDS_AT_TRUE: [(&str, &str, &str); 7] = [
    ("", "true and report == report.$r", BY_MEMBER),
    ("", "(true and report == report.$r)", BY_MEMBER),
    (ENABLED, "enabled and report == report.$r", BY_MEMBER),
    (
        "define on = true;\ndefine enabled = on;\n",
        "enabled and report == report.$r",
        BY_MEMBER,
    ),
    ("", "true and true and report == report.$r", BY_MEMBER),
    (
        "",
        "loud == 0 and true and report == report.$r",
        BY_MEMBER_WHEN_QUIET,
    ),
    (
        "",
        "loud == 0 and (true and report == report.$r)",
        BY_MEMBER_WHEN_QUIET,
    ),
];

/// Guards whose route names the member before any `true`, so both readings
/// give the same route and the program is not affected.
const ROUTED_EITHER_WAY: [(&str, &str, &str); 4] = [
    ("", BY_MEMBER, BY_MEMBER),
    ("", "report == report.$r and true", BY_MEMBER),
    (ENABLED, "report == report.$r and enabled", BY_MEMBER),
    (
        "",
        "report == report.$r and true and loud >= 0",
        BY_MEMBER_WHEN_NOT_LOW,
    ),
];

/// Guards with no route that names the member under either reading, because
/// the run ends at a term of another form first or holds no `NAME == VALUE`
/// term, so every copy counts: the definition each needs, the guard, and a
/// guard that decides the same.
const UNROUTED: [(&str, &str, &str); 8] = [
    ("", "1 == 1 and report == report.$r", BY_MEMBER),
    ("", "not false and report == report.$r", BY_MEMBER),
    ("", "false or report == report.$r", BY_MEMBER),
    (
        "fn enabled() = true;\n",
        "enabled() and report == report.$r",
        BY_MEMBER,
    ),
    ("", BY_MEMBER_WHEN_NOT_LOW, BY_MEMBER_WHEN_NOT_LOW),
    (
        "",
        "true and loud >= 0 and report == report.$r",
        BY_MEMBER_WHEN_NOT_LOW,
    ),
    ("", "true and loud > 0", "loud > 0"),
    ("", "true", "true"),
];

fn every_guard() -> impl Iterator<Item = (&'static str, &'static str, &'static str)> {
    ENDS_AT_TRUE
        .into_iter()
        .chain(ROUTED_EITHER_WAY)
        .chain(UNROUTED)
}

#[test]
fn a_true_ends_the_route_so_the_copies_after_it_count() {
    for (head, guard, _) in ENDS_AT_TRUE {
        let source = reports(MEMBERS, true, head, guard);
        let mut session = load(&source, guard, true);
        refused_at_the_limit(&outcome(&mut session, "retract", PAYLOAD), guard);
    }
}

#[test]
fn a_true_after_the_member_term_routes_as_before() {
    for (head, guard, _) in ROUTED_EITHER_WAY {
        let source = reports(MEMBERS, true, head, guard);
        let mut session = load(&source, guard, true);
        let result = outcome(&mut session, "retract", PAYLOAD);
        assert_eq!(
            result["outcome"], "accepted",
            "{guard}: {}",
            result["message"]
        );
        let values = &result["snapshot"]["values"];
        assert_eq!(values["r5_v"], 0.0, "{guard}");
        assert_eq!(values["r4_v"], 1.0, "{guard}");
        assert_eq!(values["r99_v"], 1.0, "{guard}");
        assert_eq!(values["n"], TOUCH_STEPS as f64, "{guard}");
    }
}

#[test]
fn a_term_of_another_form_still_ends_the_route() {
    for (head, guard, _) in UNROUTED {
        let source = reports(MEMBERS, true, head, guard);
        let mut session = load(&source, guard, true);
        refused_at_the_limit(&outcome(&mut session, "retract", PAYLOAD), guard);
    }
}

#[test]
fn without_the_declaration_every_copy_counts() {
    for (head, guard, _) in every_guard() {
        let source = reports(MEMBERS, false, head, guard);
        let mut session = load(&source, guard, false);
        refused_at_the_limit(&outcome(&mut session, "retract", PAYLOAD), guard);
    }
}

/// Members in `play`, few enough that every event stays under the limit.
const PLAY_MEMBERS: usize = 30;

/// The values after each of three events, every one under the work limit.
fn play(declared: bool, head: &str, guard: &str) -> Vec<Value> {
    let source = reports(PLAY_MEMBERS, declared, head, guard);
    let mut session = load(&source, guard, declared);
    [
        r#"{"report": "r5", "loud": 0}"#,
        r#"{"report": "r7", "loud": 1}"#,
        r#"{"report": "r0", "loud": -1}"#,
    ]
    .iter()
    .map(|payload| {
        let result = outcome(&mut session, "retract", payload);
        assert_eq!(
            result["outcome"], "accepted",
            "{guard} (declared {declared}) {payload}: {}",
            result["message"]
        );
        result["snapshot"]["values"].clone()
    })
    .collect()
}

#[test]
fn the_guards_decide_as_before_under_the_limit() {
    // Only the count depends on the route. With the declaration or without
    // it, each guard changes the same values as the same guard without its
    // `true`.
    let by_member = play(false, "", BY_MEMBER);
    let quiet = play(false, "", BY_MEMBER_WHEN_QUIET);
    let not_low = play(false, "", BY_MEMBER_WHEN_NOT_LOW);
    assert_ne!(by_member, quiet);
    assert_ne!(by_member, not_low);
    assert_ne!(quiet, not_low);
    for (head, guard, same) in every_guard() {
        let expected = play(false, "", same);
        for declared in [true, false] {
            assert_eq!(
                play(declared, head, guard),
                expected,
                "{guard} (declared {declared})"
            );
        }
    }
}

const PING: &str = "event ping;\non ping set n = n + 1;\n";

/// An affected program with a second event, `ping`, that no route reaches.
/// 1.5.0 accepted `PAYLOAD` in it only because it read the route past the
/// `true` that `enabled` names. The saves below are bound to this text.
fn relies_on_it() -> String {
    reports(MEMBERS, true, ENABLED, "enabled and report == report.$r") + PING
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
fn rewritten(form: usize, written: &[&str; 3]) -> [String; 3] {
    if form == 0 {
        [written[0], written[0], written[0]].map(str::to_owned)
    } else {
        written.map(str::to_owned)
    }
}

/// 1.5.0's saves of `relies_on_it()` after `ping`.
const PINGED_1_5_0: [&str; 3] = [
    r#"{"schema":"caveat-reactive-save/0.1","source_id":"fnv1a64:b358291f156f6977:4165","source_sha256":"67760b3bea33af68ceab4db45686404dc3e46431a4e5bff03906cd57c7b16f33","sequence":1,"last_event":"ping","elapsed":0.0,"states":{"n":{"value":1.0}},"graph":{}}"#,
    r#"{"schema":"caveat-replay-save/0.1","source_id":"fnv1a64:b358291f156f6977:4165","source_sha256":"67760b3bea33af68ceab4db45686404dc3e46431a4e5bff03906cd57c7b16f33","events":[["ping"]]}"#,
    r#"{"schema":"caveat-replay-save/0.2","sha256":"Z3YLO-ozr2jOq020VoZATcPkZDGk5b_wOQbNV8exbzM","events":"0"}"#,
];

/// 1.5.0's saves of `relies_on_it()` after `ping` and then `PAYLOAD`, which
/// a fresh session now refuses.
const RETRACTED_1_5_0: [&str; 3] = [
    r#"{"schema":"caveat-reactive-save/0.1","source_id":"fnv1a64:b358291f156f6977:4165","source_sha256":"67760b3bea33af68ceab4db45686404dc3e46431a4e5bff03906cd57c7b16f33","sequence":2,"last_event":"retract","elapsed":0.0,"states":{"n":{"value":41.0},"r5_v":{"value":0.0}},"graph":{}}"#,
    r#"{"schema":"caveat-replay-save/0.1","source_id":"fnv1a64:b358291f156f6977:4165","source_sha256":"67760b3bea33af68ceab4db45686404dc3e46431a4e5bff03906cd57c7b16f33","events":[["ping"],["retract",{"loud":0,"report":6}]]}"#,
    r#"{"schema":"caveat-replay-save/0.2","sha256":"Z3YLO-ozr2jOq020VoZATcPkZDGk5b_wOQbNV8exbzM","events":"0160"}"#,
];

/// What 1.5.0 writes once a session restored from one of `RETRACTED_1_5_0`,
/// replay log and all, accepts a second report, `r7`.
const PLAYED_ON_1_5_0: [&str; 3] = [
    r#"{"schema":"caveat-reactive-save/0.1","source_id":"fnv1a64:b358291f156f6977:4165","source_sha256":"67760b3bea33af68ceab4db45686404dc3e46431a4e5bff03906cd57c7b16f33","sequence":3,"last_event":"retract","elapsed":0.0,"states":{"n":{"value":81.0},"r5_v":{"value":0.0},"r7_v":{"value":0.0}},"graph":{}}"#,
    r#"{"schema":"caveat-replay-save/0.1","source_id":"fnv1a64:b358291f156f6977:4165","source_sha256":"67760b3bea33af68ceab4db45686404dc3e46431a4e5bff03906cd57c7b16f33","events":[["ping"],["retract",{"loud":0,"report":6}],["retract",{"loud":0,"report":8}]]}"#,
    r#"{"schema":"caveat-replay-save/0.2","sha256":"Z3YLO-ozr2jOq020VoZATcPkZDGk5b_wOQbNV8exbzM","events":"0160180"}"#,
];

const MARKER: &str = r#","routes":"end-at-true""#;

/// `saved` with the route marker where the runtime writes it: right after the
/// source digest, which is where `module_bindings` would come before it.
fn marked(saved: &str) -> String {
    let digest = ["\"source_sha256\":\"", "\"sha256\":\""]
        .iter()
        .find_map(|key| saved.find(key).map(|at| at + key.len()))
        .unwrap();
    let end = digest + saved[digest..].find('"').unwrap() + 1;
    format!("{}{MARKER}{}", &saved[..end], &saved[end..])
}

fn restored(source: &str, saved: &str) -> ReactiveSession {
    restored_with(source, saved, None)
}

/// `saved` restored with the module bindings a host may name.
fn restored_with(source: &str, saved: &str, bindings: Option<ModuleBindings>) -> ReactiveSession {
    let options = RestoreOptions {
        module_bindings: bindings,
    };
    ReactiveSession::restore_json_with_options(source, saved, &options)
        .unwrap_or_else(|error| panic!("{saved} ({bindings:?}): {error}"))
}

const R7: &str = r#"{"report": "r7", "loud": 0}"#;

#[test]
fn the_saves_1_5_0_wrote_continue_its_count_and_its_bytes() {
    let source = relies_on_it();
    // Module bindings a host names take restore another way, and change
    // nothing else here: 1.5.0 writes the same bytes with each.
    for bindings in [
        None,
        Some(ModuleBindings::Scoped),
        Some(ModuleBindings::LegacyHoldCapture),
    ] {
        for (form, saved) in RETRACTED_1_5_0.into_iter().enumerate() {
            assert_eq!(schema(saved), FORMS[form]);
            let what = format!("{} ({bindings:?})", FORMS[form]);
            let mut session = restored_with(&source, saved, bindings);
            assert_eq!(forms(&session), rewritten(form, &RETRACTED_1_5_0), "{what}");
            let result = outcome(&mut session, "retract", R7);
            assert_eq!(
                result["outcome"], "accepted",
                "{what}: {}",
                result["message"]
            );
            let values = &result["snapshot"]["values"];
            assert_eq!(values["r5_v"], 0.0, "{what}");
            assert_eq!(values["r7_v"], 0.0, "{what}");
            assert_eq!(values["r4_v"], 1.0, "{what}");
            assert_eq!(values["n"], (2 * TOUCH_STEPS + 1) as f64, "{what}");
            assert_eq!(forms(&session), rewritten(form, &PLAYED_ON_1_5_0), "{what}");
        }
    }
}

#[test]
fn a_fresh_session_marks_its_saves_and_restores_on_its_own_count() {
    let source = relies_on_it();
    let mut fresh = ReactiveSession::from_source(&source).unwrap();
    assert_eq!(outcome(&mut fresh, "ping", "{}")["outcome"], "accepted");
    let written = forms(&fresh);
    for form in 0..3 {
        // The bytes 1.5.0 wrote for the same history, and the marker.
        assert_eq!(written[form], marked(PINGED_1_5_0[form]), "{}", FORMS[form]);
    }
    refused_at_the_limit(&outcome(&mut fresh, "retract", PAYLOAD), "fresh");
    let written = written.each_ref().map(String::as_str);
    for (form, saved) in written.into_iter().enumerate() {
        let mut session = restored(&source, saved);
        assert_eq!(
            forms(&session),
            rewritten(form, &written),
            "{}",
            FORMS[form]
        );
        refused_at_the_limit(
            &outcome(&mut session, "retract", PAYLOAD),
            &format!("marked {}", FORMS[form]),
        );
        // The same history without the marker is 1.5.0's, and goes on with
        // 1.5.0's count.
        let mut session = restored(&source, PINGED_1_5_0[form]);
        let result = outcome(&mut session, "retract", PAYLOAD);
        assert_eq!(
            result["outcome"], "accepted",
            "{}: {}",
            FORMS[form], result["message"]
        );
        assert_eq!(
            forms(&session)[form],
            RETRACTED_1_5_0[form],
            "{}",
            FORMS[form]
        );
    }
}

#[test]
fn only_a_program_whose_routes_the_readings_change_is_marked() {
    for (head, guard, _) in every_guard() {
        for declared in [true, false] {
            let source = reports(PLAY_MEMBERS, declared, head, guard);
            let affected = declared && ENDS_AT_TRUE.iter().any(|(_, g, _)| *g == guard);
            for saved in forms(&load(&source, guard, declared)) {
                assert_eq!(
                    saved.contains(MARKER),
                    affected,
                    "{guard} (declared {declared}): {saved}"
                );
                assert_eq!(saved.contains("routes"), affected, "{saved}");
            }
        }
    }
}

#[test]
fn a_marker_where_the_readings_agree_is_dropped() {
    // As for `module_bindings`: both readings count such a program the same,
    // so a marker on its save changes nothing and is not written again. The
    // second program would be affected if it declared the statement.
    for (declared, head, guard) in [
        (true, "", "report == report.$r and true"),
        (false, ENABLED, "enabled and report == report.$r"),
    ] {
        let source = reports(PLAY_MEMBERS, declared, head, guard);
        let mut session = load(&source, guard, declared);
        assert_eq!(
            outcome(&mut session, "retract", PAYLOAD)["outcome"],
            "accepted"
        );
        let written = forms(&session);
        let written = written.each_ref().map(String::as_str);
        for (form, saved) in written.into_iter().enumerate() {
            let what = format!("{guard} (declared {declared}): {}", FORMS[form]);
            let mut session = restored(&source, &marked(saved));
            assert_eq!(forms(&session), rewritten(form, &written), "{what}");
            let mut unmarked = restored(&source, saved);
            assert_eq!(
                outcome(&mut session, "retract", R7),
                outcome(&mut unmarked, "retract", R7),
                "{what}"
            );
            assert_eq!(forms(&session), forms(&unmarked), "{what}");
        }
    }
}

#[test]
fn a_malformed_marker_is_refused() {
    let source = relies_on_it();
    for saved in PINGED_1_5_0.map(marked) {
        for wrong in [
            r#""routes":"read-past""#,
            r#""routes":"End-at-true""#,
            r#""routes":null"#,
            r#""routes":0"#,
            r#""routes":true"#,
            r#""routes":["end-at-true"]"#,
            r#""routes":"end-at-true","routes":"end-at-true""#,
        ] {
            let edited = saved.replacen(&MARKER[1..], wrong, 1);
            assert_ne!(edited, saved);
            let error = ReactiveSession::restore_json(&source, &edited)
                .err()
                .unwrap_or_else(|| panic!("{edited} restored"));
            assert!(error.starts_with("cannot restore save: "), "{error}");
        }
    }
}

#[test]
fn the_program_cache_keeps_each_reading_to_its_own_session() {
    // Opening and restoring share the program this thread loaded, so each
    // order is tried on a thread of its own.
    let fresh_first = std::thread::spawn(|| {
        let source = relies_on_it();
        let mut fresh = ReactiveSession::from_source_cached(&source).unwrap();
        refused_at_the_limit(&outcome(&mut fresh, "retract", PAYLOAD), "fresh");
        let mut session = restored(&source, RETRACTED_1_5_0[0]);
        assert_eq!(outcome(&mut session, "retract", R7)["outcome"], "accepted");
        let mut fresh = ReactiveSession::from_source_cached(&source).unwrap();
        refused_at_the_limit(&outcome(&mut fresh, "retract", PAYLOAD), "fresh again");
    });
    let restored_first = std::thread::spawn(|| {
        let source = relies_on_it();
        let mut session = restored(&source, RETRACTED_1_5_0[1]);
        assert_eq!(outcome(&mut session, "retract", R7)["outcome"], "accepted");
        let mut fresh = ReactiveSession::from_source_cached(&source).unwrap();
        refused_at_the_limit(&outcome(&mut fresh, "retract", PAYLOAD), "fresh");
        let mut session = restored(&source, &marked(PINGED_1_5_0[2]));
        refused_at_the_limit(&outcome(&mut session, "retract", PAYLOAD), "marked");
        let mut session = restored(&source, PINGED_1_5_0[2]);
        assert_eq!(
            outcome(&mut session, "retract", PAYLOAD)["outcome"],
            "accepted"
        );
    });
    fresh_first.join().unwrap();
    restored_first.join().unwrap();
}

#[test]
fn a_bundle_whose_program_declares_it_is_read_the_same_way() {
    let source = link::bundle(&[
        BundlePart {
            name: "notes".into(),
            source: "module notes;\nclaim noted;\n".into(),
        },
        BundlePart {
            name: "main".into(),
            source: format!("use notes;\n{}", relies_on_it()),
        },
    ]);
    let mut fresh = ReactiveSession::from_source(&source).unwrap();
    refused_at_the_limit(&outcome(&mut fresh, "retract", PAYLOAD), "bundle");
    assert_eq!(outcome(&mut fresh, "ping", "{}")["outcome"], "accepted");
    for saved in forms(&fresh) {
        assert!(saved.contains(MARKER), "{saved}");
        assert!(!saved.contains("module_bindings"), "{saved}");
        let mut session = restored(&source, &saved);
        refused_at_the_limit(&outcome(&mut session, "retract", PAYLOAD), &saved);
        let unmarked = saved.replacen(MARKER, "", 1);
        let mut session = restored(&source, &unmarked);
        let result = outcome(&mut session, "retract", PAYLOAD);
        assert_eq!(
            result["outcome"], "accepted",
            "{unmarked}: {}",
            result["message"]
        );
        assert!(!session.save_json().unwrap().contains("routes"));
    }
}

/// Module `m` of tests/fixtures/module-bindings/collision.bundle. The root
/// below declares a `hold` too, so the module-binding correction reads the
/// bundle, and 1.5.0 marks its saves `"module_bindings":"scoped"`.
const COLLIDING: &str = "module m;\nstate hold = 7;\nstate v = 0;\nfn add(a,b) = a+b;\nevent go;\non go set v = add( hold , because );\n";

/// `relies_on_it()` in a bundle that both corrections read.
fn both_corrections() -> String {
    link::bundle(&[
        BundlePart {
            name: "m".into(),
            source: COLLIDING.into(),
        },
        BundlePart {
            name: "main".into(),
            source: format!(
                "use m;\nstate because = 3;\nstate hold = 11;\n{}",
                relies_on_it()
            ),
        },
    ])
}

const SCOPED: &str = r#""module_bindings":"scoped""#;

/// 1.5.0's saves of `both_corrections()` after `ping`.
const BOTH_PINGED_1_5_0: [&str; 3] = [
    r#"{"schema":"caveat-reactive-save/0.1","source_id":"fnv1a64:e45f3ca12b3930c5:4362","source_sha256":"07136cb61cf92a6e6527a642a04d787ac75b13b6e449012488d9dd75141ef906","module_bindings":"scoped","sequence":1,"last_event":"ping","elapsed":0.0,"states":{"n":{"value":1.0}},"graph":{}}"#,
    r#"{"schema":"caveat-replay-save/0.1","source_id":"fnv1a64:e45f3ca12b3930c5:4362","source_sha256":"07136cb61cf92a6e6527a642a04d787ac75b13b6e449012488d9dd75141ef906","module_bindings":"scoped","events":[["ping"]]}"#,
    r#"{"schema":"caveat-replay-save/0.2","sha256":"BxNsthz5Km5lJ6ZCoE14esdbE7bkSQEkiNnddRQe-QY","module_bindings":"scoped","events":"1"}"#,
];

/// 1.5.0's saves of `both_corrections()` after `ping` and then `PAYLOAD`.
const BOTH_RETRACTED_1_5_0: [&str; 3] = [
    r#"{"schema":"caveat-reactive-save/0.1","source_id":"fnv1a64:e45f3ca12b3930c5:4362","source_sha256":"07136cb61cf92a6e6527a642a04d787ac75b13b6e449012488d9dd75141ef906","module_bindings":"scoped","sequence":2,"last_event":"retract","elapsed":0.0,"states":{"n":{"value":41.0},"r5_v":{"value":0.0}},"graph":{}}"#,
    r#"{"schema":"caveat-replay-save/0.1","source_id":"fnv1a64:e45f3ca12b3930c5:4362","source_sha256":"07136cb61cf92a6e6527a642a04d787ac75b13b6e449012488d9dd75141ef906","module_bindings":"scoped","events":[["ping"],["retract",{"loud":0,"report":6}]]}"#,
    r#"{"schema":"caveat-replay-save/0.2","sha256":"BxNsthz5Km5lJ6ZCoE14esdbE7bkSQEkiNnddRQe-QY","module_bindings":"scoped","events":"1260"}"#,
];

/// What 1.5.0 writes once a session restored from one of
/// `BOTH_RETRACTED_1_5_0` accepts `R7` and then `m__go`.
const BOTH_PLAYED_ON_1_5_0: [&str; 3] = [
    r#"{"schema":"caveat-reactive-save/0.1","source_id":"fnv1a64:e45f3ca12b3930c5:4362","source_sha256":"07136cb61cf92a6e6527a642a04d787ac75b13b6e449012488d9dd75141ef906","module_bindings":"scoped","sequence":4,"last_event":"m__go","elapsed":0.0,"states":{"m__v":{"value":10.0},"n":{"value":81.0},"r5_v":{"value":0.0},"r7_v":{"value":0.0}},"graph":{}}"#,
    r#"{"schema":"caveat-replay-save/0.1","source_id":"fnv1a64:e45f3ca12b3930c5:4362","source_sha256":"07136cb61cf92a6e6527a642a04d787ac75b13b6e449012488d9dd75141ef906","module_bindings":"scoped","events":[["ping"],["retract",{"loud":0,"report":6}],["retract",{"loud":0,"report":8}],["m__go"]]}"#,
    r#"{"schema":"caveat-replay-save/0.2","sha256":"BxNsthz5Km5lJ6ZCoE14esdbE7bkSQEkiNnddRQe-QY","module_bindings":"scoped","events":"12602800"}"#,
];

/// 1.5.0's saves once a session it restored from a replay save of
/// `BOTH_PINGED_1_5_0`, without the module marker and with
/// `legacy-hold-capture` named by the host, accepts `PAYLOAD`.
const LEGACY_RETRACTED_1_5_0: [&str; 3] = [
    r#"{"schema":"caveat-reactive-save/0.1","source_id":"fnv1a64:e45f3ca12b3930c5:4362","source_sha256":"07136cb61cf92a6e6527a642a04d787ac75b13b6e449012488d9dd75141ef906","module_bindings":"legacy-hold-capture","sequence":2,"last_event":"retract","elapsed":0.0,"states":{"n":{"value":41.0},"r5_v":{"value":0.0}},"graph":{}}"#,
    r#"{"schema":"caveat-replay-save/0.1","source_id":"fnv1a64:e45f3ca12b3930c5:4362","source_sha256":"07136cb61cf92a6e6527a642a04d787ac75b13b6e449012488d9dd75141ef906","module_bindings":"legacy-hold-capture","events":[["ping"],["retract",{"loud":0,"report":6}]]}"#,
    r#"{"schema":"caveat-replay-save/0.2","sha256":"BxNsthz5Km5lJ6ZCoE14esdbE7bkSQEkiNnddRQe-QY","module_bindings":"legacy-hold-capture","events":"1260"}"#,
];

/// What 1.5.0 writes once a session restored from one of
/// `LEGACY_RETRACTED_1_5_0` accepts `R7` and then `m__go`.
const LEGACY_PLAYED_ON_1_5_0: [&str; 3] = [
    r#"{"schema":"caveat-reactive-save/0.1","source_id":"fnv1a64:e45f3ca12b3930c5:4362","source_sha256":"07136cb61cf92a6e6527a642a04d787ac75b13b6e449012488d9dd75141ef906","module_bindings":"legacy-hold-capture","sequence":4,"last_event":"m__go","elapsed":0.0,"states":{"m__v":{"value":14.0},"n":{"value":81.0},"r5_v":{"value":0.0},"r7_v":{"value":0.0}},"graph":{}}"#,
    r#"{"schema":"caveat-replay-save/0.1","source_id":"fnv1a64:e45f3ca12b3930c5:4362","source_sha256":"07136cb61cf92a6e6527a642a04d787ac75b13b6e449012488d9dd75141ef906","module_bindings":"legacy-hold-capture","events":[["ping"],["retract",{"loud":0,"report":6}],["retract",{"loud":0,"report":8}],["m__go"]]}"#,
    r#"{"schema":"caveat-replay-save/0.2","sha256":"BxNsthz5Km5lJ6ZCoE14esdbE7bkSQEkiNnddRQe-QY","module_bindings":"legacy-hold-capture","events":"12602800"}"#,
];

/// Sends `R7`, which only 1.5.0's count accepts after `PAYLOAD`, and then
/// `m__go`, which sets the module's value from the `hold` the module reads.
fn played_on(session: &mut ReactiveSession, module_value: f64, what: &str) {
    let result = outcome(session, "retract", R7);
    assert_eq!(
        result["outcome"], "accepted",
        "{what}: {}",
        result["message"]
    );
    let result = outcome(session, "m__go", "{}");
    assert_eq!(
        result["outcome"], "accepted",
        "{what}: {}",
        result["message"]
    );
    let values = &result["snapshot"]["values"];
    assert_eq!(values["m__v"], module_value, "{what}");
    assert_eq!(values["n"], (2 * TOUCH_STEPS + 1) as f64, "{what}");
}

#[test]
fn the_route_marker_follows_the_module_marker() {
    let source = both_corrections();
    let mut fresh = ReactiveSession::from_source(&source).unwrap();
    assert_eq!(outcome(&mut fresh, "ping", "{}")["outcome"], "accepted");
    for (form, saved) in forms(&fresh).into_iter().enumerate() {
        // The bytes 1.5.0 wrote for the same history, with the route marker
        // right after the module marker.
        let expected = BOTH_PINGED_1_5_0[form].replacen(SCOPED, &format!("{SCOPED}{MARKER}"), 1);
        assert_ne!(expected, BOTH_PINGED_1_5_0[form]);
        assert_eq!(saved, expected, "{}", FORMS[form]);
    }
    // The module's rule comes first, so the text's count reaches the limit at
    // rule 197.
    let result = outcome(&mut fresh, "retract", PAYLOAD);
    assert_eq!(result["code"], "work_limit", "{}", result["message"]);
    assert_eq!(
        result["message"],
        "event retract, rule 197: event exceeds work limit 4096"
    );
}

#[test]
fn the_saves_1_5_0_wrote_with_module_bindings_continue_its_count_and_its_bytes() {
    let source = both_corrections();
    // A save that names its module bindings, whether or not the host names
    // them too, takes restore the same way as a host's choice does.
    for bindings in [None, Some(ModuleBindings::Scoped)] {
        for (form, saved) in BOTH_RETRACTED_1_5_0.into_iter().enumerate() {
            let what = format!("{} ({bindings:?})", FORMS[form]);
            let mut session = restored_with(&source, saved, bindings);
            assert_eq!(
                forms(&session),
                rewritten(form, &BOTH_RETRACTED_1_5_0),
                "{what}"
            );
            played_on(&mut session, 10.0, &what);
            assert_eq!(
                forms(&session),
                rewritten(form, &BOTH_PLAYED_ON_1_5_0),
                "{what}"
            );
        }
    }
    // 1.5.0 also continued a save of the bundle without the module marker as
    // `legacy-hold-capture` when the host named it, the module's `hold` read
    // as the root's.
    for (form, saved) in BOTH_PINGED_1_5_0.into_iter().enumerate() {
        let unmarked = saved.replacen(&format!("{SCOPED},"), "", 1);
        assert_ne!(unmarked, saved);
        let mut session =
            restored_with(&source, &unmarked, Some(ModuleBindings::LegacyHoldCapture));
        let result = outcome(&mut session, "retract", PAYLOAD);
        assert_eq!(
            result["outcome"], "accepted",
            "{}: {}",
            FORMS[form], result["message"]
        );
        assert_eq!(
            forms(&session),
            rewritten(form, &LEGACY_RETRACTED_1_5_0),
            "{}",
            FORMS[form]
        );
    }
    for (form, saved) in LEGACY_RETRACTED_1_5_0.into_iter().enumerate() {
        let mut session = restored(&source, saved);
        played_on(&mut session, 14.0, FORMS[form]);
        assert_eq!(
            forms(&session),
            rewritten(form, &LEGACY_PLAYED_ON_1_5_0),
            "{}",
            FORMS[form]
        );
    }
}

/// Rules after the block of `relies_on_it()`, with the refusal 1.5.0 gave
/// `PAYLOAD` after `ping`: one it found later in the event than the copies
/// it did not count, a later rule's `reject` or a later block's work.
const REFUSED_LATER: [(&str, &str, &str, &str); 2] = [
    (
        "on retract when loud >= 0 reject \"stop\";\n",
        "policy",
        "reject",
        "stop",
    ),
    (
        "for report as $q {\n    state $q_w = 0;\n    on retract when loud >= 0 set $q_w = 1;\n    on retract when loud >= 0 call touch();\n};\n",
        "limit",
        "work_limit",
        "event retract, rule 395: procedure touch, step 21: event exceeds work limit 4096",
    ),
];

#[test]
fn a_refusal_found_later_in_the_event_can_become_the_work_limit() {
    for (rules, origin, code, message) in REFUSED_LATER {
        let source = relies_on_it() + rules;
        let mut fresh = ReactiveSession::from_source(&source).unwrap();
        assert_eq!(outcome(&mut fresh, "ping", "{}")["outcome"], "accepted");
        let written = forms(&fresh);
        // The text's count reaches the limit at rule 196 first.
        refused_at_the_limit(&outcome(&mut fresh, "retract", PAYLOAD), rules);
        for saved in &written {
            let mut session = restored(&source, saved);
            refused_at_the_limit(&outcome(&mut session, "retract", PAYLOAD), saved);
            // Without the marker the same history is 1.5.0's, and goes on to
            // 1.5.0's refusal.
            let unmarked = saved.replacen(MARKER, "", 1);
            assert_ne!(&unmarked, saved);
            let result = outcome(&mut restored(&source, &unmarked), "retract", PAYLOAD);
            assert_eq!(result["outcome"], "rejected", "{unmarked}");
            assert_eq!(result["origin"], origin, "{unmarked}");
            assert_eq!(result["code"], code, "{unmarked}");
            assert_eq!(result["message"], message, "{unmarked}");
        }
    }
}
