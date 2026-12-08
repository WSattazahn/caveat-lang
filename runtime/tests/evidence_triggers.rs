//! `reopened by any evidence supporting|opposing|on CLAIM`: reopen a decision
//! series when newly observed declared evidence bearing on a claim is revealed.
//! See spec/caveat-evidence-triggers-0.1.md.
use caveat_runtime::reactive::{check_source, ReactiveSession};
use serde_json::Value;

/// The specification's stroke-risk example: two decisions watch any evidence
/// on `brenodil_stroke`.
const BRENODIL: &str = r#"
claim brenodil_stroke;
evidence p03 from "P03 trial: stroke 1 vs 1";
evidence p40 from "P40 cohort: stroke HR 1.6";
evidence p50 from "P50 meta-analysis: stroke HR 1.4";
decisions q17 limit 8 reopened by any evidence on brenodil_stroke;
decisions q27 limit 8 reopened by any evidence on brenodil_stroke;
event read;
event decide;
event publish_p40;
event publish_p50;
on read reveal p03 opposes brenodil_stroke;
on decide when not committed(q17) or reopened(q17)
  commit q17 because enough using qualified(1, p03);
on decide when not committed(q27) or reopened(q27)
  commit q27 because enough using qualified(2, p03);
on publish_p40 reveal p40 supports brenodil_stroke;
on publish_p50 reveal p50 opposes brenodil_stroke;
"#;

fn snapshot(session: &ReactiveSession) -> Value {
    serde_json::to_value(session.snapshot()).unwrap()
}

fn run(session: &mut ReactiveSession, events: &[(&str, &str)]) {
    for (event, payload) in events {
        session
            .dispatch_json(event, payload)
            .unwrap_or_else(|error| panic!("{event} {payload}: {error}"));
    }
}

fn journal(session: &ReactiveSession) -> Vec<(String, String, Vec<String>)> {
    snapshot(session)["decision_journal"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| {
            (
                entry["commitment"].as_str().unwrap().to_string(),
                entry["change"].as_str().unwrap().to_string(),
                entry["because"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|name| name.as_str().unwrap().to_string())
                    .collect(),
            )
        })
        .collect()
}

#[test]
fn spec_example_reopens_all_watching_series_in_name_order_and_handles_later_papers() {
    let mut session = ReactiveSession::from_source(BRENODIL).unwrap();
    run(&mut session, &[("read", "{}"), ("decide", "{}")]);
    // p03 arrived before decide, so it did not reopen q17 or q27.
    assert!(journal(&session)
        .iter()
        .all(|(_, change, _)| change == "committed"));

    // Publishing p40 reopens both q17 and q27 in name order because p40.
    run(&mut session, &[("publish_p40", "{}")]);
    let reopened: Vec<_> = journal(&session)
        .into_iter()
        .filter(|(_, change, _)| change == "reopened")
        .collect();
    assert_eq!(
        reopened,
        vec![
            ("q17@1".into(), "reopened".into(), vec!["p40".into()]),
            ("q27@1".into(), "reopened".into(), vec!["p40".into()]),
        ]
    );

    // Recommit both, then a later opposing paper p50 needs only its reveal.
    run(&mut session, &[("decide", "{}"), ("publish_p50", "{}")]);
    let reopened: Vec<_> = journal(&session)
        .into_iter()
        .filter(|(_, change, _)| change == "reopened")
        .collect();
    assert_eq!(
        reopened,
        vec![
            ("q17@1".into(), "reopened".into(), vec!["p40".into()]),
            ("q27@1".into(), "reopened".into(), vec!["p40".into()]),
            ("q17@2".into(), "reopened".into(), vec!["p50".into()]),
            ("q27@2".into(), "reopened".into(), vec!["p50".into()]),
        ]
    );
}

