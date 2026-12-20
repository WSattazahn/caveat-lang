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
