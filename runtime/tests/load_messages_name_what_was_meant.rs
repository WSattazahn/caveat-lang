//! Load errors that say what the author most likely meant. Each case is a
//! mistake fresh agents made (the cold-agent pilot of 2026-12-19, and the
//! caveat-author skill's message table). Only message text is at stake
//! (docs/COMPATIBILITY.md, "Diagnostics and messages"): each program here
//! was refused before this change and still is.
use caveat_runtime::reactive::ReactiveSession;

fn refusal(source: &str) -> String {
    match ReactiveSession::from_source(source) {
        Err(error) => error,
        Ok(_) => panic!("loaded a program that should be refused:\n{source}"),
    }
}

#[test]
fn citing_bare_evidence_says_to_cite_it_as_qualified() {
    let source = "claim ok;\nevidence memo from \"a memo\";\ndecisions d limit 4;\nevent note;\nevent decide;\n\
        on note reveal memo;\non decide commit d because enough citing memo;\n";
    assert_eq!(
        refusal(source),
        "commit citing memo: memo is declared evidence, which is not an expression; cite it as qualified(1, memo)"
    );
    let cited = source.replace("citing memo", "citing qualified(1, memo)");
    assert!(ReactiveSession::from_source(&cited).is_ok());
}

#[test]
fn citing_an_unknown_name_keeps_its_position_and_suggestion() {
    let source = "claim ok;\nevidence memo from \"a memo\";\ndecisions d limit 4;\nevent decide;\n\
        on decide commit d because enough citing qualified(1, memo) + mem;\n";
    assert_eq!(
        refusal(source),
        "unknown numeric identifier mem (line 5, column 63); did you mean memo?"
    );
}

#[test]
fn a_caveat_without_its_consequence_shows_the_form() {
    assert_eq!(
        refusal("claim ok;\ncaveat stale;\nevent go;\n"),
        "line 2, column 1: cannot parse statement: caveat stale; its form is `caveat NAME consequence LEVEL;`, where LEVEL is negligible, low, material, high or catastrophic"
    );
}

#[test]
fn a_misspelled_name_inside_a_for_block_gets_a_suggestion() {
    let source = "claim ok;\nplace lab kind site;\nentity bacteria kind assay at lab;\nentity mislabeled kind doubt at lab;\n\
        caveat mislabeled consequence material;\nevidence memo from \"m\";\nevent flag reason kind doubt;\n\
        on flag reveal memo;\nfor doubt as $d routed by reason { on flag qualify memo with $dd; };\n";
    assert_eq!(
        refusal(source),
        "mislabeledd must name a declared caveat; did you mean mislabeled?"
    );
}

