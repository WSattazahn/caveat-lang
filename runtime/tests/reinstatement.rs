mod view_delta_apply;

use caveat_runtime::reactive::{
    DispatchResult, EffectReport, ReactiveSave, ReactiveSession, Reinstatement, RejectionCode,
    RejectionOrigin, SavedNode, ViewDeltaBase, ViewPatchBase,
};
use serde_json::Value;

const SPEC_PROGRAM: &str = r#"
claim harm;
caveat concern consequence material;
evidence p14 from "P14 cohort: liver injury HR 1.9";
evidence corvane_finding from "the journal: Corvane data not to be relied on";
evidence corvane_audit from "audit: the 2019-2021 Corvane extract is sound";
decisions liver_signal limit 8;
state live_score = 0;
state was_reinstated = 0;
state p14_1_withdrawn = 0;
state p14_now_withdrawn = 0;
event read;
event finding;
event worry;
event audit;
event decide;
event probe;
on read reveal p14 supports harm;
on finding reveal corvane_finding;
on finding withdraw p14 because corvane_finding;
on worry qualify p14 with concern;
on audit reveal corvane_audit;
on audit reinstate p14 because corvane_audit;
on audit when committed(liver_signal) and not reopened(liver_signal)
    and in_basis(liver_signal, occurrence(p14, 1))
    reopen liver_signal because corvane_audit;
on decide commit liver_signal because enough
    using if(withdrawn(p14), qualified(0, p14), qualified(1, p14));
on probe set live_score = if(observed(p14), qualified(1, p14), 0);
on probe set was_reinstated = if(reinstated(p14), 1, 0);
on probe set p14_1_withdrawn = if(withdrawn(occurrence(p14, 1)), 1, 0);
on probe set p14_now_withdrawn = if(withdrawn(p14), 1, 0);
"#;

fn dispatch(session: &mut ReactiveSession, event: &str) {
    session
        .dispatch_json(event, "{}")
        .unwrap_or_else(|err| panic!("event {event} failed: {err}"));
}

fn assert_save_restore_roundtrip(source: &str, session: &ReactiveSession) {
    let saved = session.save_json().unwrap();
    let restored = ReactiveSession::restore_json(source, &saved).unwrap();
    assert_eq!(
        serde_json::to_value(session.snapshot()).unwrap(),
        serde_json::to_value(restored.snapshot()).unwrap(),
        "snapshot after save/restore must be identical"
    );
    assert_eq!(
        serde_json::to_value(session.view_v2()).unwrap(),
        serde_json::to_value(restored.view_v2()).unwrap(),
        "view_v2 after save/restore must be identical"
    );
}

#[test]
fn spec_example_reinstate_and_decide_with_inherited_caveat_and_save_restore() {
    let mut session = ReactiveSession::from_source(SPEC_PROGRAM).unwrap();
    let mut delta_base = ViewDeltaBase::default();
    let mut view = serde_json::to_value(session.view_v2()).unwrap();
    assert_eq!(view["reinstatements"], serde_json::json!([]));

    for event in [
        "read", "worry", "finding", "decide", "audit", "decide", "probe",
    ] {
        let out = session
            .dispatch_view_delta_outcome_json_from(&mut delta_base, event, "{}")
            .unwrap();
        let delta_val = serde_json::to_value(&out).unwrap();
        assert_eq!(delta_val["outcome"], "accepted", "event {event}");
        let applied = view_delta_apply::apply(&view, &delta_val["delta"]).unwrap();
        let fresh = serde_json::to_value(session.view_v2()).unwrap();
        assert!(
            view_delta_apply::same(&applied, &fresh),
            "view delta mismatch after {event}"
        );
        view = fresh;
        assert_save_restore_roundtrip(SPEC_PROGRAM, &session);
    }

    let snap = session.snapshot();
    // liver_signal@1 was 0, resting on withdrawn p14.
    assert_eq!(snap.commitment_bases["liver_signal@1"].value, Some(0.0));
    assert!(snap.commitment_grounds["liver_signal@1"]
        .evidence
        .contains("corvane_finding"));
    assert!(
        snap.commitment_grounds["liver_signal@1"]
            .evidence
            .contains("p14")
            || snap.commitment_bases["liver_signal@1"]
                .provenance
                .evidence
                .contains("corvane_finding")
    );

    // liver_signal@2 is 1, resting on p14@2 and corvane_audit, carrying concern (not withdrawn).
    assert_eq!(snap.commitment_bases["liver_signal@2"].value, Some(1.0));
    let g2 = &snap.commitment_grounds["liver_signal@2"];
    assert!(g2.evidence.contains("p14@2"));
    assert!(g2.evidence.contains("corvane_audit"));
    assert!(g2.caveats.contains("concern"));
    assert!(!g2.caveats.contains("withdrawn"));

    // Reinstatement record & predicates.
    assert_eq!(snap.reinstatements.len(), 1);
    assert_eq!(snap.reinstatements[0].evidence, "p14");
    assert_eq!(snap.reinstatements[0].occurrence, "p14@2");
    assert_eq!(snap.reinstatements[0].because, "corvane_audit");
    assert_eq!(snap.reinstatements[0].sequence, 5);
    assert_eq!(snap.reinstatements[0].event, "audit");
    assert_eq!(snap.reinstatements[0].agent, None);

    assert_eq!(snap.values["live_score"], 1.0);
    assert_eq!(snap.values["was_reinstated"], 1.0);
    assert_eq!(snap.values["p14_1_withdrawn"], 1.0);
    assert_eq!(snap.values["p14_now_withdrawn"], 0.0);

    // reinstated(p14) carries corvane_audit in both lineage and grounds.
    assert!(snap.value_grounds["was_reinstated"]
        .evidence
        .contains("corvane_audit"));
    assert!(snap.qualified_values["was_reinstated"]
        .provenance
        .evidence
        .contains("corvane_audit"));

    // Old p14 keeps its withdrawal, relations and caveats unchanged.
    assert_eq!(snap.withdrawals.len(), 1);
    assert_eq!(snap.withdrawals[0].evidence, "p14");
    assert!(snap
        .relations
        .iter()
        .any(|r| r.from == "withdrawn" && r.relation == "qualifies" && r.to == "p14"));
    assert!(snap
        .relations
        .iter()
        .any(|r| r.from == "p14@2" && r.relation == "supports" && r.to == "harm"));
    assert!(snap
        .relations
        .iter()
        .any(|r| r.from == "concern" && r.relation == "qualifies" && r.to == "p14@2"));
    assert!(!snap
        .relations
        .iter()
        .any(|r| r.from == "withdrawn" && r.relation == "qualifies" && r.to == "p14@2"));
}

