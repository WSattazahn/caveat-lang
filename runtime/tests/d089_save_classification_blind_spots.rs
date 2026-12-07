//! D089: `may_load_before_rc12` now covers the six places the loaded
//! program does not keep:
//! 1. State initial value expressions (`state u = ...;`)
//! 2. Functions that nothing in the loaded program calls (`fn unused(...) = ...;`)
//! 3. Procedure templates that no call specializes (`proc t(ev evidence) { ... };`)
//! 4. Nested `for` blocks (1.2.0)
//! 5. Across-members forms (`sum(for ...)`, `any(for ...)`, `all(for ...)`, 1.5.0)
//! 6. Expressions whose pre-D034 expansion exceeds 4,096 nodes (1.5.0)
//!
//! In a program whose only post-rc.11 construct sits in any of those six
//! places, restore now refuses forged rc.11-style parameter grounds (where a
//! procedure parameter grounds on its argument's whole lineage rather than its
//! grounds), while rc.11-compatible counterparts at the exact boundary still
//! restore as before. Bundle `release_bounds` do not change, so a bundle reads
//! as it did on 1.7.0. See spec/caveat-save-0.1.md ("Restore validation",
//! "Changes") and spec/caveat-0.5-draft.md.
use caveat_runtime::reactive::{ModuleBindings, ReactiveSession, RestoreOptions};
use serde_json::{json, Value};

fn send(session: &mut ReactiveSession, event: &str) -> Value {
    let outcome = session
        .dispatch_outcome_json(event, "{}")
        .unwrap_or_else(|fatal| panic!("{event} was fatal: {}", fatal.message));
    let outcome = serde_json::to_value(outcome).unwrap();
    assert_eq!(outcome["outcome"], "accepted", "{event}: {outcome}");
    outcome
}

fn played(source: &str, events: &[&str]) -> Value {
    let mut session = ReactiveSession::from_source(source)
        .unwrap_or_else(|error| panic!("failed to load:\n{source}\nerror: {error}"));
    for event in events {
        send(&mut session, event);
    }
    let save = session.save_json().unwrap();
    let again = ReactiveSession::restore_json(source, &save)
        .unwrap_or_else(|error| panic!("genuine save refused: {error}"));
    assert_eq!(again.save_json().unwrap(), save);
    serde_json::from_str(&save).unwrap()
}

fn refused(source: &str, save: &Value, expected: &str) {
    match ReactiveSession::restore_json(source, &save.to_string()) {
        Err(error) => assert_eq!(error, format!("cannot restore save: {expected}")),
        Ok(_) => panic!("unexpectedly accepted forged save for:\n{source}\nsave: {save}"),
    }
}

/// Base program that rc.11 loads: `first` sets `g` under a guard on `x` (so
/// `g` carries `x` in lineage without grounding on `x`), and `go` passes `g`
/// to `gp`, which sets `sc = a`.
const OLDER_BASE: &str = "claim c;
evidence x from \"x\";
evidence y from \"y\";
state g = 0;
state sc = 0;
state flag = 0;
decisions k limit 4;
event first;
event go;
event use;
event pull;
event ask;
on first reveal x supports c;
on first reveal y supports c;
on first when qualified(1, x) > 0 set g = 1;
proc gp(a) { set sc = a; };
on go call gp(g);
on use commit k because enough using sc;
on pull withdraw x because y;
on ask when rests_on_withdrawn(k) set flag = 1;
";

/// `save` with `sc`'s grounds widened to its lineage (`[x]`), as releases
/// before rc.12 grounded procedure parameters (F268).
fn wide_sc(save: &Value) -> Value {
    let mut forged = save.clone();
    assert_eq!(
        forged["states"]["sc"],
        json!({ "value": 1.0, "lineage": { "evidence": ["x"] }, "grounds": {} }),
        "{save}"
    );
    forged["states"]["sc"]["grounds"] = json!({ "evidence": ["x"] });
    forged
}

#[test]
fn d089_all_six_blind_spots_refuse_forged_rc11_parameter_grounds() {
    let expected =
        "state sc grounds: no rule or declaration of this program carries records of x into it";
    let cases: [(&str, &str); 10] = [
        (
            "1a: state initializer with only_if",
            "state init_only = only_if(g >= 0, 1);\n",
        ),
        (
            "1b: state initializer with choose",
            "state init_choose = choose(g >= 0, 1, 2);\n",
        ),
        (
            "2a: uncalled function with only_if",
            "fn unused(a) = only_if(a > 0, a);\n",
        ),
        (
            "2b: uncalled function with only_if body beside fn only_if",
            "fn only_if(a, b) = a + b;\nfn unused(a) = only_if(a > 0, a);\n",
        ),
        (
            "3a: unspecialized procedure template with only_if",
            "proc unused_tpl(ev evidence) { set g = only_if(observed(ev), 1); };\n",
        ),
        (
            "3b: unspecialized procedure template with unqualify",
            "caveat ck consequence low;\nproc unused_tpl(ev evidence) { unqualify ev with ck; };\n",
        ),
        (
            "4: nested for block",
            "place room1 kind room;\nentity b1 kind beast at room1;\nfor beast as $o {\n    for beast as $i {\n        state pair_$o_$i = 0;\n    };\n};\n",
        ),
        (
            "5: across-members sum",
            "place room1 kind room;\nentity b1 kind beast at room1;\nstate total = sum(for beast as $b: 1);\n",
        ),
        (
            "6a: pre-D034 > 4096 expansion in rule",
            "state big = 0;\nevent big_ev;\non big_ev set big = min(g, min(g, min(g, min(g, min(g, min(g, min(g, g)))))));\n",
        ),
        (
            "6b: pre-D034 > 4096 expansion in uncalled function",
            "fn unused_big(a) = min(a, min(a, min(a, min(a, min(a, min(a, min(a, a)))))));\n",
        ),
    ];

    for (label, extra) in cases {
        let source = format!("{OLDER_BASE}{extra}");
        let save = played(&source, &["first", "go"]);
        refused(&source, &wide_sc(&save), expected);
        // Genuine saves still play on and keep `flag` unset (0).
        let mut session = ReactiveSession::restore_json(&source, &save.to_string())
            .unwrap_or_else(|error| panic!("{label}: genuine save refused: {error}"));
        for event in ["use", "pull", "ask"] {
            send(&mut session, event);
        }
        let after: Value = serde_json::from_str(&session.save_json().unwrap()).unwrap();
        assert_eq!(after["states"]["flag"], Value::Null, "{label}: {after}");
    }
}