#[test]
fn supporting_opposing_and_on_match_exact_stances_and_deduplicate_series() {
    let source = r#"
claim risk;
claim other;
evidence base from "base";
evidence sup from "supporting study";
evidence opp from "opposing study";
evidence oth from "unrelated study";
decisions watch_sup limit 4 reopened by any evidence supporting risk;
decisions watch_opp limit 4 reopened by any evidence opposing risk;
decisions watch_on limit 4 reopened by any evidence on risk;
decisions watch_both limit 4 reopened by any evidence supporting risk, any evidence on risk;
event setup;
event decide;
event rev_oth;
event rev_sup;
event rev_opp;
on setup reveal base;
on decide when not committed(watch_sup) or reopened(watch_sup) commit watch_sup because enough using qualified(1, base);
on decide when not committed(watch_opp) or reopened(watch_opp) commit watch_opp because enough using qualified(1, base);
on decide when not committed(watch_on) or reopened(watch_on) commit watch_on because enough using qualified(1, base);
on decide when not committed(watch_both) or reopened(watch_both) commit watch_both because enough using qualified(1, base);
on rev_oth reveal oth supports other;
on rev_sup reveal sup supports risk;
on rev_opp reveal opp opposes risk;
"#;
    let mut session = ReactiveSession::from_source(source).unwrap();
    run(&mut session, &[("setup", "{}"), ("decide", "{}")]);

    // Unrelated claim triggers nothing.
    run(&mut session, &[("rev_oth", "{}")]);
    assert!(journal(&session)
        .iter()
        .all(|(_, change, _)| change == "committed"));

    // Supporting reveal reopens watch_both, watch_on, watch_sup (each once, in name order), not watch_opp.
    run(&mut session, &[("rev_sup", "{}")]);
    let reopened: Vec<_> = journal(&session)
        .into_iter()
        .filter(|(_, change, _)| change == "reopened")
        .collect();
    assert_eq!(
        reopened,
        vec![
            ("watch_both@1".into(), "reopened".into(), vec!["sup".into()]),
            ("watch_on@1".into(), "reopened".into(), vec!["sup".into()]),
            ("watch_sup@1".into(), "reopened".into(), vec!["sup".into()]),
        ]
    );

    // Recommit all three reopened series; opposing reveal reopens watch_both, watch_on, watch_opp, not watch_sup.
    run(&mut session, &[("decide", "{}"), ("rev_opp", "{}")]);
    let reopened: Vec<_> = journal(&session)
        .into_iter()
        .filter(|(_, change, _)| change == "reopened")
        .collect();
    assert_eq!(
        reopened,
        vec![
            ("watch_both@1".into(), "reopened".into(), vec!["sup".into()]),
            ("watch_on@1".into(), "reopened".into(), vec!["sup".into()]),
            ("watch_sup@1".into(), "reopened".into(), vec!["sup".into()]),
            ("watch_both@2".into(), "reopened".into(), vec!["opp".into()]),
            ("watch_on@2".into(), "reopened".into(), vec!["opp".into()]),
            ("watch_opp@1".into(), "reopened".into(), vec!["opp".into()]),
        ]
    );
}