#[test]
fn reinstating_not_withdrawn_is_a_noop_and_unobserved_or_withdrawn_reason_is_refused() {
    let source = r#"
claim harm;
evidence p14 from "p14";
evidence finding from "f";
evidence audit from "a";
evidence bad_audit from "ba";
event read;
event withdraw_p14;
event reveal_audit;
event withdraw_audit;
event reinstate_p14;
event self_reinstate;
on read reveal p14 supports harm;
on withdraw_p14 reveal finding;
on withdraw_p14 withdraw p14 because finding;
on reveal_audit reveal audit;
on withdraw_audit reveal bad_audit;
on withdraw_audit withdraw audit because bad_audit;
on reinstate_p14 reinstate p14 because audit;
on self_reinstate reinstate p14 because p14;
"#;
    let mut session = ReactiveSession::from_source(source).unwrap();

    // Unobserved reason refuses with evaluation/unobserved_evidence even before p14 is withdrawn.
    let outcome = session
        .dispatch_outcome_json("reinstate_p14", "{}")
        .unwrap();
    match outcome.result {
        DispatchResult::Rejected { origin, code, .. } => {
            assert_eq!(origin, RejectionOrigin::Evaluation);
            assert_eq!(code, RejectionCode::UnobservedEvidence);
        }
        other => panic!("expected rejection, got {other:?}"),
    }

    // Observe audit, then reinstate p14 while p14 is not withdrawn -> no-op, no effect.
    dispatch(&mut session, "reveal_audit");
    dispatch(&mut session, "reinstate_p14");
    assert!(session.snapshot().effects.is_empty());
    assert!(session.snapshot().reinstatements.is_empty());

    // Observe p14 (still not withdrawn) -> still no-op.
    dispatch(&mut session, "read");
    dispatch(&mut session, "reinstate_p14");
    assert!(session.snapshot().effects.is_empty());
    assert!(session.snapshot().reinstatements.is_empty());

    // Withdraw p14, then try self-reinstatement -> evaluation/withdrawn_reason!
    dispatch(&mut session, "withdraw_p14");
    let outcome = session
        .dispatch_outcome_json("self_reinstate", "{}")
        .unwrap();
    match outcome.result {
        DispatchResult::Rejected { origin, code, .. } => {
            assert_eq!(origin, RejectionOrigin::Evaluation);
            assert_eq!(code, RejectionCode::WithdrawnReason);
        }
        other => panic!("expected withdrawn_reason, got {other:?}"),
    }

    // Withdraw audit, then try reinstating p14 because withdrawn audit -> evaluation/withdrawn_reason!
    dispatch(&mut session, "withdraw_audit");
    let outcome = session
        .dispatch_outcome_json("reinstate_p14", "{}")
        .unwrap();
    match outcome.result {
        DispatchResult::Rejected { origin, code, .. } => {
            assert_eq!(origin, RejectionOrigin::Evaluation);
            assert_eq!(code, RejectionCode::WithdrawnReason);
        }
        other => panic!("expected withdrawn_reason, got {other:?}"),
    }
    assert!(session.snapshot().reinstatements.is_empty());
}

#[test]
fn withdrawing_reinstatement_reason_later_taints_values_and_decisions_but_not_withdrawn_predicate()
{
    let source = r#"
claim harm;
evidence p14 from "p14";
evidence finding from "f";
evidence audit from "a";
evidence audit_flaw from "af";
decisions d limit 4;
state before_flaw = 0;
state after_flaw = 0;
state p14_withdrawn = 0;
state p14_carries_withdrawn = 0;
state d_rests_on_withdrawn = 0;
event read;
event withdraw_p14;
event reinstate_p14;
event decide;
event flaw;
event check;
on read reveal p14 supports harm;
on withdraw_p14 reveal finding;
on withdraw_p14 withdraw p14 because finding;
on reinstate_p14 reveal audit;
on reinstate_p14 reinstate p14 because audit;
on decide set before_flaw = qualified(1, p14);
on decide commit d because enough using qualified(1, p14);
on flaw reveal audit_flaw;
on flaw withdraw audit because audit_flaw;
on check set after_flaw = qualified(1, p14);
on check set p14_withdrawn = if(withdrawn(p14), 1, 0);
on check set p14_carries_withdrawn = if(carries(p14, withdrawn), 1, 0);
on check set d_rests_on_withdrawn = if(rests_on_withdrawn(d), 1, 0);
"#;
    let mut session = ReactiveSession::from_source(source).unwrap();
    for event in ["read", "withdraw_p14", "reinstate_p14", "decide"] {
        dispatch(&mut session, event);
    }
    let snap_before = session.snapshot();
    assert!(!snap_before.value_grounds["before_flaw"]
        .caveats
        .contains("withdrawn"));

    // Withdraw the reinstatement's reason!
    dispatch(&mut session, "flaw");
    dispatch(&mut session, "check");
    assert_save_restore_roundtrip(source, &session);

    let snap = session.snapshot();
    // Previously computed live state gained `withdrawn` because it rests on `audit`!
    assert!(snap.value_grounds["before_flaw"]
        .caveats
        .contains("withdrawn"));
    assert!(snap.qualified_values["before_flaw"]
        .provenance
        .caveats
        .contains("withdrawn"));
    // Newly read value from p14@2 carries `withdrawn`, `p14@2`, and `audit`.
    assert!(snap.value_grounds["after_flaw"]
        .caveats
        .contains("withdrawn"));
    assert!(snap.value_grounds["after_flaw"].evidence.contains("p14@2"));
    assert!(snap.value_grounds["after_flaw"].evidence.contains("audit"));
    // `withdrawn(p14)` stays false, while `carries(p14, withdrawn)` and `rests_on_withdrawn(d)` are true!
    assert_eq!(snap.values["p14_withdrawn"], 0.0);
    assert_eq!(snap.values["p14_carries_withdrawn"], 1.0);
    assert_eq!(snap.values["d_rests_on_withdrawn"], 1.0);
    // `d@1` kept its frozen basis without `withdrawn`.
    assert!(!snap.commitment_grounds["d@1"].caveats.contains("withdrawn"));
}

