//! Decision Series Windows 0.1: `decisions NAME window N` retirement,
//! monotonic numbering, live-window reads, journal/once pinning, departure
//! cascade, archiving, withdrawal collection, rollback, flat saves, restore
//! validation, modules and randomized invariants.
//! See spec/caveat-decision-windows-0.1.md.
use caveat_runtime::link;
use caveat_runtime::reactive::{interface_source, ReactiveSession};
use serde_json::{json, Value};
use std::collections::BTreeMap;

fn empty() -> BTreeMap<String, f64> {
    BTreeMap::new()
}

fn go(session: &mut ReactiveSession, event: &str) {
    session
        .apply(event, &empty())
        .unwrap_or_else(|error| panic!("{event} failed: {error}"));
}

fn go_with(session: &mut ReactiveSession, event: &str, payload: &[(&str, f64)]) {
    let map = payload
        .iter()
        .map(|(k, v)| ((*k).to_string(), *v))
        .collect::<BTreeMap<_, _>>();
    session
        .apply(event, &map)
        .unwrap_or_else(|error| panic!("{event} {payload:?} failed: {error}"));
}

fn shot(session: &ReactiveSession) -> Value {
    serde_json::to_value(session.snapshot()).unwrap()
}

fn dispatch(session: &mut ReactiveSession, event: &str, payload: Value) -> Value {
    let text = serde_json::to_string(&payload).unwrap();
    let outcome = session.dispatch_outcome_json(event, &text).unwrap();
    serde_json::to_value(outcome).unwrap()
}

#[test]
fn load_rules_and_interface_window_flag() {
    let cases = [
        (
            "decisions d window 0;",
            "history d window must be in 1..256",
        ),
        (
            "decisions d window 257;",
            "history d window must be in 1..256",
        ),
        (
            "decisions d window 2 irreversible;",
            "an irreversible series cannot have a window: decisions d limit 1 irreversible",
        ),
        (
            "decisions d window 1 irreversible strict;",
            "an irreversible series cannot have a window: decisions d limit 1 irreversible",
        ),
        (
            "decisions d window 2 strict;",
            "strict follows irreversible: decisions d limit 1 irreversible strict",
        ),
        (
            "decisions journal window 2;\njournal window 2;\nevent e;",
            "a windowed history named journal cannot share a program with journal window",
        ),
        (
            "decisions a window 256;\ndecisions b window 256;\ndecisions c window 256;\ndecisions d window 256;\ndecisions e window 1;",
            "declared history capacity exceeds 1024",
        ),
    ];
    for (source, expected) in cases {
        let error = ReactiveSession::from_source(source)
            .expect_err(&format!("expected load error for: {source}"));
        assert!(
            error.contains(expected),
            "source `{source}` gave `{error}`, expected `{expected}`"
        );
    }

    // `window` is positional and reserves nothing.
    for ok in [
        "decisions window limit 4;\nevent e;",
        "decisions window window 4;\nevent e;",
        "decisions a window 2 forecloses b;\ndecisions b window 2;\nevent e;",
    ] {
        ReactiveSession::from_source(ok).unwrap_or_else(|e| panic!("failed to load `{ok}`: {e}"));
    }

    // Interface reports `"window": true` only on windowed series and omits it
    // on `limit` series (keeping existing interfaces byte-for-byte unchanged).
    let iface = serde_json::to_value(
        interface_source("decisions fixed limit 4;\ndecisions sliding window 8;\nevent e;")
            .unwrap(),
    )
    .unwrap();
    let decisions = iface["decisions"].as_array().unwrap();
    assert_eq!(decisions.len(), 2);
    assert_eq!(decisions[0], json!({"name": "fixed", "limit": 4}));
    assert_eq!(
        decisions[1],
        json!({"name": "sliding", "limit": 8, "window": true})
    );
}