#[test]
fn only_first_observation_triggers_not_repeated_neutral_declared_or_second_claim_reveals() {
    let source = r#"
claim c1;
claim c2;
evidence pre from "already declared";
pre supports c1;
evidence p1 from "p1";
evidence p2 from "p2";
evidence p3 from "p3";
decisions d1 limit 4 reopened by any evidence on c1;
decisions d2 limit 4 reopened by any evidence on c2;
event decide;
event rev_pre;
event rev_p1_c1;
event rev_p1_c2;
event rev_p2_neutral;
event rev_p2_c1;
event rev_p3_c1;
on decide when not committed(d1) or reopened(d1) commit d1 because enough using qualified(1, pre);
on decide when not committed(d2) or reopened(d2) commit d2 because enough using qualified(1, pre);
on rev_pre reveal pre supports c2;
on rev_p1_c1 reveal p1 supports c1;
on rev_p1_c2 reveal p1 supports c2;
on rev_p2_neutral reveal p2;
on rev_p2_c1 reveal p2 supports c1;
on rev_p3_c1 reveal p3 supports c1;
"#;
    let mut session = ReactiveSession::from_source(source).unwrap();
    run(&mut session, &[("decide", "{}")]);

    // `pre` was already observed at load time: revealing a new stance on c2 does not trigger d2.
    run(&mut session, &[("rev_pre", "{}")]);
    // Neutral reveal takes no stance and triggers nothing.
    run(&mut session, &[("rev_p2_neutral", "{}")]);
    // Adding a stance to already-neutrally-observed p2 does not observe it for the first time.
    run(&mut session, &[("rev_p2_c1", "{}")]);
    assert!(journal(&session)
        .iter()
        .all(|(_, change, _)| change == "committed"));

    // First observation of p1 triggers d1.
    run(&mut session, &[("rev_p1_c1", "{}")]);
    assert_eq!(
        journal(&session)
            .into_iter()
            .filter(|(_, change, _)| change == "reopened")
            .collect::<Vec<_>>(),
        vec![("d1@1".into(), "reopened".into(), vec!["p1".into()])]
    );

    // Recommit d1, then repeat rev_p1_c1 and also reveal p1 on c2: neither triggers because p1 is already observed.
    run(
        &mut session,
        &[("decide", "{}"), ("rev_p1_c1", "{}"), ("rev_p1_c2", "{}")],
    );
    assert_eq!(
        journal(&session)
            .into_iter()
            .filter(|(_, change, _)| change == "reopened")
            .count(),
        1
    );

    // Two new reveals while d1@2 is in force: p3 reopens d1@2, and an already-open revision is not reopened again.
    run(&mut session, &[("rev_p3_c1", "{}")]);
    assert_eq!(
        journal(&session).last().unwrap(),
        &("d1@2".into(), "reopened".into(), vec!["p3".into()])
    );
}

#[test]
fn renewed_occurrence_triggers_when_revealed_and_withdrawal_triggers_nothing() {
    let source = r#"
claim c;
evidence p from "renewable report";
evidence audit from "audit";
renewable p limit 4;
decisions d limit 4 reopened by any evidence supporting c;
event rev;
event renew_and_rev;
event decide;
event retract;
on rev reveal p supports c;
on renew_and_rev renew p;
on renew_and_rev reveal p supports c;
on decide when not committed(d) or reopened(d) commit d because enough using qualified(1, p);
on retract reveal audit;
on retract withdraw p because audit;
"#;
    let mut session = ReactiveSession::from_source(source).unwrap();
    run(&mut session, &[("rev", "{}"), ("decide", "{}")]);
    // Withdrawal is not a reveal and triggers nothing.
    run(&mut session, &[("retract", "{}")]);
    assert!(journal(&session)
        .iter()
        .all(|(_, change, _)| change == "committed"));

    // Renewing p creates unobserved p@2; revealing it triggers reopening because p@2.
    run(&mut session, &[("renew_and_rev", "{}")]);
    assert_eq!(
        journal(&session).last().unwrap(),
        &("d@1".into(), "reopened".into(), vec!["p@2".into()])
    );

    // Save and restore round-trip keeps the renewed triggered reopening intact.
    let saved = session.save_json().unwrap();
    let restored = ReactiveSession::restore_json(source, &saved).unwrap();
    assert_eq!(snapshot(&restored), snapshot(&session));
    assert_eq!(restored.save_json().unwrap(), saved);
}