#[test]
fn non_renewable_limit_is_16_and_renewable_shares_limit_and_name_collision_refuses() {
    // 1) Non-renewable limit = 16.
    let source = r#"
claim c;
evidence p from "p";
evidence w from "w";
evidence a from "a";
event read;
event drop;
event bring;
on read reveal p supports c;
on drop reveal w;
on drop withdraw p because w;
on bring reveal a;
on bring reinstate p because a;
"#;
    let mut session = ReactiveSession::from_source(source).unwrap();
    dispatch(&mut session, "read");
    for round in 1..=16 {
        dispatch(&mut session, "drop");
        dispatch(&mut session, "bring");
        let snap = session.snapshot();
        assert_eq!(snap.reinstatements.len(), round);
        assert_eq!(
            snap.reinstatements.last().unwrap().occurrence,
            format!("p@{}", round + 1)
        );
    }
    // 17th round trip must be refused as limit/renewal_limit.
    dispatch(&mut session, "drop");
    let outcome = session.dispatch_outcome_json("bring", "{}").unwrap();
    match outcome.result {
        DispatchResult::Rejected { origin, code, .. } => {
            assert_eq!(origin, RejectionOrigin::Limit);
            assert_eq!(code, RejectionCode::RenewalLimit);
        }
        other => panic!("expected renewal_limit, got {other:?}"),
    }
    assert_save_restore_roundtrip(source, &session);

    // 2) Renewable evidence shares limit with renew.
    let renewable = r#"
claim c;
evidence p from "p";
renewable p limit 3;
evidence w from "w";
evidence a from "a";
event read;
event drop;
event bring;
event next;
on read reveal p supports c;
on drop reveal w;
on drop withdraw p because w;
on bring reveal a;
on bring reinstate p because a;
on next renew p;
"#;
    let mut session = ReactiveSession::from_source(renewable).unwrap();
    dispatch(&mut session, "read");
    dispatch(&mut session, "drop");
    dispatch(&mut session, "bring"); // p@2
    dispatch(&mut session, "next"); // p@3 (hits limit 3)
    dispatch(&mut session, "read");
    dispatch(&mut session, "drop");
    let outcome = session.dispatch_outcome_json("bring", "{}").unwrap();
    match outcome.result {
        DispatchResult::Rejected { origin, code, .. } => {
            assert_eq!(origin, RejectionOrigin::Limit);
            assert_eq!(code, RejectionCode::RenewalLimit);
        }
        other => panic!("expected renewal_limit, got {other:?}"),
    }
    assert_save_restore_roundtrip(renewable, &session);

    // 3) Name collision (D103): declared p@2 blocks reinstate p.
    let collision = r#"
claim c;
evidence p from "p";
evidence p@2 from "literal";
evidence w from "w";
evidence a from "a";
event read;
event drop;
event bring;
on read reveal p supports c;
on drop reveal w;
on drop withdraw p because w;
on bring reveal a;
on bring reinstate p because a;
"#;
    let mut session = ReactiveSession::from_source(collision).unwrap();
    dispatch(&mut session, "read");
    dispatch(&mut session, "drop");
    let outcome = session.dispatch_outcome_json("bring", "{}").unwrap();
    match outcome.result {
        DispatchResult::Rejected { origin, code, .. } => {
            assert_eq!(origin, RejectionOrigin::Limit);
            assert_eq!(code, RejectionCode::RenewalLimit);
        }
        other => panic!("expected renewal_limit on collision, got {other:?}"),
    }
}

