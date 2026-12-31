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
}