#[test]
fn procedure_reveal_triggers_and_inherits_call_and_rule_guards() {
    let source = r#"
claim c;
caveat rough consequence material;
evidence gate_ev from "gate sensor";
rough qualifies gate_ev;
evidence p1 from "p1";
evidence p2 from "p2";
state allow = 0 min 0 max 1;
decisions d limit 4 reopened by any evidence supporting c;
proc record(e evidence, target claim) {
    reveal e supports target;
};
event arm;
event init;
event decide;
event fire;
on arm reveal gate_ev;
on arm set allow = qualified(1, gate_ev);
on init reveal p1 supports c;
on decide when not committed(d) or reopened(d) commit d because enough using qualified(1, p1);
on fire when allow == 1 call record(p2, c);
"#;
    let mut session = ReactiveSession::from_source(source).unwrap();
    run(
        &mut session,
        &[
            ("init", "{}"),
            ("decide", "{}"),
            ("arm", "{}"),
            ("fire", "{}"),
            ("decide", "{}"),
        ],
    );
    let snap = snapshot(&session);
    assert_eq!(
        journal(&session)
            .into_iter()
            .filter(|(_, change, _)| change == "reopened")
            .collect::<Vec<_>>(),
        vec![("d@1".into(), "reopened".into(), vec!["p2".into()])]
    );
    // The guard's evidence (`gate_ev`) and caveat (`rough`) flow through the
    // procedure trigger into d@2's lineage (basis).
    let d2_basis = &snap["commitment_bases"]["d@2"]["provenance"];
    let basis_ev: Vec<&str> = d2_basis["evidence"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    let basis_cav: Vec<&str> = d2_basis["caveats"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert!(
        basis_ev.contains(&"gate_ev"),
        "basis evidence: {basis_ev:?}"
    );
    assert!(basis_ev.contains(&"p2"), "basis evidence: {basis_ev:?}");
    assert!(basis_cav.contains(&"rough"), "basis caveats: {basis_cav:?}");

    // Save and restore round-trip (including D054 history reach of guard -> reopening!).
    let saved = session.save_json().unwrap();
    let restored = ReactiveSession::restore_json(source, &saved).unwrap();
    assert_eq!(snapshot(&restored), snap);
    assert_eq!(restored.save_json().unwrap(), saved);
}

#[test]
fn holds_and_journal_windows_work_and_restore_cleanly() {
    let source = r#"
claim c;
evidence base from "base";
evidence hold_ev from "hold reason";
evidence rel_ev from "release reason";
evidence p1 from "p1";
evidence p2 from "p2";
evidence p3 from "p3";
decisions d window 2 reopened by any evidence on c;
journal window 3;
event setup;
event decide;
event hold_d;
event release_d;
event rev1;
event rev2;
event rev3;
on setup reveal base;
on setup reveal hold_ev;
on setup reveal rel_ev;
on decide when not committed(d) or reopened(d) commit d because enough using qualified(1, base);
on hold_d hold d because hold_ev;
on release_d release d because rel_ev;
on rev1 reveal p1 supports c;
on rev2 reveal p2 opposes c;
on rev3 reveal p3 supports c;
"#;
    let mut session = ReactiveSession::from_source(source).unwrap();
    run(
        &mut session,
        &[
            ("setup", "{}"),
            ("decide", "{}"),
            ("hold_d", "{}"),
            ("rev1", "{}"),
        ],
    );
    // While on hold, the evidence trigger defers rather than reopening immediately.
    let saved_deferred = session.save_json().unwrap();
    let restored_deferred = ReactiveSession::restore_json(source, &saved_deferred).unwrap();
    assert_eq!(snapshot(&restored_deferred), snapshot(&session));

    // Releasing applies the deferred reopening; then recommit and trigger again so
    // `rev2` / `rev3` retire journal entries under `journal window 3`.
    run(
        &mut session,
        &[
            ("release_d", "{}"),
            ("decide", "{}"),
            ("rev2", "{}"),
            ("decide", "{}"),
            ("rev3", "{}"),
        ],
    );
    let saved = session.save_json().unwrap();
    let restored = ReactiveSession::restore_json(source, &saved).unwrap();
    assert_eq!(snapshot(&restored), snapshot(&session));
    assert_eq!(restored.save_json().unwrap(), saved);
}

#[test]
fn restore_refuses_forged_reopenings_from_non_triggering_events() {
    let source = r#"
claim c;
claim other;
evidence pre from "pre";
pre supports c;
evidence p_sup from "sup";
evidence p_opp from "opp";
evidence p_neu from "neu";
evidence p_oth from "oth";
decisions d limit 4 reopened by any evidence supporting c;
event decide;
event rev_sup;
event rev_opp;
event rev_neu;
event rev_oth;
event rev_pre;
on decide when not committed(d) or reopened(d) commit d because enough using qualified(1, pre);
on rev_sup reveal p_sup supports c;
on rev_opp reveal p_opp opposes c;
on rev_neu reveal p_neu;
on rev_oth reveal p_oth supports other;
on rev_pre reveal pre supports c;
"#;
    let mut session = ReactiveSession::from_source(source).unwrap();
    run(&mut session, &[("decide", "{}"), ("rev_sup", "{}")]);
    let genuine = session.save_json().unwrap();
    assert!(ReactiveSession::restore_json(source, &genuine).is_ok());

    // Forge the reopening event to each non-triggering event in turn:
    // wrong stance (`rev_opp`), neutral reveal (`rev_neu`), wrong claim (`rev_oth`),
    // and pre-declared non-renewable evidence (`rev_pre`).
    for forged_event in ["rev_opp", "rev_neu", "rev_oth", "rev_pre"] {
        let mut save: Value = serde_json::from_str(&genuine).unwrap();
        save["last_event"] = Value::String(forged_event.into());
        for entry in save["decision_journal"].as_array_mut().unwrap() {
            if entry["change"] == "reopened" {
                entry["event"] = Value::String(forged_event.into());
            }
        }
        let forged = serde_json::to_string(&save).unwrap();
        assert!(
            ReactiveSession::restore_json(source, &forged).is_err(),
            "forged reopening by {forged_event} must be refused"
        );
    }

    // Forge the last event's Reopen effect `because` to an unrelated evidence (`p_opp`).
    let mut save: Value = serde_json::from_str(&genuine).unwrap();
    for effect in save["effects"].as_array_mut().unwrap() {
        if effect["kind"] == "reopen" {
            effect["because"] = Value::String("p_opp".into());
        }
    }
    let forged_because = serde_json::to_string(&save).unwrap();
    assert!(
        ReactiveSession::restore_json(source, &forged_because).is_err(),
        "forged reopen effect citing p_opp on rev_sup must be refused"
    );
}

#[test]
fn check_c002_counts_matching_evidence_triggers_and_warns_when_unmatched() {
    // Matching rule reveal clears C002.
    let matched = r#"
claim c;
evidence sensor from "sensor";
evidence paper from "paper";
readings r from sensor limit 4;
decisions d limit 4 reopened by any evidence supporting c;
event read;
event decide;
event publish;
on read sample r = 1 supports c;
on decide when not committed(d) or reopened(d) commit d because enough using latest(r);
on publish reveal paper supports c;
"#;
    let report = check_source(matched).unwrap();
    assert!(
        !report.diagnostics.iter().any(|d| d.code == "C002"),
        "expected no C002 when matching reveal exists: {report:?}"
    );

    // Matching reveal inside a called procedure also clears C002.
    let via_proc = r#"
claim c;
evidence sensor from "sensor";
evidence paper from "paper";
readings r from sensor limit 4;
decisions d limit 4 reopened by any evidence on c;
proc announce() { reveal paper opposes c; };
event read;
event decide;
event publish;
on read sample r = 1 supports c;
on decide when not committed(d) or reopened(d) commit d because enough using latest(r);
on publish call announce();
"#;
    let report = check_source(via_proc).unwrap();
    assert!(
        !report.diagnostics.iter().any(|d| d.code == "C002"),
        "expected no C002 when called proc reveals matching stance: {report:?}"
    );

    // Wrong stance only -> C002 still warns.
    let wrong_stance = matched.replace("reveal paper supports c;", "reveal paper opposes c;");
    let report = check_source(&wrong_stance).unwrap();
    assert!(
        report.diagnostics.iter().any(|d| d.code == "C002"),
        "expected C002 when only opposing reveal exists: {report:?}"
    );

    // Neutral reveal only -> C002 still warns.
    let neutral_only = matched.replace("reveal paper supports c;", "reveal paper;");
    let report = check_source(&neutral_only).unwrap();
    assert!(
        report.diagnostics.iter().any(|d| d.code == "C002"),
        "expected C002 when only neutral reveal exists: {report:?}"
    );

    // Pre-declared non-renewable evidence only -> cannot observe for the first time -> C002 warns.
    let pre_declared = matched.replace(
        "evidence paper from \"paper\";",
        "evidence paper from \"paper\";\npaper supports c;",
    );
    let report = check_source(&pre_declared).unwrap();
    assert!(
        report.diagnostics.iter().any(|d| d.code == "C002"),
        "expected C002 when only pre-declared non-renewable evidence is revealed: {report:?}"
    );
}

#[test]
fn load_rules_and_stream_names_any_and_evidence() {
    // Streams named `any` and `evidence` keep all of their existing forms,
    // including alongside `any evidence ...` triggers.
    let named = r#"
claim c;
evidence src from "src";
readings any from src limit 4;
readings evidence from src limit 4;
decisions a limit 2 reopened by any;
decisions b limit 2 reopened by any supporting c;
decisions d limit 2 reopened by changed any, changed any opposing c;
decisions e limit 2 reopened by evidence, evidence supporting c, changed evidence;
decisions f limit 2 reopened by any, any evidence on c, evidence opposing c;
decisions g limit 1 irreversible strict forecloses a reopened by any evidence supporting c;
event go;
on go sample any = 1 supports c;
on go sample evidence = 1 opposes c;
"#;
    assert!(ReactiveSession::from_source(named).is_ok());

    for (line, expected) in [
        (
            "decisions bad limit 2 reopened by changed any evidence on c;",
            "reopened by takes",
        ),
        (
            "decisions bad limit 2 reopened by any evidence;",
            "reopened by takes",
        ),
        (
            "decisions bad limit 2 reopened by any evidence on;",
            "reopened by takes",
        ),
        (
            "decisions bad limit 2 reopened by any evidence about c;",
            "reopened by takes",
        ),
        (
            "decisions bad limit 2 reopened by any evidence on nowhere;",
            "nowhere",
        ),
        (
            "decisions bad limit 2 reopened by any evidence supporting p03;",
            "claim",
        ),
    ] {
        let error = ReactiveSession::from_source(&format!("{BRENODIL}\n{line}"))
            .err()
            .unwrap_or_else(|| panic!("{line} should not load"));
        assert!(error.contains(expected), "{line}: {error}");
    }
}

#[test]
fn work_limit_during_triggered_reopen_rolls_back_the_reveal_atomically() {
    // Fill most of the 4,096-step budget before revealing `p2` so the triggered
    // reopening hits `limit/work_limit` and rolls back the reveal itself.
    let mut source = String::from(
        "claim c;\nevidence p1 from \"p1\";\nevidence p2 from \"p2\";\n\
         state x = 0 min 0 max 10000;\n\
         decisions d limit 4 reopened by any evidence on c;\n\
         event init; event decide; event blast;\n\
         on init reveal p1 supports c;\n\
         on decide commit d because enough using qualified(1, p1);\n",
    );
    // 4095 set steps + 1 reveal = 4096 steps; the triggered reopen is step 4097 -> work_limit.
    for _ in 0..4095 {
        source.push_str("on blast set x = 1;\n");
    }
    source.push_str("on blast reveal p2 supports c;\n");

    let mut session = ReactiveSession::from_source(&source).unwrap();
    run(&mut session, &[("init", "{}"), ("decide", "{}")]);
    let before = snapshot(&session);
    let outcome =
        serde_json::to_value(session.dispatch_outcome_json("blast", "{}").unwrap()).unwrap();
    assert_eq!(outcome["outcome"], "rejected");
    assert_eq!(outcome["origin"], "limit");
    assert_eq!(outcome["code"], "work_limit");
    assert_eq!(snapshot(&session), before);
}

#[test]
fn departed_guard_markers_in_triggered_and_skipped_reopenings_restore_and_bound() {
    let source = r#"
claim c;
evidence base from "base";
evidence src from "src";
evidence p1 from "p1";
evidence p2 from "p2";
readings r from src window 1;
decisions d limit 4 reopened by any evidence supporting c;
event setup;
event sample_r;
event decide;
event rev_sup;
event rev_opp;
on setup reveal base;
on sample_r sample r = 1;
on decide when not committed(d) or reopened(d) commit d because enough using qualified(1, base);
on rev_sup when has_sample(r) and latest(r) > 0 reveal p1 supports c;
on rev_opp when has_sample(r) and latest(r) > 0 reveal p2 opposes c;
"#;
    // 1. Triggered reopen under a guard carrying `r_1`, then `r_1` retires & departs.
    let mut active = ReactiveSession::from_source(source).unwrap();
    run(
        &mut active,
        &[
            ("setup", "{}"),
            ("sample_r", "{}"),
            ("decide", "{}"),
            ("rev_sup", "{}"),
            ("sample_r", "{}"),
            ("sample_r", "{}"),
        ],
    );
    let saved_active = active.save_json().unwrap();
    let restored_active = ReactiveSession::restore_json(source, &saved_active).unwrap();
    assert_eq!(snapshot(&restored_active), snapshot(&active));

    // 2. Skipped evidence trigger (before any commit) leaves the reveal's guard in
    // `reopened(d)`'s skipped record; after `r_1` departs, restore still accepts it.
    let mut skipped = ReactiveSession::from_source(source).unwrap();
    run(
        &mut skipped,
        &[
            ("setup", "{}"),
            ("sample_r", "{}"),
            ("rev_sup", "{}"),
            ("sample_r", "{}"),
            ("sample_r", "{}"),
        ],
    );
    let saved_skipped = skipped.save_json().unwrap();
    let restored_skipped = ReactiveSession::restore_json(source, &saved_skipped).unwrap();
    assert_eq!(snapshot(&restored_skipped), snapshot(&skipped));

    // 3. If the trigger watches only `opposing c` while only a `supporting` reveal
    // reads `r`, `r` cannot reach `d`'s reopening record: forging `r`'s departed
    // marker into a valid save of `mismatched` must be refused by reachability.
    let mismatched = source
        .replace(
            "reopened by any evidence supporting c;",
            "reopened by any evidence opposing c;",
        )
        .replace(
            "on rev_opp when has_sample(r) and latest(r) > 0 reveal p2 opposes c;",
            "on rev_opp reveal p2 opposes c;",
        );
    let mut unmatched = ReactiveSession::from_source(&mismatched).unwrap();
    run(
        &mut unmatched,
        &[
            ("setup", "{}"),
            ("sample_r", "{}"),
            ("decide", "{}"),
            ("rev_opp", "{}"),
            ("sample_r", "{}"),
            ("sample_r", "{}"),
        ],
    );
    let active_json: Value = serde_json::from_str(&saved_active).unwrap();
    let mut forged_json: Value = serde_json::from_str(&unmatched.save_json().unwrap()).unwrap();
    assert!(
        !active_json["reopening_qualifications"]
            .as_object()
            .unwrap()
            .is_empty(),
        "expected active save to carry reopening qualifications with departed marker"
    );
    forged_json["reopening_qualifications"] = active_json["reopening_qualifications"].clone();
    let error =
        ReactiveSession::restore_json(&mismatched, &serde_json::to_string(&forged_json).unwrap())
            .expect_err("expected restore to refuse forged departed guard marker");
    assert!(
        !error.contains("digest"),
        "expected reachability refusal, not digest mismatch: {error}"
    );
}