#[test]
fn reinstate_respects_take_back_and_withdraw_every_and_neutral_and_declared_stances() {
    // 1) Take-back before reinstate is NOT inherited; take-back after marks both p and p@2.
    let source = r#"
claim c;
caveat c1 consequence low;
caveat c2 consequence low;
evidence p from "p";
evidence w from "w";
evidence a from "a";
event read;
event mark1;
event mark2;
event clear1;
event clear2;
event drop;
event drop_all;
event bring;
on read reveal p supports c;
on mark1 qualify p with c1;
on mark2 qualify p with c2;
on clear1 unqualify p with c1;
on clear2 unqualify p with c2;
on drop reveal w;
on drop withdraw p because w;
on drop_all reveal w;
on drop_all withdraw every p because w;
on bring reveal a;
on bring reinstate p because a;
"#;
    let mut session = ReactiveSession::from_source(source).unwrap();
    for event in ["read", "mark1", "mark2", "clear1", "drop", "bring"] {
        dispatch(&mut session, event);
    }
    let snap = session.snapshot();
    // c1 was taken back before reinstate -> not on p@2; c2 was live -> on p@2!
    assert!(!snap
        .relations
        .iter()
        .any(|r| r.from == "c1" && r.to == "p@2"));
    assert!(snap
        .relations
        .iter()
        .any(|r| r.from == "c2" && r.to == "p@2"));
    // Take back c2 after reinstate -> marks BOTH p and p@2!
    dispatch(&mut session, "clear2");
    let snap = session.snapshot();
    assert_eq!(
        snap.effects,
        vec![EffectReport::Unqualify {
            evidence: "p".into(),
            caveat: "c2".into(),
            occurrences: vec!["p".into(), "p@2".into()],
        }]
    );
    // `withdraw every p` withdraws p@2 too!
    dispatch(&mut session, "drop_all");
    assert!(session
        .snapshot()
        .withdrawals
        .iter()
        .any(|w| w.evidence == "p@2"));
    assert_save_restore_roundtrip(source, &session);

    // 2) Neutral observation reinstated -> observed via observations ledger.
    let neutral = r#"
evidence p from "p";
evidence w from "w";
evidence a from "a";
state seen = 0;
event obs;
event drop;
event bring;
on obs reveal p;
on drop reveal w;
on drop withdraw p because w;
on bring reveal a;
on bring reinstate p because a;
on bring when observed(p) set seen = qualified(1, p);
"#;
    let mut session = ReactiveSession::from_source(neutral).unwrap();
    for event in ["obs", "drop", "bring"] {
        dispatch(&mut session, event);
    }
    let snap = session.snapshot();
    assert_eq!(snap.values["seen"], 1.0);
    assert!(snap.observations.contains(&"p@2".to_string()));
    assert_save_restore_roundtrip(neutral, &session);

    // 3) Declared stance reinstated (no `reveal` rule at all).
    let declared_stance = r#"
claim c;
caveat k consequence low;
evidence p from "p";
p supports c;
k qualifies p;
evidence w from "w";
evidence a from "a";
event drop;
event bring;
on drop reveal w;
on drop withdraw p because w;
on bring reveal a;
on bring reinstate p because a;
"#;
    let mut session = ReactiveSession::from_source(declared_stance).unwrap();
    dispatch(&mut session, "drop");
    dispatch(&mut session, "bring");
    let snap = session.snapshot();
    assert!(snap
        .relations
        .iter()
        .any(|r| r.from == "p@2" && r.relation == "supports" && r.to == "c"));
    assert!(snap
        .relations
        .iter()
        .any(|r| r.from == "k" && r.relation == "qualifies" && r.to == "p@2"));
    assert_save_restore_roundtrip(declared_stance, &session);
}

#[test]
fn reinstate_does_not_fire_evidence_triggers_and_rejects_invalid_targets() {
    let source = r#"
claim harm;
evidence p14 from "p14";
evidence other from "other";
evidence finding from "f";
evidence audit from "a";
decisions d limit 4 reopened by any evidence supporting harm;
event read;
event decide;
event drop;
event bring;
event reveal_other;
on read reveal p14 supports harm;
on decide commit d because enough;
on drop reveal finding;
on drop withdraw p14 because finding;
on bring reveal audit;
on bring reinstate p14 because audit;
on reveal_other reveal other supports harm;
"#;
    let mut session = ReactiveSession::from_source(source).unwrap();
    dispatch(&mut session, "read");
    dispatch(&mut session, "decide");
    dispatch(&mut session, "drop");
    dispatch(&mut session, "bring");
    // Reinstatement must NOT fire the evidence trigger!
    assert!(!session.snapshot().commitments[0].open);
    // An actual new reveal DOES still fire it.
    dispatch(&mut session, "reveal_other");
    assert!(session.snapshot().commitments[0].open);
    assert_save_restore_roundtrip(source, &session);

    // `reinstate latest(STREAM)` must not load.
    let latest_err = ReactiveSession::from_source(
        r#"
evidence tpl from "t";
readings r from tpl limit 4;
evidence a from "a";
event go;
on go reinstate latest(r) because a;
"#,
    );
    assert!(latest_err.is_err());

    // `reinstate TEMPLATE` (reading stream template) must not load.
    let template_err = ReactiveSession::from_source(
        r#"
evidence tpl from "t";
readings r from tpl limit 4;
evidence a from "a";
event go;
on go reinstate tpl because a;
"#,
    );
    assert!(template_err.is_err());
}

#[test]
fn windowed_reinstatement_departs_and_archives_and_restores_cleanly() {
    let source = r#"
claim c;
evidence p from "p";
renewable p window 1;
evidence w from "w";
evidence a from "a";
event read;
event drop;
event bring;
on read reveal p supports c;
on drop reveal w;
on drop withdraw p because w;
on bring reveal a;
on bring reinstate p because a;
"#;
    let mut session = ReactiveSession::from_source(source).unwrap();
    dispatch(&mut session, "read");
    dispatch(&mut session, "drop");
    dispatch(&mut session, "bring"); // creates p@2, retires p (declared, does not depart)
    dispatch(&mut session, "drop"); // withdraws p@2
    dispatch(&mut session, "bring"); // creates p@3, retires and departs p@2!
    let archived = session.drain_archive();
    assert!(
        archived.iter().any(|item| match item {
            caveat_runtime::reactive::ArchiveItem::Record(entry) => {
                entry.record == "p@2"
                    && entry
                        .reinstatement
                        .as_ref()
                        .is_some_and(|r| r.occurrence == "p@2" && r.because == "a")
            }
            _ => false,
        }),
        "departed p@2 should carry its reinstatement record in the archive"
    );
    assert_save_restore_roundtrip(source, &session);
}