#[test]
fn malformed_declarations_and_effects_show_their_written_form() {
    assert!(refusal("decisions ship;\n").contains("decisions expects NAME limit CAPACITY"));
    assert!(refusal("readings tests from ci;\n")
        .contains("readings expects NAME from EVIDENCE limit CAPACITY"));
    assert!(refusal("state x;\n").contains("state declaration requires NAME = EXPRESSION"));
    assert!(refusal("define x;\n").contains("define expects NAME = EXPRESSION"));
    assert!(refusal("threshold t;\n").contains("threshold expects NAME = NUMBER"));
    assert!(refusal("clock tick;\n").contains("clock expects EVENT every STEP"));
    assert!(refusal("state label = \"ok\";\n").contains("state holds numbers only"));

    let commit_err =
        refusal("claim c;\ndecisions d limit 4;\nevent go;\non go commit d using 1;\n");
    assert!(commit_err.contains("invalid reactive effect: commit d using 1; its form is `commit SERIES because enough|budget|deadline"));

    let reopen_err = refusal("claim c;\ndecisions d limit 4;\nevent go;\non go reopen d;\n");
    assert!(reopen_err.contains("invalid reactive effect: reopen d; its form is `reopen SERIES because EVIDENCE|latest(STREAM)|caveated(STATE, CAVEAT)`"));

    let withdraw_err = refusal("claim c;\nevidence e from \"e\";\nevent go;\non go withdraw e;\n");
    assert!(withdraw_err.contains("invalid reactive effect: withdraw e; its form is `withdraw EVIDENCE|latest(STREAM)|reading(STREAM, N)|every NAME because EVIDENCE`"));

    let qualify_err = refusal("claim c;\nevidence e from \"e\";\ncaveat old consequence material;\nevent go;\non go qualify e old;\n");
    assert!(qualify_err.contains("invalid reactive effect: qualify e old; its form is `qualify EVIDENCE|latest(STREAM)|reading(STREAM, N)|occurrence(E, N) with CAVEAT [after SECONDS]`"));

    let resolve_err = refusal("claim c;\ndecisions d limit 4;\nevent go;\non go resolve d = 1;\n");
    assert!(resolve_err.contains("invalid reactive effect: resolve d = 1; its form is `resolve SERIES = VALUE because EVIDENCE|latest(STREAM) [materialized CAVEAT, ...]`"));

    // Positionally gated verbs (`hold`, `release`, `reinstate`, `resolve`, `unset`)
    // show their written form rather than suggesting themselves as typos.
    let hold_err = refusal("claim c;\ndecisions d limit 4;\nevent go;\non go hold d;\n");
    assert!(
        hold_err.contains("invalid reactive effect: hold d; its form is `hold SERIES because"),
        "{hold_err}"
    );
    assert!(!hold_err.contains("did you mean hold?"), "{hold_err}");

    let guarded_hold_err = refusal(
        "claim c;\ndecisions d limit 4;\nstate x = 1;\nevent go;\non go when x > 0 hold d;\n",
    );
    assert!(
        guarded_hold_err
            .contains("invalid reactive effect: hold d; its form is `hold SERIES because"),
        "{guarded_hold_err}"
    );

    let reinstate_err =
        refusal("claim c;\nevidence e from \"e\";\nevent go;\non go reinstate e;\n");
    assert!(
        reinstate_err.contains(
            "invalid reactive effect: reinstate e; its form is `reinstate EVIDENCE because EVIDENCE`"
        ),
        "{reinstate_err}"
    );

    let release_err = refusal("claim c;\ndecisions d limit 4;\nevent go;\non go release d;\n");
    assert!(
        release_err
            .contains("invalid reactive effect: release d; its form is `release SERIES because"),
        "{release_err}"
    );

    let bare_resolve_err = refusal("claim c;\ndecisions d limit 4;\nevent go;\non go resolve d;\n");
    assert!(
        bare_resolve_err
            .contains("invalid reactive effect: resolve d; its form is `resolve SERIES = VALUE"),
        "{bare_resolve_err}"
    );

    let typo_verb = refusal("claim c;\ndecisions d limit 4;\nevent go;\non go reopn d;\n");
    assert!(typo_verb.contains("did you mean reopen?"));

    let guarded_typo_verb = refusal(
        "claim c;\ndecisions d limit 4;\nstate x = 1;\nevent go;\non go when x > 0 reopn d;\n",
    );
    assert!(guarded_typo_verb.contains("did you mean reopen?"));

    // Guard variables, predicates and parenthesized expressions near effect verb
    // names must not trigger false verb suggestions.
    let guard_sets = refusal("claim c;\nstate sets = 1;\nevent go;\non go when sets > 0 foo;\n");
    assert!(!guard_sets.contains("did you mean set?"), "{guard_sets}");
    assert!(
        guard_sets.contains("caveat-lang lookup effects"),
        "{guard_sets}"
    );

    let guard_calls = refusal("claim c;\nstate calls = 1;\nevent go;\non go when calls > 0;\n");
    assert!(!guard_calls.contains("did you mean call?"), "{guard_calls}");

    let guard_reopened_spaced =
        refusal("claim c;\ndecisions d limit 4;\nevent go;\non go when reopened (d) xyzzy;\n");
    assert!(
        !guard_reopened_spaced.contains("did you mean reopen?"),
        "{guard_reopened_spaced}"
    );
    assert!(
        guard_reopened_spaced.contains("caveat-lang lookup effects"),
        "{guard_reopened_spaced}"
    );

    let guard_compound_pred = refusal(
        "claim c;\ndecisions d limit 4;\nstate a = 1;\nevent go;\non go when a and resolved (d) reopn d;\n",
    );
    assert!(
        guard_compound_pred.contains("did you mean reopen?"),
        "{guard_compound_pred}"
    );

    let guard_parens =
        refusal("claim c;\nstate calls = 1;\nevent go;\non go when ( calls ) xyzzy;\n");
    assert!(
        !guard_parens.contains("did you mean call?"),
        "{guard_parens}"
    );

    let guard_bare_var = refusal(
        "claim c;\ndecisions d limit 4;\nstate calls = 1;\nevent go;\non go when calls reopn d;\n",
    );
    assert!(
        guard_bare_var.contains("did you mean reopen?"),
        "{guard_bare_var}"
    );

    // Arguments after a misspelled or unknown verb must never steal the suggestion.
    let arg_hold_after_reopn = refusal(
        "claim c;\ndecisions hold limit 4;\nstate x = 1;\nevent go;\non go when x > 0 reopn hold;\n",
    );
    assert!(
        arg_hold_after_reopn.contains("did you mean reopen?"),
        "{arg_hold_after_reopn}"
    );
    assert!(
        !arg_hold_after_reopn.contains("invalid reactive effect: hold"),
        "{arg_hold_after_reopn}"
    );

    let arg_calls_after_bad_verb = refusal(
        "claim c;\nstate x = 1;\nstate calls = 0;\nevent go;\non go when x > 0 xyzzy calls;\n",
    );
    assert!(
        !arg_calls_after_bad_verb.contains("did you mean call?"),
        "{arg_calls_after_bad_verb}"
    );
    assert!(
        arg_calls_after_bad_verb.contains("caveat-lang lookup effects"),
        "{arg_calls_after_bad_verb}"
    );

    // `emit` is a recognized effect verb for typos and malformed forms.
    let emit_typo = refusal("claim c;\nevent go;\non go emt cue1;\n");
    assert!(emit_typo.contains("did you mean emit?"), "{emit_typo}");

    // Structural keywords must not be suggested as unknown identifier corrections,
    // and typed identifier errors must not suggest symbols of the wrong kind.
    for (bad, forbidden) in [("sat", "set"), ("evnt", "event"), ("stat", "state")] {
        let err = refusal(&format!(
            "claim ok;\nstate val = 0;\nevent go;\non go set val = {bad};\n"
        ));
        assert!(
            !err.contains(&format!("did you mean {forbidden}?")),
            "{bad} -> {err}"
        );
    }

    let claim_for_num =
        refusal("claim rate;\nstate count = 0;\nevent go;\non go set count = rat;\n");
    assert!(
        !claim_for_num.contains("did you mean rate?"),
        "{claim_for_num}"
    );

    let ev_for_caveat = refusal(
        "claim ok;\nevidence flag from \"f\";\ncaveat stale consequence material;\nevent go;\non go reveal flag;\non go qualify flag with flg;\n",
    );
    assert!(
        !ev_for_caveat.contains("did you mean flag?"),
        "{ev_for_caveat}"
    );

    let event_for_state =
        refusal("claim ok;\nstate count = 0;\nevent bump;\non bump set bum = 1;\n");
    assert!(
        !event_for_state.contains("did you mean bump?"),
        "{event_for_state}"
    );

    // Valid user-declared state names that happen to match non-reserved words
    // are still suggested when misspelled.
    let state_named_from =
        refusal("claim ok;\nstate from = 0;\nevent go;\non go set from = frm;\n");
    assert!(
        state_named_from.contains("did you mean from?"),
        "{state_named_from}"
    );

    // Two-letter unrecognized statement words must not suggest `fn` or `on`.
    let short_unparsed = refusal("in x;\n");
    assert!(
        !short_unparsed.contains("did you mean fn?"),
        "{short_unparsed}"
    );

    let bad_verb = refusal("claim c;\ndecisions d limit 4;\nevent go;\non go xyzzy d;\n");
    assert!(bad_verb.contains("caveat-lang lookup effects"));

    let reason_err = refusal("claim c;\nevidence e from \"e\";\ndecisions d limit 4;\nevent go;\non go commit d because citing qualified(1, e);\n");
    assert!(
        reason_err.contains("unknown commit reason citing; expected enough, budget or deadline")
    );
}