#[test]
fn d089_rc11_boundary_counterparts_keep_wide_parameter_grounds() {
    let cases: [(&str, &str); 6] = [
        ("plain state initializer", "state init_ok = min(g, 1);\n"),
        ("plain uncalled function", "fn unused_ok(a) = a + 1;\n"),
        (
            "plain unspecialized template",
            "proc unused_tpl(ev evidence) { when observed(ev) set g = 1; };\n",
        ),
        (
            "single-level for block",
            "place room1 kind room;\nentity b1 kind beast at room1;\nfor beast as $b {\n    state seen_$b = 0;\n};\n",
        ),
        (
            "evidence source spelling across form (D086)",
            "place room1 kind room;\nentity b1 kind beast at room1;\nevidence note from sum(for beast as $b: g);\n",
        ),
        (
            "7-way right-nested min (2,913 <= 4,096 pre-D034 nodes)",
            "state ok_min = 0;\nevent min_ev;\non min_ev set ok_min = min(g, min(g, min(g, min(g, min(g, min(g, g))))));\n",
        ),
    ];

    for (label, extra) in cases {
        let source = format!("{OLDER_BASE}{extra}");
        let save = played(&source, &["first", "go"]);
        let mut restored = ReactiveSession::restore_json(&source, &wide_sc(&save).to_string())
            .unwrap_or_else(|error| panic!("{label}: rc.11 save refused: {error}"));
        for event in ["use", "pull", "ask"] {
            send(&mut restored, event);
        }
        let after: Value = serde_json::from_str(&restored.save_json().unwrap()).unwrap();
        assert_eq!(
            after["states"]["flag"]["value"],
            json!(1.0),
            "{label}: {after}"
        );
    }
}

#[test]
fn d089_bundle_with_nested_for_or_template_keeps_its_unmarked_save_choice() {
    let bundle = |module: &str, root: &str| {
        format!(
            "#caveat-bundle 1\n#module m {}\n{module}#module main {}\n{root}",
            module.len(),
            root.len()
        )
    };
    let root = "use m;\nclaim c;\nevidence e from \"e\";\nstate s = 0;\nstate hold = 5;\nevent go;\non go set s = s + 1;\n";

    for (label, extra) in [
        (
            "nested for in module",
            "place p kind room;\nentity a kind beast at p;\nfor beast as $x {\n    for beast as $y {\n        state u_$x_$y = 0;\n    };\n};\n",
        ),
        (
            "unspecialized template with hold in module",
            "decisions d limit 3;\nproc unused(ev evidence) { hold d because ev; };\n",
        ),
    ] {
        let module = format!(
            "module m;\n{extra}state hold = 0;\nstate t = 0 min 0 max 10;\nevent tap;\non tap set t = max(1, hold ) because nothing;\n"
        );
        let source = bundle(&module, root);
        // Fresh load uses scoped bindings (m__hold = 0 -> max(1, 0) = 1).
        let mut fresh = ReactiveSession::from_source(&source).unwrap();
        send(&mut fresh, "m__tap");
        let fresh_snap = serde_json::to_value(fresh.snapshot()).unwrap();
        assert_eq!(fresh_snap["values"]["m__t"], json!(1.0), "{label}");

        // D089's places take away only rc.11's parameter-grounds allowance;
        // they do not narrow which releases' reading a bundle takes (review
        // of PR #559), so an unmarked save of this bundle still asks for the
        // choice, as on 1.7.0, and each choice reads as before.
        let mut unmarked = ReactiveSession::from_source(&source).unwrap().save().unwrap();
        assert_eq!(unmarked.module_bindings, Some(ModuleBindings::Scoped), "{label}");
        unmarked.module_bindings = None;
        assert_eq!(
            ReactiveSession::restore(&source, &unmarked).map(|_| ()).unwrap_err(),
            "cannot restore save: this source has ambiguous historical module bindings; supply moduleBindings as scoped or legacy-hold-capture",
            "{label}"
        );
        let mut restored = ReactiveSession::restore_with_options(
            &source,
            &unmarked,
            &RestoreOptions {
                module_bindings: Some(ModuleBindings::LegacyHoldCapture),
            },
        )
        .unwrap_or_else(|error| panic!("{label}: legacy-hold-capture failed: {error}"));
        send(&mut restored, "m__tap");
        let restored_snap = serde_json::to_value(restored.snapshot()).unwrap();
        assert_eq!(restored_snap["values"]["m__t"], json!(5.0), "{label}");

        // Explicit `scoped` option still restores with module-scoped `hold = 0`.
        let mut scoped = ReactiveSession::restore_with_options(
            &source,
            &unmarked,
            &RestoreOptions {
                module_bindings: Some(ModuleBindings::Scoped),
            },
        )
        .unwrap();
        send(&mut scoped, "m__tap");
        let scoped_snap = serde_json::to_value(scoped.snapshot()).unwrap();
        assert_eq!(scoped_snap["values"]["m__t"], json!(1.0), "{label}");
    }
}