#[test]
fn guarded_procedure_agent_binary_patch_and_chained_reinstatement() {
    let source = r#"
claim c;
evidence p from "p";
evidence a from "a";
evidence m from "m";
evidence w from "w";
agent reviewer sends bring;
state gate = 0;
state val = 0;
state is_r = 0;
proc bring_back(e evidence, r evidence) {
    when gate > 0 reinstate e because r;
};
event setup;
event open_gate;
event bring;
event drop_m;
event check;
on setup reveal p supports c;
on setup reveal a;
on setup reveal m;
on setup reveal w;
on setup set gate = qualified(0, w);
on setup withdraw p because w;
on setup withdraw a because w;
on open_gate set gate = 1;
on bring call bring_back(a, m);
on bring call bring_back(p, a);
on drop_m withdraw m because w;
on check set val = qualified(1, p);
on check set is_r = if(reinstated(p), 1, 0);
"#;
    let mut session = ReactiveSession::from_source(source).unwrap();
    let mut patch_base = ViewPatchBase::default();
    dispatch(&mut session, "setup");

    // Skipped guarded reinstate records predicate dependency under "reinstated".
    let skipped = session
        .dispatch_outcome_as_json("bring", "{}", Some("reviewer"))
        .unwrap();
    assert!(matches!(skipped.result, DispatchResult::Accepted { .. }));
    assert!(session
        .snapshot()
        .predicate_qualifications
        .contains_key("reinstated"));
    assert_save_restore_roundtrip(source, &session);

    // Open gate and reinstate a (because m) then p (because a@2), exercising binary view patch too.
    let open_bin = session
        .dispatch_view_patch_outcome_binary_from(&mut patch_base, None, "open_gate", "{}", None)
        .unwrap();
    assert_eq!(open_bin[0], 1);
    let seq_before_bring = session.snapshot().sequence;
    let bin = session
        .dispatch_view_patch_outcome_binary_from(
            &mut patch_base,
            Some(seq_before_bring),
            "bring",
            "{}",
            Some("reviewer"),
        )
        .unwrap();
    assert_eq!(bin[0], 1);
    assert!(bin.len() > 4);

    let snap = session.snapshot();
    assert_eq!(snap.reinstatements.len(), 2);
    assert_eq!(snap.reinstatements[0].occurrence, "a@2");
    assert_eq!(snap.reinstatements[0].because, "m");
    assert_eq!(snap.reinstatements[0].agent.as_deref(), Some("reviewer"));
    assert_eq!(snap.reinstatements[1].occurrence, "p@2");
    assert_eq!(snap.reinstatements[1].because, "a@2");
    assert_eq!(snap.reinstatements[1].agent.as_deref(), Some("reviewer"));

    // Chained grounding: reading p@2 rests on p@2, a@2, AND m; withdrawing m taints p@2!
    dispatch(&mut session, "drop_m");
    dispatch(&mut session, "check");
    let snap = session.snapshot();
    assert!(snap.value_grounds["val"].evidence.contains("p@2"));
    assert!(snap.value_grounds["val"].evidence.contains("a@2"));
    assert!(snap.value_grounds["val"].evidence.contains("m"));
    assert!(snap.value_grounds["val"].caveats.contains("withdrawn"));
    assert_eq!(snap.values["is_r"], 1.0);
    assert!(snap.value_grounds["is_r"].evidence.contains("a@2"));
    assert!(snap.value_grounds["is_r"].evidence.contains("m"));
    assert_save_restore_roundtrip(source, &session);
}

#[test]
fn restore_refuses_every_tampered_reinstatement_save() {
    // 1) Program without `reinstate` refuses any save with `reinstatements`.
    let plain = r#"
claim c;
evidence p from "p";
evidence a from "a";
event go;
on go reveal p supports c;
on go reveal a;
"#;
    let mut plain_session = ReactiveSession::from_source(plain).unwrap();
    dispatch(&mut plain_session, "go");
    let mut bad_plain = plain_session.save().unwrap();
    bad_plain.reinstatements.push(Reinstatement {
        evidence: "p".into(),
        occurrence: "p@2".into(),
        because: "a".into(),
        sequence: 1,
        event: "go".into(),
        agent: None,
    });
    assert!(ReactiveSession::restore(plain, &bad_plain).is_err());

    // Build a valid reinstated save to mutate for rules 2-6.
    let mut session = ReactiveSession::from_source(SPEC_PROGRAM).unwrap();
    for event in ["read", "worry", "finding", "decide", "audit"] {
        dispatch(&mut session, event);
    }
    let valid: ReactiveSave = session.save().unwrap();
    assert!(ReactiveSession::restore(SPEC_PROGRAM, &valid).is_ok());

    // 2a) Unknown evidence name.
    let mut bad = valid.clone();
    bad.reinstatements[0].evidence = "ghost".into();
    assert!(ReactiveSession::restore(SPEC_PROGRAM, &bad).is_err());

    // 2b) Occurrence node missing from save.
    let mut bad = valid.clone();
    bad.graph
        .nodes
        .retain(|node| !matches!(node, SavedNode::Occurrence { name } if name == "p14@2"));
    bad.graph
        .relations
        .retain(|[from, _, to]| from != "p14@2" && to != "p14@2");
    assert!(ReactiveSession::restore(SPEC_PROGRAM, &bad).is_err());

    // 2c) Orphan occurrence node without reinstatement record.
    let mut bad = valid.clone();
    bad.reinstatements.clear();
    bad.effects.clear();
    assert!(ReactiveSession::restore(SPEC_PROGRAM, &bad).is_err());

    // 3) Predecessor has no withdrawal record.
    let mut bad = valid.clone();
    bad.withdrawals.clear();
    bad.graph
        .relations
        .retain(|[from, _, _]| from != "withdrawn");
    assert!(ReactiveSession::restore(SPEC_PROGRAM, &bad).is_err());

    // 4a) Reason withdrawn before reinstatement's sequence.
    let withdraw_reason_src = r#"
claim harm;
evidence p14 from "p14";
evidence finding from "f";
evidence audit from "a";
event read;
event drop_p14;
event drop_audit;
event bring;
on read reveal p14 supports harm;
on read reveal audit;
on drop_p14 reveal finding;
on drop_p14 withdraw p14 because finding;
on drop_audit reveal finding;
on drop_audit withdraw audit because finding;
on bring reinstate p14 because audit;
"#;
    let mut wr = ReactiveSession::from_source(withdraw_reason_src).unwrap();
    for event in ["read", "drop_p14", "bring", "drop_audit"] {
        dispatch(&mut wr, event);
    }
    let mut bad = wr.save().unwrap();
    // Move audit's withdrawal sequence to before p14's reinstatement sequence!
    bad.withdrawals
        .iter_mut()
        .find(|w| w.evidence == "audit")
        .unwrap()
        .sequence = 2;
    assert!(ReactiveSession::restore(withdraw_reason_src, &bad).is_err());

    // 5a) Reinstatement dated after save sequence.
    let mut bad = valid.clone();
    bad.reinstatements[0].sequence = valid.sequence + 1;
    assert!(ReactiveSession::restore(SPEC_PROGRAM, &bad).is_err());

    // 5b) Undeclared event.
    let mut bad = valid.clone();
    bad.reinstatements[0].event = "nonexistent".into();
    assert!(ReactiveSession::restore(SPEC_PROGRAM, &bad).is_err());

    // 5c) Declared event that does not reinstate p14.
    let mut bad = valid.clone();
    bad.reinstatements[0].event = "read".into();
    assert!(ReactiveSession::restore(SPEC_PROGRAM, &bad).is_err());

    // 6a) Graph disagrees: missing stance from predecessor on p14@2.
    let mut bad = valid.clone();
    bad.graph
        .relations
        .retain(|[from, rel, _]| !(from == "p14@2" && rel == "supports"));
    assert!(ReactiveSession::restore(SPEC_PROGRAM, &bad).is_err());

    // 6b) Graph disagrees: missing inherited caveat `concern` on p14@2.
    let mut bad = valid.clone();
    bad.graph
        .relations
        .retain(|[from, rel, to]| !(from == "concern" && rel == "qualifies" && to == "p14@2"));
    assert!(ReactiveSession::restore(SPEC_PROGRAM, &bad).is_err());
}