#[test]
fn unknown_functions_suggest_builtin_aliases_typos_and_lookup() {
    let alias_err = refusal("claim c;\nevidence e from \"e\";\nreadings r from e limit 4;\nstate n = 0;\nevent go;\non go set n = count(r);\n");
    assert_eq!(
        alias_err,
        "unknown source function count (line 6, column 15); did you mean history_count?"
    );

    let pred_alias = refusal("claim c;\ndecisions d limit 4;\nstate n = 0;\nevent go;\non go set n = if(is_committed(d), 1, 0);\n");
    assert_eq!(
        pred_alias,
        "unknown source function is_committed (line 5, column 18); did you mean committed?"
    );

    let typo_builtin = refusal("claim c;\nevidence e from \"e\";\nreadings r from e limit 4;\nstate n = 0;\nevent go;\non go set n = history_cont(r);\n");
    assert_eq!(
        typo_builtin,
        "unknown source function history_cont (line 6, column 15); did you mean history_count?"
    );

    let unknown_builtin =
        refusal("claim c;\nstate n = 0;\nevent go;\non go set n = frobnicate(1);\n");
    assert_eq!(
        unknown_builtin,
        "unknown source function frobnicate (line 4, column 15); run `caveat-lang lookup functions` to list built-ins"
    );

    let bad_arity_builtin = refusal("claim c;\nevidence e from \"e\";\ndecisions d limit 4;\nstate n = 0;\nevent go;\non go set n = grounds_of();\n");
    assert!(bad_arity_builtin.starts_with("unknown source function grounds_of"));
    assert!(bad_arity_builtin.contains("grounds_of is a built-in"));

    // Unknown function calls must suggest declared `fn` functions, never keywords or claims.
    let fn_typo =
        refusal("claim c;\nstate n = 0;\nfn foo(a) = a + 1;\nevent go;\non go set n = fop(1);\n");
    assert!(fn_typo.contains("did you mean foo?"), "{fn_typo}");

    let claim_collision = refusal("claim foo;\nstate n = 0;\nevent go;\non go set n = fop(1);\n");
    assert!(
        !claim_collision.contains("did you mean foo?"),
        "{claim_collision}"
    );
    assert!(
        claim_collision.contains("caveat-lang lookup functions"),
        "{claim_collision}"
    );

    let keyword_collision = refusal("claim c;\nstate n = 0;\nevent go;\non go set n = sat(1);\n");
    assert!(
        !keyword_collision.contains("did you mean set?"),
        "{keyword_collision}"
    );
    assert!(
        keyword_collision.contains("caveat-lang lookup functions"),
        "{keyword_collision}"
    );

    // Non-declaration uses of `fn` (such as `evidence fn from "x"` or `fn + foo`)
    // must never populate declared_functions or suggest keywords as functions.
    let fn_evidence_from = refusal(
        "claim c;\nevidence fn from \"x\";\nstate n = 0;\nevent go;\non go set n = frm(1);\n",
    );
    assert!(
        !fn_evidence_from.contains("did you mean from?"),
        "{fn_evidence_from}"
    );
    assert!(
        fn_evidence_from.contains("caveat-lang lookup functions"),
        "{fn_evidence_from}"
    );

    let fn_state_expr = refusal(
        "claim c;\nstate fn = 0;\nstate foo = 0;\nevent go;\non go set foo = fn + foo;\non go set foo = fop(1);\n",
    );
    assert!(
        !fn_state_expr.contains("did you mean foo?"),
        "{fn_state_expr}"
    );

    // Multiline `fn NAME\n(x)` declarations are still recognized for function typo hints.
    let fn_multiline = refusal(
        "claim c;\nfn calc\n(x) = x + 1;\nstate n = 0;\nevent go;\non go set n = cal(1);\n",
    );
    assert!(
        fn_multiline.contains("did you mean calc?"),
        "{fn_multiline}"
    );

    // Short 2-letter unknown function names must not fuzzy-match `if` or `all`.
    let short_of = refusal("claim c;\nstate n = 0;\nevent go;\non go set n = of(1);\n");
    assert!(!short_of.contains("did you mean if?"), "{short_of}");
    assert!(
        short_of.contains("caveat-lang lookup functions"),
        "{short_of}"
    );
}
