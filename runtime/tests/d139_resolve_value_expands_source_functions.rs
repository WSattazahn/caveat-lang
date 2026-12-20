//! D139: `resolve D = VALUE` whose value, revision index or occurrence index
//! calls a source function (a standard one such as `min`, or the program's
//! own `fn`) failed to load with "source function NAME must be expanded
//! before validation". Every other effect expands source functions before
//! validation; `resolve` now does too, and records what the inlined
//! expression would.

use caveat_runtime::reactive::ReactiveSession;

const PROGRAM: &str = "claim pilot_working;
evidence plan_review from \"planning review\";
evidence usage_feed from \"weekly active users\";
readings usage from usage_feed limit 8;
decisions pilot limit 4;
fn bounded(v, low, high) = max(low, min(v, high));
fn first(k) = k - k + 1;
event plan score min 0 max 10;
event close users min 0 max 100000, cap min 0 max 100000;
event late k min 1 max 4, users min 0 max 100000;
event recount k min 1 max 4, users min 0 max 100000;
on plan reveal plan_review supports pilot_working;
on plan commit pilot because enough using qualified(score, plan_review);
on close sample usage = users;
on close resolve pilot = min(users, cap) because latest(usage);
on late sample usage = users;
on late resolve revision(pilot, first(k)) = bounded(users, 10, 50) because occurrence(usage, first(k));
on recount sample usage = users;
on recount resolve revision(pilot, k) = bounded(users, 10, 50) because latest(usage);
bind pilot.outcome = outcome(pilot) when resolved(pilot);
bind first.outcome = outcome(revision(pilot, 1)) when resolved(revision(pilot, 1));
";

/// The same program with every call written out by hand, which 1.9.0 loads.
const INLINED: &str = "claim pilot_working;
evidence plan_review from \"planning review\";
evidence usage_feed from \"weekly active users\";
readings usage from usage_feed limit 8;
decisions pilot limit 4;
event plan score min 0 max 10;
event close users min 0 max 100000, cap min 0 max 100000;
event late k min 1 max 4, users min 0 max 100000;
event recount k min 1 max 4, users min 0 max 100000;
on plan reveal plan_review supports pilot_working;
on plan commit pilot because enough using qualified(score, plan_review);
on close sample usage = users;
on close resolve pilot = if(users < cap, users, cap) because latest(usage);
on late sample usage = users;
on late resolve revision(pilot, k - k + 1) = if(users < 10, 10, if(users > 50, 50, users)) because occurrence(usage, k - k + 1);
on recount sample usage = users;
on recount resolve revision(pilot, k) = if(users < 10, 10, if(users > 50, 50, users)) because latest(usage);
bind pilot.outcome = outcome(pilot) when resolved(pilot);
bind first.outcome = outcome(revision(pilot, 1)) when resolved(revision(pilot, 1));
";

fn shown(session: &ReactiveSession, target: &str) -> String {
    let snapshot = session.snapshot();
    match snapshot
        .bindings
        .get(target)
        .and_then(|properties| properties.get("outcome"))
    {
        Some(value) => serde_json::to_string(value).unwrap(),
        None => "null".into(),
    }
}

fn run(source: &str, events: &[(&str, &str)]) -> ReactiveSession {
    let mut session = ReactiveSession::from_source(source).expect("loads");
    for (event, payload) in events {
        session
            .dispatch_json(event, payload)
            .unwrap_or_else(|error| panic!("{event} {payload}: {error}"));
    }
    session
}

#[test]
fn a_resolve_value_that_calls_a_source_function_loads() {
    ReactiveSession::from_source(PROGRAM).expect("loads");
}

#[test]
fn a_standard_function_in_the_value_records_what_the_inlined_value_would() {
    let events = [
        ("plan", r#"{"score":7}"#),
        ("close", r#"{"users":80,"cap":60}"#),
    ];
    let called = run(PROGRAM, &events);
    let inlined = run(INLINED, &events);
    assert_eq!(shown(&called, "pilot"), "60.0");
    assert_eq!(shown(&called, "pilot"), shown(&inlined, "pilot"));
}

#[test]
fn program_functions_in_the_value_and_both_indexes_expand() {
    let events = [("plan", r#"{"score":7}"#), ("late", r#"{"k":3,"users":4}"#)];
    let called = run(PROGRAM, &events);
    let inlined = run(INLINED, &events);
    assert_eq!(shown(&called, "first"), "10.0");
    assert_eq!(shown(&called, "first"), shown(&inlined, "first"));
}

#[test]
fn a_function_in_the_value_of_a_named_revision_expands() {
    let events = [
        ("plan", r#"{"score":7}"#),
        ("recount", r#"{"k":1,"users":90}"#),
    ];
    let called = run(PROGRAM, &events);
    assert_eq!(shown(&called, "first"), "50.0");
}