#[test]
fn programs_without_reinstate_omit_reinstatements_in_snapshot_save_and_view_v2() {
    let source = r#"
claim c;
evidence e from "e";
event go;
on go reveal e supports c;
"#;
    let mut session = ReactiveSession::from_source(source).unwrap();
    dispatch(&mut session, "go");
    let snap: Value = serde_json::to_value(session.snapshot()).unwrap();
    assert!(snap.get("reinstatements").is_none());
    let save: Value = serde_json::to_value(session.save().unwrap()).unwrap();
    assert!(save.get("reinstatements").is_none());
    let v2: Value = serde_json::to_value(session.view_v2()).unwrap();
    assert!(v2.get("reinstatements").is_none());
}

#[test]
fn two_approvals_rely_on_inspection_reviewer_blocks_one_reinstatement_keeps_it_blocked_after_restore(
) {
    let source = r#"
claim ready;
caveat concern consequence material;
evidence inspection from "site inspection report";
evidence finding from "inspection lab error";
evidence audit from "independent audit cleared inspection";
evidence reviewer_block from "reviewer blocked approval A";
decisions approval_a limit 4;
decisions approval_b limit 4;
decisions block_a limit 1 irreversible forecloses approval_a;
agent reviewer sends block_approval_a, reinstate_inspection;
event inspect;
event approve_both;
event block_approval_a;
event withdraw_inspection;
event reinstate_inspection;
event reapprove_a;
event reapprove_b;
on inspect reveal inspection supports ready;
on inspect qualify inspection with concern;
on approve_both commit approval_a because enough using qualified(1, inspection);
on approve_both commit approval_b because enough using qualified(1, inspection);
on block_approval_a reveal reviewer_block opposes ready;
on block_approval_a when committed(approval_a) and not reopened(approval_a)
    reopen approval_a because reviewer_block;
on block_approval_a commit block_a because enough using qualified(1, reviewer_block);
on withdraw_inspection reveal finding;
on withdraw_inspection withdraw inspection because finding;
on withdraw_inspection when committed(approval_b) and not reopened(approval_b) and rests_on_withdrawn(approval_b)
    reopen approval_b because finding;
on reinstate_inspection reveal audit;
on reinstate_inspection reinstate inspection because audit;
on reapprove_a when not withdrawn(inspection) commit approval_a because enough using qualified(1, inspection);
on reapprove_b when not withdrawn(inspection) commit approval_b because enough using qualified(1, inspection);
bind status.a = "in_force";
bind status.a = "blocked" when reopened(approval_a);
bind status.b = "in_force";
bind status.b = "reopened" when reopened(approval_b);
"#;
    let mut session = ReactiveSession::from_source(source).unwrap();
    dispatch(&mut session, "inspect");
    dispatch(&mut session, "approve_both");
    let blocked = session
        .dispatch_outcome_as_json("block_approval_a", "{}", Some("reviewer"))
        .unwrap();
    assert!(matches!(blocked.result, DispatchResult::Accepted { .. }));
    dispatch(&mut session, "withdraw_inspection");
    let reinstated = session
        .dispatch_outcome_as_json("reinstate_inspection", "{}", Some("reviewer"))
        .unwrap();
    assert!(matches!(reinstated.result, DispatchResult::Accepted { .. }));

    // Reinstating inspection lets approval_b recommit on inspection@2, but approval_a stays blocked.
    let retry_a = session.dispatch_outcome_json("reapprove_a", "{}").unwrap();
    match retry_a.result {
        DispatchResult::Rejected { origin, code, .. } => {
            assert_eq!(origin, RejectionOrigin::Evaluation);
            assert_eq!(code, RejectionCode::Foreclosed);
        }
        other => panic!("expected approval_a to stay foreclosed, got {other:?}"),
    }
    dispatch(&mut session, "reapprove_b");

    let snap = session.snapshot();
    assert_eq!(
        snap.decision_series["approval_a"].current.as_deref(),
        Some("approval_a@1")
    );
    assert_eq!(
        snap.decision_series["approval_b"].current.as_deref(),
        Some("approval_b@2")
    );
    assert_eq!(
        serde_json::to_value(&snap.bindings["status"]["a"]).unwrap(),
        serde_json::json!("blocked")
    );
    assert_eq!(
        serde_json::to_value(&snap.bindings["status"]["b"]).unwrap(),
        serde_json::json!("in_force")
    );
    assert!(snap.commitment_grounds["approval_b@2"]
        .evidence
        .contains("inspection@2"));
    assert!(snap.commitment_grounds["approval_b@2"]
        .evidence
        .contains("audit"));
    assert!(snap.commitment_grounds["approval_b@2"]
        .caveats
        .contains("concern"));
    assert!(!snap.commitment_grounds["approval_b@2"]
        .caveats
        .contains("withdrawn"));

    // Save and restore (state save + compact replay save): approval_a MUST remain blocked.
    assert_save_restore_roundtrip(source, &session);
    for saved in [
        session.save_json().unwrap(),
        session.save_compact_json().unwrap(),
    ] {
        let mut restored = ReactiveSession::restore_json(source, &saved).unwrap();
        let after_restore = restored.snapshot();
        assert_eq!(
            serde_json::to_value(&after_restore.bindings["status"]["a"]).unwrap(),
            serde_json::json!("blocked")
        );
        assert_eq!(
            serde_json::to_value(&after_restore.bindings["status"]["b"]).unwrap(),
            serde_json::json!("in_force")
        );
        let retry_after = restored.dispatch_outcome_json("reapprove_a", "{}").unwrap();
        match retry_after.result {
            DispatchResult::Rejected { origin, code, .. } => {
                assert_eq!(origin, RejectionOrigin::Evaluation);
                assert_eq!(code, RejectionCode::Foreclosed);
            }
            other => panic!("expected approval_a to remain blocked after restore, got {other:?}"),
        }
    }
}