#[test]
fn retirement_monotonic_numbering_and_live_window_reads() {
    let source = r#"
claim ok;
evidence sensor from "sensor";
readings readings_s from sensor window 4;
decisions pick window 2;
journal window 6;
fn add(acc, x) = acc + x;
event step v min 1 max 100;
on step sample readings_s = v supports ok;
on step when committed(pick) and not reopened(pick) reopen pick because latest(readings_s);
on step commit pick because enough using latest(readings_s);
bind out.count = history_count(pick);
bind out.first = history_at(pick, 0) when history_count(pick) > 0;
bind out.latest = latest(pick) when committed(pick);
bind out.grounds = grounds_of(pick) when committed(pick);
bind out.sum = fold_history(pick, 0, add);
"#;
    let mut session = ReactiveSession::from_source(source).unwrap();

    go_with(&mut session, "step", &[("v", 10.0)]);
    let s1 = shot(&session);
    assert_eq!(s1["bindings"]["out"]["count"], 1.0);
    assert_eq!(s1["bindings"]["out"]["first"], 10.0);
    assert_eq!(s1["bindings"]["out"]["sum"], 10.0);
    assert_eq!(s1["windows"], json!(["journal", "pick", "readings_s"]));

    go_with(&mut session, "step", &[("v", 20.0)]);
    let s2 = shot(&session);
    assert_eq!(s2["bindings"]["out"]["count"], 2.0);
    assert_eq!(s2["bindings"]["out"]["first"], 10.0);
    assert_eq!(s2["bindings"]["out"]["sum"], 30.0);
    assert!(s2.get("retired").is_none());

    // 3rd commit retires pick@1 BEFORE pick@3 commits.
    let out3 = dispatch(&mut session, "step", json!({"v": 30}));
    let effects3 = out3["snapshot"]["effects"].as_array().unwrap();
    let retire_pos = effects3
        .iter()
        .position(|e| e["kind"] == "retire" && e["history"] == "pick" && e["record"] == "pick@1")
        .expect("pick@1 retires");
    let commit_pos = effects3
        .iter()
        .position(|e| e["kind"] == "commit" && e["action"] == "pick@3")
        .expect("pick@3 commits");
    assert!(retire_pos < commit_pos, "retire precedes commit");

    let s3 = shot(&session);
    assert_eq!(s3["retired"]["pick@1"], 3);
    assert_eq!(s3["bindings"]["out"]["count"], 2.0);
    assert_eq!(s3["bindings"]["out"]["first"], 20.0);
    assert_eq!(s3["bindings"]["out"]["latest"], 30.0);
    assert_eq!(s3["bindings"]["out"]["grounds"], 30.0);
    assert_eq!(s3["bindings"]["out"]["sum"], 50.0);

    // Push past journal window so pick@1 departs, then commit further and verify
    // ordinals never reuse departed numbers.
    for v in [40.0, 50.0, 60.0] {
        go_with(&mut session, "step", &[("v", v)]);
    }
    let s6 = shot(&session);
    assert_eq!(s6["decision_series"]["pick"]["current"], "pick@6");
    assert_eq!(s6["bindings"]["out"]["count"], 2.0);
    assert_eq!(s6["bindings"]["out"]["first"], 50.0);
    assert_eq!(s6["bindings"]["out"]["latest"], 60.0);
    assert_eq!(s6["bindings"]["out"]["sum"], 110.0);

    let held_ids: Vec<&str> = s6["decision_series"]["pick"]["revisions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["id"].as_str().unwrap())
        .collect();
    assert!(
        !held_ids.contains(&"pick@1"),
        "pick@1 departed: {held_ids:?}"
    );
    assert!(held_ids.contains(&"pick@5") && held_ids.contains(&"pick@6"));

    // Restore round-trip after departure keeps exact snapshot and continuation.
    let saved = session.save_json().unwrap();
    let mut restored = ReactiveSession::restore_json(source, &saved).unwrap();
    assert_eq!(restored.snapshot(), session.snapshot());
    go_with(&mut session, "step", &[("v", 70.0)]);
    go_with(&mut restored, "step", &[("v", 70.0)]);
    assert_eq!(restored.snapshot(), session.snapshot());
    assert_eq!(
        shot(&restored)["decision_series"]["pick"]["current"],
        "pick@7"
    );
}

#[test]
fn window_one_keeps_current_revision_live_and_never_retires_current() {
    let source = r#"
claim ok;
evidence e from "e";
readings r from e window 2;
decisions d window 1;
journal window 2;
event step v min 1 max 100;
on step sample r = v supports ok;
on step when committed(d) and not reopened(d) reopen d because latest(r);
on step commit d because enough using latest(r);
bind out.count = history_count(d);
bind out.cur = latest(d) when committed(d);
"#;
    let mut session = ReactiveSession::from_source(source).unwrap();
    for v in 1..=10 {
        go_with(&mut session, "step", &[("v", v as f64)]);
        let s = shot(&session);
        assert_eq!(s["bindings"]["out"]["count"], 1.0);
        assert_eq!(s["bindings"]["out"]["cur"], v as f64);
        assert_eq!(s["decision_series"]["d"]["current"], format!("d@{v}"));
        assert!(
            s.get("retired")
                .and_then(|r| r.get(format!("d@{v}")))
                .is_none(),
            "current revision d@{v} must never be retired"
        );
    }
    let saved = session.save_json().unwrap();
    let restored = ReactiveSession::restore_json(source, &saved).unwrap();
    assert_eq!(restored.snapshot(), session.snapshot());
}

#[test]
fn revision_selector_and_outcomes_read_live_window_only() {
    let source = r#"
claim ok;
evidence sensor from "sensor";
evidence oracle from "oracle";
evidence checker from "checker";
readings s from sensor window 2;
readings o from oracle window 2;
decisions d window 2;
journal window 6;
state ask_k = 1 min 1 max 100;
state ans_w = 0;
state ans_in = 0;
state ans_res = 0;
state ans_out = 0;
event step v min 1 max 100;
event answer k min 1 max 100, val min 0 max 100;
event bad_sensor k min 1 max 100;
event inspect k min 1 max 100;
event read_out k min 1 max 100;
on step sample s = v supports ok;
on step when committed(d) and not reopened(d) reopen d because latest(s);
on step commit d because enough using latest(s);
on answer sample o = val;
on answer resolve revision(d, k) = val because latest(o);
on bad_sensor reveal checker opposes ok;
on bad_sensor withdraw reading(s, k) because checker;
on inspect set ask_k = k;
on inspect set ans_w = if(rests_on_withdrawn(revision(d, k)), 1, 0);
on inspect set ans_in = if(in_basis(revision(d, k), reading(s, k)), 1, 0);
on inspect set ans_res = if(resolved(revision(d, k)), 1, 0);
on read_out set ans_out = outcome(revision(d, k));
bind out.w = ans_w;
bind out.in_b = ans_in;
bind out.res = ans_res;
bind out.out_val = ans_out;
"#;
    let mut session = ReactiveSession::from_source(source).unwrap();
    go_with(&mut session, "step", &[("v", 10.0)]); // d@1 on s@1
    go_with(&mut session, "step", &[("v", 20.0)]); // d@2 on s@2
    go_with(&mut session, "answer", &[("k", 1.0), ("val", 77.0)]); // resolve d@1 = 77
    go_with(&mut session, "bad_sensor", &[("k", 1.0)]); // withdraw s@1

    // While d@1 is still live in window 2: all revision(d, 1) queries succeed.
    go_with(&mut session, "inspect", &[("k", 1.0)]);
    go_with(&mut session, "read_out", &[("k", 1.0)]);
    let live = shot(&session);
    assert_eq!(live["bindings"]["out"]["w"], 1.0);
    assert_eq!(live["bindings"]["out"]["in_b"], 1.0);
    assert_eq!(live["bindings"]["out"]["res"], 1.0);
    assert_eq!(live["bindings"]["out"]["out_val"], 77.0);

    // Committing d@3 retires d@1 (and s@1). Now revision(d, 1) names no live revision.
    go_with(&mut session, "step", &[("v", 30.0)]); // d@3 on s@3; retires d@1 & s@1
    go_with(&mut session, "inspect", &[("k", 1.0)]);
    let retired = shot(&session);
    assert_eq!(retired["bindings"]["out"]["w"], 0.0);
    assert_eq!(retired["bindings"]["out"]["in_b"], 0.0);
    assert_eq!(retired["bindings"]["out"]["res"], 0.0);

    // outcome(revision(d, 1)) refuses as evaluation/expression.
    let err_out = dispatch(&mut session, "read_out", json!({"k": 1}));
    assert_eq!(err_out["outcome"], "rejected");
    assert_eq!(err_out["origin"], "evaluation");
    assert_eq!(err_out["code"], "expression");

    // resolve revision(d, 1) refuses as evaluation/not_committed.
    let err_res = dispatch(&mut session, "answer", json!({"k": 1, "val": 99}));
    assert_eq!(err_res["outcome"], "rejected");
    assert_eq!(err_res["origin"], "evaluation");
    assert_eq!(err_res["code"], "not_committed");

    // Live revisions 2 and 3 still resolve and read by cumulative ordinal!
    go_with(&mut session, "answer", &[("k", 2.0), ("val", 88.0)]);
    go_with(&mut session, "answer", &[("k", 3.0), ("val", 99.0)]);
    go_with(&mut session, "read_out", &[("k", 2.0)]);
    assert_eq!(shot(&session)["bindings"]["out"]["out_val"], 88.0);
    go_with(&mut session, "read_out", &[("k", 3.0)]);
    assert_eq!(shot(&session)["bindings"]["out"]["out_val"], 99.0);
    go_with(&mut session, "inspect", &[("k", 3.0)]);
    assert_eq!(shot(&session)["bindings"]["out"]["in_b"], 1.0);
    assert_eq!(shot(&session)["bindings"]["out"]["res"], 1.0);

    // Push forward so d@1 (and s@1 + o@1) depart after their journal entries retire.
    go_with(&mut session, "step", &[("v", 40.0)]);
    go_with(&mut session, "step", &[("v", 50.0)]);
    let archive: Vec<Value> = session
        .drain_archive()
        .into_iter()
        .map(|item| serde_json::to_value(item).unwrap())
        .collect();
    assert!(
        archive
            .iter()
            .any(|item| item.get("record") == Some(&json!("d@1"))),
        "d@1 departed after its grounds pin released on retirement and its journal entries retired"
    );
    let saved = session.save_json().unwrap();
    let restored = ReactiveSession::restore_json(source, &saved).unwrap();
    assert_eq!(restored.snapshot(), session.snapshot());
}

#[test]
fn journal_pin_and_departure_cascade_archive_decision_records() {
    // 1. Without `journal window`: retired revisions stay pinned by live journal entries.
    let no_journal_window = r#"
claim ok;
evidence e from "e";
readings r from e window 2;
decisions d window 2;
event step v min 1 max 100;
on step sample r = v supports ok;
on step when committed(d) and not reopened(d) reopen d because latest(r);
on step commit d because enough using latest(r);
"#;
    let mut pinned = ReactiveSession::from_source(no_journal_window).unwrap();
    for v in 1..=5 {
        go_with(&mut pinned, "step", &[("v", v as f64)]);
    }
    let s = shot(&pinned);
    assert_eq!(
        s["decision_series"]["d"]["revisions"]
            .as_array()
            .unwrap()
            .len(),
        5
    );
    assert_eq!(s["retired"]["d@1"], 3);
    assert_eq!(s["retired"]["d@2"], 4);
    assert_eq!(s["retired"]["d@3"], 5);
    assert!(
        pinned.drain_archive().is_empty(),
        "without journal window, live journal entries keep retired revisions pinned"
    );
    let saved_pinned = pinned.save_json().unwrap();
    assert_eq!(
        ReactiveSession::restore_json(no_journal_window, &saved_pinned)
            .unwrap()
            .snapshot(),
        pinned.snapshot()
    );

    // 2. With `journal window`, departing d@1 cascades to its permission grant & outcome evidence!
    let with_journal_window = r#"
claim refund_due;
evidence ticket from "ticket";
evidence manager from "manager";
evidence provider from "provider";
readings tickets from ticket window 2;
readings approvals from manager window 2;
readings receipts from provider window 2;
decisions refund window 2;
journal window 6;
event step n min 1 max 100;
on step sample tickets = n * 10 supports refund_due;
on step sample approvals = n;
on step when committed(refund) and not reopened(refund) reopen refund because latest(approvals);
on step commit refund because enough using latest(tickets) permitted by latest(approvals) for n;
on step sample receipts = n;
on step resolve refund = 1 because latest(receipts);
"#;
    let mut session = ReactiveSession::from_source(with_journal_window).unwrap();
    for n in 1..=5 {
        go_with(&mut session, "step", &[("n", n as f64)]);
    }
    let archive: Vec<Value> = session
        .drain_archive()
        .into_iter()
        .map(|item| serde_json::to_value(item).unwrap())
        .collect();

    let refund1 = archive
        .iter()
        .find(|item| item.get("record") == Some(&json!("refund@1")))
        .expect("refund@1 archived");
    assert_eq!(refund1["history"], "refund");
    assert_eq!(refund1["number"], 1);
    assert!(refund1["retired_at"].as_u64().unwrap() <= refund1["departed_at"].as_u64().unwrap());
    assert_eq!(refund1["holders"], json!([]));
    assert_eq!(refund1["decision"]["revision"]["id"], "refund@1");
    assert_eq!(refund1["decision"]["revision"]["ordinal"], 1);
    assert_eq!(refund1["decision"]["revision"]["outcome"]["value"], 1.0);
    assert_eq!(
        refund1["decision"]["revision"]["outcome"]["because"],
        json!(["receipts@1"])
    );
    assert_eq!(refund1["decision"]["basis"]["value"], 10.0);
    assert_eq!(refund1["decision"]["permission"]["grant"], "approvals@1");
    assert_eq!(
        refund1["decision"]["permission"]["scope"],
        json!({"granted": 1.0, "required": 1.0})
    );
    assert_eq!(refund1["decision"]["reason"], "enough");
    assert_eq!(refund1["decision"]["open"], true);

    // Cascade released permission & outcome pins so approvals@1, receipts@1, tickets@1 departed too!
    for record in ["tickets@1", "approvals@1", "receipts@1"] {
        assert!(
            archive
                .iter()
                .any(|item| item.get("record") == Some(&json!(record))),
            "{record} should depart after refund@1 released its pins"
        );
    }
    // Source-scoped provenance anchor leaf exists for refund@1.
    assert!(archive.iter().any(|item| {
        item.get("kind") == Some(&json!("provenance"))
            && item.get("operation") == Some(&json!("record"))
            && item.get("record") == Some(&json!("refund@1"))
    }));

    // No provenance in the save holds a departure marker for decision series `refund`.
    let saved = session.save_json().unwrap();
    let saved_val: Value = serde_json::from_str(&saved).unwrap();
    fn has_departed_marker(v: &Value, history: &str) -> bool {
        match v {
            Value::Object(map) => {
                if let Some(Value::Array(items)) = map.get("departed") {
                    if items
                        .iter()
                        .any(|m| m.get("history") == Some(&json!(history)))
                    {
                        return true;
                    }
                }
                map.values()
                    .any(|child| has_departed_marker(child, history))
            }
            Value::Array(items) => items
                .iter()
                .any(|child| has_departed_marker(child, history)),
            _ => false,
        }
    }
    assert!(
        !has_departed_marker(&saved_val, "refund"),
        "no provenance holds a departure marker for a decision series"
    );
    let restored = ReactiveSession::restore_json(with_journal_window, &saved).unwrap();
    assert_eq!(restored.snapshot(), session.snapshot());
}

#[test]
fn once_retention_reason_stays_pinned_while_current_and_releases_on_renewal() {
    let source = r#"
claim ok;
caveat risky consequence material;
evidence feed from "feed";
evidence user_ok from "user confirmation";
evidence plain_once from "single-session confirmation";
renewable user_ok window 2;
readings r from feed window 2;
decisions d window 1;
journal window 2;
event sample_r v min 1 max 100;
event confirm;
event confirm_plain;
event commit_once;
event commit_plain_once;
event commit_normal;
on sample_r sample r = v supports ok;
on confirm when observed(user_ok) renew user_ok;
on confirm reveal user_ok;
on confirm_plain reveal plain_once;
on commit_once when committed(d) and not reopened(d) reopen d because latest(r);
on commit_once commit d because enough using latest(r) retaining risky because once user_ok;
on commit_plain_once when committed(d) and not reopened(d) reopen d because latest(r);
on commit_plain_once commit d because enough using latest(r) retaining risky because once plain_once;
on commit_normal when committed(d) and not reopened(d) reopen d because latest(r);
on commit_normal commit d because enough using latest(r);
"#;
    let mut session = ReactiveSession::from_source(source).unwrap();
    go_with(&mut session, "sample_r", &[("v", 1.0)]);
    go(&mut session, "confirm");
    go(&mut session, "commit_once"); // d@1 spends user_ok

    // Move d past window 1 and journal past window 2 WITHOUT renewing user_ok.
    for v in [2.0, 3.0, 4.0] {
        go_with(&mut session, "sample_r", &[("v", v)]);
        go(&mut session, "commit_normal");
    }
    // d@1 is retired, its journal entries departed, yet d@1 MUST stay pinned because user_ok is still current!
    let mid = shot(&session);
    assert!(
        mid["decision_series"]["d"]["revisions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["id"] == "d@1"),
        "d@1 must stay pinned while its `once` reason user_ok is still current"
    );
    // Trying to spend user_ok again is STILL refused as evaluation/reason_spent!
    let spent = dispatch(&mut session, "commit_once", json!({}));
    assert_eq!(spent["outcome"], "rejected");
    assert_eq!(spent["origin"], "evaluation");
    assert_eq!(spent["code"], "reason_spent");

    // Save and restore preserves the `once` pin cleanly.
    let saved = session.save_json().unwrap();
    let mut restored = ReactiveSession::restore_json(source, &saved).unwrap();
    assert_eq!(restored.snapshot(), session.snapshot());

    // Now renew user_ok -> user_ok@2: d@1's `once` pin releases and d@1 departs!
    go(&mut session, "confirm");
    go(&mut restored, "confirm");
    assert_eq!(restored.snapshot(), session.snapshot());
    let after_renew = shot(&session);
    assert!(
        !after_renew["decision_series"]["d"]["revisions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["id"] == "d@1"),
        "d@1 departs once user_ok renews to user_ok@2"
    );
    // And user_ok@2 can now be spent once.
    go(&mut session, "commit_once");

    // Non-renewable `plain_once`: pins its spending revision forever so it can never be reused.
    go(&mut session, "confirm_plain");
    go(&mut session, "commit_plain_once");
    for v in [10.0, 11.0, 12.0] {
        go_with(&mut session, "sample_r", &[("v", v)]);
        go(&mut session, "commit_normal");
    }
    let spent_plain = dispatch(&mut session, "commit_plain_once", json!({}));
    assert_eq!(spent_plain["outcome"], "rejected");
    assert_eq!(spent_plain["origin"], "evaluation");
    assert_eq!(spent_plain["code"], "reason_spent");
    let saved2 = session.save_json().unwrap();
    assert_eq!(
        ReactiveSession::restore_json(source, &saved2)
            .unwrap()
            .snapshot(),
        session.snapshot()
    );
}

#[test]
fn foreclosure_holds_and_procedures_work_on_windowed_series() {
    let source = r#"
claim ok;
evidence e from "e";
evidence team from "team";
readings r from e window 4;
decisions gate window 2 forecloses alt reopened by changed r;
decisions alt window 2;
journal window 6;
proc commit_series(d decisions, x) {
    when committed(d) and not reopened(d) reopen d because latest(r);
    commit d because enough using x;
};
event read v min 1 max 100;
event take_gate;
event take_alt;
event freeze;
event unfreeze;
on read sample r = v supports ok;
on take_gate call commit_series(gate, latest(r));
on take_alt call commit_series(alt, latest(r));
on freeze reveal team;
on freeze hold gate because team;
on unfreeze release gate because team;
"#;
    let mut session = ReactiveSession::from_source(source).unwrap();
    go_with(&mut session, "read", &[("v", 1.0)]);
    go(&mut session, "take_gate"); // gate@1 in force -> forecloses alt

    let blocked = dispatch(&mut session, "take_alt", json!({}));
    assert_eq!(blocked["outcome"], "rejected");
    assert_eq!(blocked["origin"], "evaluation");
    assert_eq!(blocked["code"], "foreclosed");

    // Hold gate@1, send changed reading (deferred), alt stays foreclosed!
    go(&mut session, "freeze");
    go_with(&mut session, "read", &[("v", 2.0)]);
    let still_blocked = dispatch(&mut session, "take_alt", json!({}));
    assert_eq!(still_blocked["code"], "foreclosed");

    // Release hold -> deferred reopening applies -> alt opens!
    go(&mut session, "unfreeze");
    go(&mut session, "take_alt"); // alt@1 commits

    // Cycle gate & alt past their windows so earlier revisions retire and depart.
    for v in 3..=9 {
        go_with(&mut session, "read", &[("v", v as f64)]);
        go(&mut session, "take_gate");
        go_with(&mut session, "read", &[("v", (v + 50) as f64)]); // changed trigger reopens gate
        go(&mut session, "take_alt");
    }
    let saved = session.save_json().unwrap();
    let restored = ReactiveSession::restore_json(source, &saved).unwrap();
    assert_eq!(restored.snapshot(), session.snapshot());
}

#[test]
fn withdrawal_collection_releases_cycle_when_departing_revision_drops_veto() {
    // A mutual withdrawal cycle referenced ONLY by d@1's outcome lineage (not
    // inherited by d@2's basis) is kept by d@1's conservative veto while d@1
    // stays pinned by its journal entries, and collects once d@1 departs!
    let source = r#"
claim ok;
evidence a from "a";
evidence b from "b";
evidence note from "note";
evidence g from "g";
renewable a window 1;
renewable b window 1;
readings notes from note window 1;
decisions d window 1;
journal window 2;
event init;
event cycle;
event decide;
event resolve_it;
event move_on;
on init reveal a supports ok;
on init reveal b supports ok;
on init withdraw a because b;
on init withdraw b because a;
on cycle renew a;
on cycle renew b;
on cycle reveal a supports ok;
on cycle reveal b supports ok;
on cycle withdraw a because b;
on cycle withdraw b because a;
on decide reveal g supports ok;
on decide commit d because enough using qualified(1, g);
on resolve_it sample notes = 1;
on resolve_it resolve d = qualified(1, a) because latest(notes);
on move_on reveal g supports ok;
on move_on when committed(d) and not reopened(d) reopen d because g;
on move_on commit d because enough using qualified(2, g);
"#;
    let mut session = ReactiveSession::from_source(source).unwrap();
    go(&mut session, "init"); // a@1 <-> b@1 mutual withdrawal
    go(&mut session, "cycle"); // a@2 <-> b@2 mutual withdrawal (a@1, b@1 collect)
    session.drain_archive();

    go(&mut session, "decide"); // d@1 rests on g (not a@2)
    go(&mut session, "resolve_it"); // d@1.outcome.lineage references a@2 (veto!)
    go(&mut session, "cycle"); // a@3, b@3 -> retires a@2, b@2; d@1.outcome.lineage keeps them alive!
    let held_while_pinned = shot(&session);
    assert!(
        held_while_pinned["retired"].get("a@2").is_some(),
        "a@2 stays held while d@1's outcome lineage vetoes its collection"
    );

    // Move d past window 1 and journal past window 2 -> d@1 departs, dropping
    // its outcome lineage veto so the (a@2, b@2) cycle collects in that batch!
    go(&mut session, "move_on"); // d@2 retires d@1
    go(&mut session, "move_on"); // d@3 retires d@1's last journal entry -> d@1 departs + cycle collects!
    let archive: Vec<Value> = session
        .drain_archive()
        .into_iter()
        .map(|item| serde_json::to_value(item).unwrap())
        .collect();
    for rec in ["d@1", "a@2", "b@2"] {
        assert!(
            archive
                .iter()
                .any(|item| item.get("record") == Some(&json!(rec))),
            "expected {rec} to depart/collect after d@1 departed; archive={archive:?}"
        );
    }
    let saved = session.save_json().unwrap();
    let restored = ReactiveSession::restore_json(source, &saved).unwrap();
    assert_eq!(restored.snapshot(), session.snapshot());
}

#[test]
fn atomic_rollback_on_refusal_leaves_window_and_archive_untouched() {
    let source = r#"
claim ok;
evidence e from "e";
readings r from e window 2;
decisions d window 2;
journal window 2;
event step v min 1 max 100;
event bad_step v min 1 max 100;
on step sample r = v supports ok;
on step when committed(d) and not reopened(d) reopen d because latest(r);
on step commit d because enough using latest(r);
on bad_step sample r = v supports ok;
on bad_step when committed(d) and not reopened(d) reopen d because latest(r);
on bad_step commit d because enough using latest(r);
on bad_step reject "nope";
"#;
    let mut session = ReactiveSession::from_source(source).unwrap();
    for v in [1.0, 2.0, 3.0] {
        go_with(&mut session, "step", &[("v", v)]);
    }
    session.drain_archive();
    let before_snap = session.snapshot();
    let before_save = session.save_json().unwrap();

    // bad_step commits d@4 (retiring d@2 and triggering departures) then rejects!
    let refused = dispatch(&mut session, "bad_step", json!({"v": 4}));
    assert_eq!(refused["outcome"], "rejected");
    assert_eq!(refused["code"], "reject");
    assert_eq!(session.snapshot(), before_snap);
    assert_eq!(session.save_json().unwrap(), before_save);
    assert_eq!(session.undrained(), 0);

    // Next accepted step still commits d@4 cleanly.
    go_with(&mut session, "step", &[("v", 4.0)]);
    assert_eq!(shot(&session)["decision_series"]["d"]["current"], "d@4");
}

#[test]
fn flat_save_size_across_hundreds_of_revisions() {
    // Windowed refund-style workflow (without growing identifiers) paired with
    // `journal window`: save size at 150 and 300 revisions must stay flat apart
    // from growing sequence/ordinal digits.
    let source = r#"
claim refund_due;
evidence ticket from "support";
evidence manager from "manager";
evidence provider from "provider";
readings tickets from ticket window 4;
readings approvals from manager window 4;
readings receipts from provider window 4;
decisions refund window 4;
journal window 12;
state current_refund = 0;
event run_one amt min 1 max 1000, rev min 1 max 1000000;
on run_one sample tickets = amt supports refund_due;
on run_one sample approvals = rev;
on run_one when committed(refund) and not reopened(refund) reopen refund because latest(approvals);
on run_one commit refund because enough using latest(tickets) permitted by latest(approvals) for rev;
on run_one set current_refund = current_refund + 1;
on run_one sample receipts = rev;
on run_one resolve revision(refund, current_refund) = 1 because latest(receipts);
bind refund.current = current_refund;
bind refund.live = history_count(refund);
"#;
    let mut session = ReactiveSession::from_source(source).unwrap();
    let mut size_50 = 0usize;
    let mut size_150 = 0usize;
    let mut size_300 = 0usize;

    for rev in 1..=300 {
        go_with(
            &mut session,
            "run_one",
            &[("amt", ((rev % 50) + 1) as f64), ("rev", rev as f64)],
        );
        session.drain_archive();
        if rev == 50 {
            size_50 = session.save_json().unwrap().len();
        } else if rev == 150 {
            size_150 = session.save_json().unwrap().len();
            let restored =
                ReactiveSession::restore_json(source, &session.save_json().unwrap()).unwrap();
            assert_eq!(restored.snapshot(), session.snapshot());
        } else if rev == 300 {
            size_300 = session.save_json().unwrap().len();
            let restored =
                ReactiveSession::restore_json(source, &session.save_json().unwrap()).unwrap();
            assert_eq!(restored.snapshot(), session.snapshot());
        }
    }
    let s = shot(&session);
    assert_eq!(s["decision_series"]["refund"]["current"], "refund@300");
    assert_eq!(s["bindings"]["refund"]["current"], 300.0);
    assert_eq!(s["bindings"]["refund"]["live"], 4.0);
    // 150 -> 300 doubles the revision count; save growth must only be digit growth (< 256 bytes).
    let growth = size_300.abs_diff(size_150);
    assert!(
        growth < 256,
        "expected flat save size across 50/150/300 revisions; got 50={size_50}, 150={size_150}, 300={size_300} (diff {growth})"
    );
}

#[test]
fn restore_refuses_forged_windowed_decision_saves() {
    let source = r#"
claim ok;
evidence e from "e";
readings r from e window 2;
decisions d window 2;
journal window 6;
event step v min 1 max 100;
on step sample r = v supports ok;
on step when committed(d) and not reopened(d) reopen d because latest(r);
on step commit d because enough using latest(r);
"#;
    let mut session = ReactiveSession::from_source(source).unwrap();
    for v in 1..=6 {
        go_with(&mut session, "step", &[("v", v as f64)]);
    }
    let valid_json = session.save_json().unwrap();
    let base: Value = serde_json::from_str(&valid_json).unwrap();

    // 1. Forged `departed` marker naming the windowed decision series `d`.
    let mut with_marker = base.clone();
    let current_id = with_marker["decision_series"]["d"]["current"]
        .as_str()
        .unwrap()
        .to_string();
    with_marker["commitment_bases"][&current_id]["provenance"]["departed"] = json!([
        {"history": "d", "read": 1, "from": 1, "through": 1, "departed_at": 6}
    ]);
    let err = ReactiveSession::restore_json(source, &with_marker.to_string()).unwrap_err();
    assert!(
        err.contains("decision series d"),
        "expected refusal of decision-series marker, got: {err}"
    );

    // 2. Forged wrong `previous` on oldest held revision.
    let mut bad_prev = base.clone();
    bad_prev["decision_series"]["d"]["revisions"][0]["previous"] = json!("d@99");
    assert!(ReactiveSession::restore_json(source, &bad_prev.to_string()).is_err());

    // 3. Forged retirement date not matching the event that added D@(K + window).
    let mut bad_retire_date = base.clone();
    if let Some(retired_obj) = bad_retire_date["retired"].as_object_mut() {
        if let Some((key, val)) = retired_obj.iter_mut().find(|(k, _)| k.starts_with("d@")) {
            let _ = key;
            *val = json!(val.as_u64().unwrap() - 1);
            assert!(ReactiveSession::restore_json(source, &bad_retire_date.to_string()).is_err());
        }
    }

    // 4. Forged unpinned retired revision: remove its journal entries while keeping the retired revision.
    // First create a save where d@3 is retired and pinned by a journal entry; drop that journal entry
    // and bump journal_departed -> d@3 is now retired with no pin!
    let mut unpinned = base.clone();
    if let Some(revs) = unpinned["decision_series"]["d"]["revisions"].as_array() {
        if let Some(first_rev) = revs.first() {
            let first_id = first_rev["id"].as_str().unwrap().to_string();
            if unpinned["retired"].get(&first_id).is_some() {
                let journal = unpinned["decision_journal"].as_array_mut().unwrap();
                let before_len = journal.len();
                journal.retain(|entry| entry["commitment"].as_str() != Some(first_id.as_str()));
                let removed = before_len - journal.len();
                if removed > 0 {
                    let dep = unpinned["journal_departed"].as_u64().unwrap_or(0);
                    unpinned["journal_departed"] = json!(dep + removed as u64);
                    assert!(ReactiveSession::restore_json(source, &unpinned.to_string()).is_err());
                }
            }
        }
    }
}

#[test]
fn randomized_windowed_series_invariants_with_save_restore() {
    let source = r#"
claim ok;
caveat doubt consequence low;
evidence src from "src";
evidence mgr from "mgr";
evidence obs from "obs";
evidence team from "team";
readings r from src window 3;
readings g from mgr window 3;
readings o from obs window 3;
decisions d window 3;
journal window 8;
state cur = 0;
event take v min 1 max 50;
event decide;
event reopen_it;
event hold_it;
event release_it;
event resolve_cur val min 0 max 10;
event resolve_k k min 1 max 200, val min 0 max 10;
event withdraw_r;
on take sample r = v supports ok;
on take sample g = v;
on decide when not has_sample(r) reject "need r";
on decide commit d because enough using latest(r) permitted by latest(g);
on decide set cur = cur + 1;
on reopen_it when not has_sample(r) reject "need r";
on reopen_it reopen d because latest(r);
on hold_it reveal team;
on hold_it hold d because team;
on release_it reveal team;
on release_it release d because team;
on resolve_cur sample o = val;
on resolve_cur resolve d = val because latest(o);
on resolve_k sample o = val;
on resolve_k resolve revision(d, k) = val because latest(o);
on withdraw_r when not has_sample(r) reject "need r";
on withdraw_r reveal team;
on withdraw_r withdraw latest(r) because team;
bind out.count = history_count(d);
bind out.cur = cur;
bind out.has_out = if(resolved(d), 1, 0);
bind out.w = if(rests_on_withdrawn(revision(d, if(cur > 0, cur, 1))), 1, 0);
"#;
    let mut session = ReactiveSession::from_source(source).unwrap();
    let mut seed: u64 = 0x5EED_D15C_0012;
    let mut next = || -> u64 {
        seed = seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        seed >> 32
    };

    for step in 1..=160 {
        let choice = next() % 8;
        let cur = shot(&session)["bindings"]["out"]["cur"]
            .as_f64()
            .unwrap_or(0.0) as u64;
        let (event, payload) = match choice {
            0 | 1 => ("take", json!({"v": (next() % 50) + 1})),
            2 => ("decide", json!({})),
            3 => ("reopen_it", json!({})),
            4 => ("hold_it", json!({})),
            5 => ("release_it", json!({})),
            6 => {
                let target = if cur > 1 && next() % 2 == 0 {
                    cur.saturating_sub(next() % 4).max(1)
                } else {
                    cur.max(1)
                };
                ("resolve_k", json!({"k": target, "val": next() % 11}))
            }
            _ => ("withdraw_r", json!({})),
        };
        let before_save = session.save_json().unwrap();
        let before_undrained = session.undrained();
        let outcome = dispatch(&mut session, event, payload);
        if outcome["outcome"] != "accepted" {
            assert_eq!(
                session.save_json().unwrap(),
                before_save,
                "rollback at step {step}"
            );
            assert_eq!(session.undrained(), before_undrained);
        } else {
            let live_count = shot(&session)["bindings"]["out"]["count"].as_f64().unwrap() as usize;
            assert!(live_count <= 3, "live count exceeds window at step {step}");
        }
        if step % 7 == 0 {
            let saved = session.save_json().unwrap();
            let restored = ReactiveSession::restore_json(source, &saved)
                .unwrap_or_else(|e| panic!("restore failed at step {step}: {e}\nsave={saved}"));
            assert_eq!(
                restored.snapshot(),
                session.snapshot(),
                "restore mismatch at step {step}"
            );
            session = restored;
            session.drain_archive();
        }
    }
}

#[test]
fn module_bundle_supports_windowed_decisions_with_shadowed_names() {
    let module = "\
module m;
claim ready;
evidence probe from \"probe\";
readings changed from probe window 2;
decisions window window 2 forecloses other reopened by changed changed;
decisions other window 2;
event go v min 1 max 10;
on go sample changed = v supports ready;
on go commit window because enough using latest(changed);
";
    let main = "use m;\nbudget 1;\n";
    let bundle = format!(
        "#caveat-bundle 1\n#module m {}\n{module}#module main {}\n{main}",
        module.len(),
        main.len()
    );
    let linked = link::link(&bundle).expect("bundle links");
    assert!(
        linked.contains(
            "decisions m__window window 2 forecloses m__other reopened by changed m__changed;"
        ),
        "{linked}"
    );
    let mut session = ReactiveSession::from_source(&bundle).expect("bundle loads");
    go_with(&mut session, "m__go", &[("v", 1.0)]);
    go_with(&mut session, "m__go", &[("v", 2.0)]);
    go_with(&mut session, "m__go", &[("v", 3.0)]);
    assert_eq!(
        shot(&session)["decision_series"]["m__window"]["current"],
        "m__window@3"
    );
    assert_eq!(shot(&session)["retired"]["m__window@1"], 3);
}