#[test]
fn nested_withdrawal_keeps_audit_control_out_of_grounds_but_in_lineage() {
    let source = r#"
evidence receipt from "receipt";
evidence a from "audit";
evidence p from "report";
evidence q from "another";
evidence w from "finding";
state by_guard = 0;
decisions permit limit 2;
event go;
on go reveal receipt;
on go when qualified(1,receipt) > 0 reveal a;
on go reveal p;
on go reveal q;
on go reveal w;
on go withdraw p because w;
on go reinstate p because a;
on go withdraw q because p;
on go when withdrawn(q) set by_guard = 1;
on go commit permit because enough using if(withdrawn(q),1,0);
"#;
    let mut session = ReactiveSession::from_source(source).unwrap();
    dispatch(&mut session, "go");
    let snap = session.snapshot();
    let lineage = &snap.commitment_bases["permit@1"].provenance;
    assert_eq!(lineage, &snap.qualified_values["by_guard"].provenance);
    assert!(lineage.evidence.contains("receipt"));
    let grounds = &snap.commitment_grounds["permit@1"].evidence;
    assert!(grounds.contains("a") && grounds.contains("p@2"));
    assert!(!grounds.contains("receipt"));
    assert_save_restore_roundtrip(source, &session);
}

#[test]
fn a_later_guarded_stance_can_influence_the_reinstated_predicate() {
    let program = r#"
claim c;
evidence receipt from "receipt";
evidence a from "audit";
evidence p from "report";
evidence w from "finding";
state yes = 0;
event go;
on go reveal receipt;
on go reveal a;
on go reveal p;
on go reveal w;
on go withdraw p because w;
on go reinstate p because a;
on go when qualified(1,receipt)>0 reveal p supports c;
on go set yes = if(reinstated(p),1,0);
evidence unrelated from "unrelated";
event later;
on go reveal unrelated;
on later set yes = if(reinstated(p), 2, 0);
"#;
    for extra in ["", "renewable p limit 8;"] {
        let source = format!("{program}{extra}");
        let mut session = ReactiveSession::from_source(&source).unwrap();
        dispatch(&mut session, "go");
        let snap = session.snapshot();
        assert!(snap.qualified_values["yes"]
            .provenance
            .evidence
            .contains("receipt"));
        assert!(!snap.value_grounds["yes"].evidence.contains("receipt"));
        assert!(snap.value_grounds["yes"].evidence.contains("a"));
        let saved = session.save_json().unwrap();
        let mut tampered: Value = serde_json::from_str(&saved).unwrap();
        let lineage = tampered["states"]["yes"]["lineage"]["evidence"]
            .as_array_mut()
            .unwrap();
        *lineage.iter_mut().find(|e| **e == "receipt").unwrap() = "unrelated".into();
        assert!(ReactiveSession::restore_json(&source, &tampered.to_string()).is_err());
        for serialized in [saved, session.save_compact_json().unwrap()] {
            let mut restored = ReactiveSession::restore_json(&source, &serialized).unwrap();
            assert_eq!(restored.snapshot(), snap);
            dispatch(&mut restored, "later");
            assert_eq!(restored.snapshot().values["yes"], 2.);
        }
    }
}

#[test]
fn duplicate_declared_stances_are_copied_once_per_distinct_relation() {
    let source = r#"
claim c;
claim d;
evidence p from "p";
p supports c;
p opposes c;
p supports d;
p supports c;
evidence w from "w";
evidence a from "a";
event cycle;
on cycle reveal w;
on cycle withdraw p because w;
on cycle reveal a;
on cycle reinstate p because a;
"#;
    let mut session = ReactiveSession::from_source(source).unwrap();
    dispatch(&mut session, "cycle");
    let snap = session.snapshot();
    let stances: Vec<_> = snap
        .relations
        .iter()
        .filter(|r| r.from == "p@2")
        .map(|r| (r.relation.as_str(), r.to.as_str()))
        .collect();
    assert_eq!(
        stances,
        [("supports", "c"), ("opposes", "c"), ("supports", "d")]
    );
    assert_save_restore_roundtrip(source, &session);
}

#[test]
fn only_a_fresh_confirmation_can_replenish_a_spent_reason() {
    let program = r#"
evidence user_ok from "confirmation";
evidence finding from "withdrawal";
evidence audit from "audit";
caveat k consequence material;
caveat other consequence low;
decisions d window 1;
journal window 2;
event confirm;
event use_it;
event advance;
event clear;
on confirm reveal user_ok;
on clear reveal finding;
on clear withdraw user_ok because finding;
on clear reveal audit;
on clear reinstate user_ok because audit;
on use_it when committed(d) and not reopened(d) reopen d because audit;
on use_it commit d because enough using 1 retaining k because once user_ok, other because once user_ok;
on advance when committed(d) and not reopened(d) reopen d because audit;
on advance commit d because enough using 1;
"#;
    for declaration in [
        "",
        "renewable user_ok limit 16;",
        "renewable user_ok window 1;",
    ] {
        let renewable = !declaration.is_empty();
        let mut source = format!("{program}{declaration}");
        if renewable {
            source.push_str("event fresh; on fresh renew user_ok; on fresh reveal user_ok;");
        }
        let mut session = ReactiveSession::from_source(&source).unwrap();
        dispatch(&mut session, "confirm");
        if renewable {
            dispatch(&mut session, "fresh");
        }
        // Reinstating an unspent confirmation preserves its one use.
        dispatch(&mut session, "clear");
        dispatch(&mut session, "use_it");
        let spent = if renewable { "user_ok@3" } else { "user_ok@2" };
        for event in ["clear", "clear", "advance", "advance", "advance"] {
            dispatch(&mut session, event);
        }
        let snap = session.snapshot();
        assert_eq!(snap.retention_reasons["d@1"]["k"], spent);
        if declaration.ends_with("window 1;") {
            assert!(!snap.renewals["user_ok"]
                .occurrences
                .iter()
                .any(|n| n.as_str() == "user_ok@4"));
        }
        for saved in [
            session.save_json().unwrap(),
            session.save_compact_json().unwrap(),
        ] {
            let mut restored = ReactiveSession::restore_json(&source, &saved).unwrap();
            assert_eq!(restored.snapshot(), snap);
            let result = restored.dispatch_outcome_json("use_it", "{}").unwrap();
            assert!(matches!(
                result.result,
                DispatchResult::Rejected {
                    origin: RejectionOrigin::Evaluation,
                    code: RejectionCode::ReasonSpent,
                    ..
                }
            ));
            assert_eq!(restored.snapshot(), snap, "reopen must also roll back");
            if renewable {
                dispatch(&mut restored, "fresh");
                assert!(!restored.snapshot().retention_reasons.contains_key("d@1"));
                dispatch(&mut restored, "use_it");
                assert_save_restore_roundtrip(&source, &restored);
            }
        }
    }
}

// Restore checks what the loaded program could have written, not what a
// session did (spec/caveat-save-0.1.md, "Host trust boundary"). A
// reinstatement whose guard never held restores live: its event reaches a
// `reinstate` of that evidence for that reason, and a save carries no guard
// values to say otherwise. The forged save here is one an unguarded copy of
// the program really wrote, given the guarded program's identity fields.
#[test]
fn a_possible_reinstatement_restores_without_proof_its_guard_held() {
    let body = r#"
claim harm;
evidence p14 from "P14 cohort";
evidence finding from "the journal's finding";
evidence audit from "the audit";
evidence never_seen from "nothing reveals this";
event read;
event retract;
event review;
on read reveal p14 supports harm;
on retract reveal finding;
on retract withdraw p14 because finding;
on review reveal audit;
"#;
    let guarded =
        format!("{body}on review when observed(never_seen) reinstate p14 because audit;\n");
    let unguarded = format!("{body}on review reinstate p14 because audit;\n");

    // The guarded program never reinstates: nothing reveals `never_seen`.
    let mut honest = ReactiveSession::from_source(&guarded).unwrap();
    for event in ["read", "retract", "review"] {
        dispatch(&mut honest, event);
    }
    assert!(honest.snapshot().reinstatements.is_empty());
    let honest_save = serde_json::to_value(honest.save().unwrap()).unwrap();

    let mut other = ReactiveSession::from_source(&unguarded).unwrap();
    for event in ["read", "retract", "review"] {
        dispatch(&mut other, event);
    }
    assert_eq!(other.snapshot().reinstatements.len(), 1);
    let mut forged = serde_json::to_value(other.save().unwrap()).unwrap();
    forged["source_id"] = honest_save["source_id"].clone();
    forged["source_sha256"] = honest_save["source_sha256"].clone();

    let mut restored = ReactiveSession::restore_json(&guarded, &forged.to_string())
        .unwrap_or_else(|error| panic!("{error}"));
    assert_eq!(restored.snapshot().reinstatements.len(), 1);
    assert_eq!(restored.snapshot().reinstatements[0].because, "audit");
    // The restored reinstatement is live: the session plays on from it.
    dispatch(&mut restored, "read");
    assert_save_restore_roundtrip(&guarded, &restored);
}
