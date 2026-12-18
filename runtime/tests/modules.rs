//! Draft 0.5 module linking.

use caveat_runtime::link::{self, BundlePart};
use caveat_runtime::reactive::{BindingValue, ParameterDomain, ReactiveSession};
use caveat_runtime::{eval, parser, Attention, Consequence, NodeKind};

fn part(name: &str, source: &str) -> BundlePart {
    BundlePart {
        name: name.into(),
        source: source.into(),
    }
}

fn bundle(parts: &[(&str, &str)]) -> String {
    let parts: Vec<BundlePart> = parts
        .iter()
        .map(|(name, source)| part(name, source))
        .collect();
    link::bundle(&parts)
}

fn linked(parts: &[(&str, &str)]) -> String {
    link::link(&bundle(parts)).expect("bundle should link")
}

fn error(parts: &[(&str, &str)]) -> String {
    link::link(&bundle(parts)).expect_err("bundle should be rejected")
}

fn evaluate(source: &str) -> eval::Evaluation {
    eval::evaluate(&parser::parse(source).expect("linked source should parse"))
        .expect("linked program should evaluate")
}

const WEATHER: &str = "module weather;\n\
     claim low_visibility;\n\
     evidence fog_bank from \"lookout report\";\n\
     caveat fog_refraction consequence material;\n\
     fog_bank supports low_visibility;\n";

#[test]
fn a_source_without_a_bundle_marker_is_unchanged() {
    let single = "budget 2; claim mist; caveat drift consequence low; examine drift cost 1;";
    assert_eq!(link::link(single).expect("plain source links"), single);
    let parts = link::split_bundle(single).expect("plain source splits");
    assert_eq!(parts.len(), 1);
    assert_eq!(parts[0].source, single);
    assert!(parts[0].name.is_empty());
}

#[test]
fn bundle_headers_round_trip_exactly() {
    let text = bundle(&[("weather", WEATHER), ("main", "use weather;\n")]);
    assert!(text.starts_with(link::BUNDLE_MARKER));
    let parts = link::split_bundle(&text).expect("bundle splits");
    assert_eq!(parts.len(), 2);
    assert_eq!(parts[0].name, "weather");
    assert_eq!(parts[0].source, WEATHER);
    assert_eq!(parts[1].source, "use weather;\n");
    // Splitting is byte-exact, so rebuilding reproduces the bundle.
    assert_eq!(link::bundle(&parts), text);
}

#[test]
fn a_module_declaration_becomes_a_flat_name_the_program_can_reach() {
    let source = linked(&[
        ("weather", WEATHER),
        (
            "main",
            "use weather;\nbudget 4;\nexamine weather::fog_refraction cost 2;\n",
        ),
    ]);
    assert!(
        !source.contains("module weather") && !source.contains("use weather"),
        "link-time statements must not reach the evaluator: {source}"
    );
    assert!(
        source.contains("claim weather__low_visibility;"),
        "{source}"
    );
    assert!(
        source.contains("weather__fog_bank supports weather__low_visibility;"),
        "{source}"
    );
    assert!(
        source.contains("examine weather__fog_refraction cost 2;"),
        "{source}"
    );

    let evaluation = evaluate(&source);
    let caveat = evaluation.symbols["weather__fog_refraction"];
    assert!(
        matches!(
            evaluation.graph.nodes[&caveat],
            NodeKind::Caveat {
                consequence: Consequence::Material,
                attention: Attention::Examined,
                ..
            }
        ),
        "{:?}",
        evaluation.graph.nodes[&caveat]
    );
    let ledger = evaluation.resources.expect("budget is recorded");
    assert_eq!(ledger.spent, 2);
}

#[test]
fn importing_does_not_observe_or_examine() {
    // The program imports the module and does nothing else.
    let source = linked(&[("weather", WEATHER), ("main", "use weather;\nbudget 4;\n")]);
    let evaluation = evaluate(&source);
    let caveat = evaluation.symbols["weather__fog_refraction"];
    assert!(
        !matches!(
            evaluation.graph.nodes[&caveat],
            NodeKind::Caveat {
                attention: Attention::Examined,
                ..
            }
        ),
        "use must not examine an imported caveat: {:?}",
        evaluation.graph.nodes[&caveat]
    );
    let ledger = evaluation.resources.expect("budget is recorded");
    assert_eq!(ledger.spent, 0, "importing spends no attention");
}

#[test]
fn a_module_reached_by_two_paths_is_linked_once() {
    let source = linked(&[
        ("base", "module base;\nclaim shared;\n"),
        (
            "left",
            "module left;\nuse base;\nevidence port from \"port watch\";\nport supports base::shared;\n",
        ),
        (
            "right",
            "module right;\nuse base;\nevidence starboard from \"starboard watch\";\nstarboard supports base::shared;\n",
        ),
        ("main", "use left;\nuse right;\nbudget 1;\n"),
    ]);
    assert_eq!(
        source.matches("claim base__shared;").count(),
        1,
        "a diamond import must not duplicate the declaration: {source}"
    );

    let evaluation = evaluate(&source);
    let shared = evaluation.symbols["base__shared"];
    let supporting = evaluation
        .graph
        .edges
        .iter()
        .filter(|edge| edge.to == shared)
        .count();
    assert_eq!(
        supporting, 2,
        "both modules must support the same node, not one each"
    );
}

#[test]
fn quoted_text_and_comments_are_not_rewritten() {
    let source = linked(&[
        ("weather", WEATHER),
        (
            "main",
            "use weather;\n\
             # weather::fog_refraction is named in this comment\n\
             claim note;\n\
             evidence log from \"see weather::fog_refraction in the log\";\n\
             log supports note;\n",
        ),
    ]);
    assert!(
        source.contains("\"see weather::fog_refraction in the log\""),
        "string contents must survive linking: {source}"
    );
    assert!(
        source.contains("# weather::fog_refraction is named in this comment"),
        "comments must survive linking: {source}"
    );
    // The program's own names stay bare.
    assert!(source.contains("claim note;"), "{source}");
    evaluate(&source);
}

#[test]
fn a_module_may_not_execute() {
    for (statement, expected) in [
        ("budget 3;", "attention is spent by the program"),
        ("examine fog_refraction cost 1;", "an examination"),
        ("defer fog_refraction;", "an attention statement"),
        ("commit hold because enough;", "a commitment"),
    ] {
        let module = format!("{WEATHER}{statement}\n");
        let message = error(&[("weather", &module), ("main", "use weather;\n")]);
        assert!(
            message.contains(expected),
            "{statement} should be rejected with {expected}, got: {message}"
        );
    }
}

#[test]
fn unresolvable_and_unauthorised_names_are_rejected_before_execution() {
    let cases: Vec<(Vec<(&str, &str)>, &str)> = vec![
        (
            vec![("main", "use missing;\n")],
            "imports a module that is not in the bundle: missing",
        ),
        (
            vec![
                ("weather", WEATHER),
                ("main", "claim here;\nevidence e from \"s\";\ne supports weather::low_visibility;\n"),
            ],
            "without `use weather;`",
        ),
        (
            vec![
                ("weather", WEATHER),
                ("main", "use weather;\nclaim here;\nevidence e from \"s\";\ne supports weather::absent;\n"),
            ],
            "module weather does not declare absent",
        ),
        (
            vec![
                ("a", "module a;\nuse b;\nclaim from_a;\n"),
                ("b", "module b;\nuse a;\nclaim from_b;\n"),
                ("main", "use a;\n"),
            ],
            "import cycle",
        ),
        (
            vec![
                ("weather", "module weather;\nclaim low__visibility;\n"),
                ("main", "use weather;\n"),
            ],
            "reserved for linked names",
        ),
        (
            vec![
                ("weather", WEATHER),
                ("main", "module main;\nclaim here;\n"),
            ],
            "is the program and must not declare a module",
        ),
    ];
    for (parts, expected) in cases {
        let message = error(&parts);
        assert!(
            message.contains(expected),
            "expected {expected}, got: {message}"
        );
    }
}

#[test]
fn a_bundle_header_must_match_the_text_that_follows() {
    let text = format!(
        "{}\n#module weather 9999\nmodule weather;\n",
        link::BUNDLE_MARKER
    );
    let message = link::split_bundle(&text).expect_err("a short part must be rejected");
    assert!(message.contains("declares 9999 bytes"), "{message}");

    let duplicate = format!(
        "{}\n#module weather 16\nmodule weather;\n#module weather 16\nmodule weather;\n",
        link::BUNDLE_MARKER
    );
    let message = link::split_bundle(&duplicate).expect_err("duplicates must be rejected");
    assert!(message.contains("duplicate module in bundle"), "{message}");
}

#[test]
fn a_malformed_part_is_named_with_the_line_the_author_wrote() {
    // Linking parses each part on its own, so the line number is already the
    // one in that file rather than one in the concatenated output.
    let message = link::link(&bundle(&[
        ("weather", WEATHER),
        (
            "main",
            "use weather;
claim ok;
this is not a statement;
",
        ),
    ]))
    .expect_err("a malformed program must be rejected");
    assert!(
        message.contains("the program main") && message.contains("line 3"),
        "expected the program and line 3, got: {message}"
    );

    let message = link::link(&bundle(&[
        (
            "weather",
            &format!(
                "{WEATHER}also not a statement;
"
            ),
        ),
        (
            "main",
            "use weather;
",
        ),
    ]))
    .expect_err("a malformed module must be rejected");
    assert!(
        message.contains("module weather") && message.contains("line 6"),
        "expected module weather and line 6, got: {message}"
    );
}

#[test]
fn the_prelude_links_as_an_ordinary_module() {
    // spec/caveat-0.5-draft.md section 1: the standard library stops being a
    // special case in reactive.rs and becomes a module like any other.
    let prelude = format!("module prelude;\n{}", include_str!("../prelude.cav"));
    let source = linked(&[
        ("prelude", &prelude),
        (
            "main",
            "use prelude;\nfn headroom(metres) = prelude::clamp(metres / 400, 0, 1);\n",
        ),
    ]);
    assert!(
        source.contains("fn prelude__clamp(value, lower, upper)"),
        "prelude functions are namespaced: {source}"
    );
    assert!(
        source.contains("prelude__min(prelude__max(value, lower), upper)"),
        "a module's internal calls resolve to its own names: {source}"
    );
    assert!(
        source.contains("fn headroom(metres) = prelude__clamp(metres / 400, 0, 1);"),
        "the program's call is rewritten, its own name is not: {source}"
    );
    // The comments in prelude.cav survive, and `text(...)`/`floor(...)` are
    // runtime primitives, not module names, so they must stay bare.
    assert!(
        source.contains("fn prelude__number_text(value) = text(round(value));"),
        "{source}"
    );

    // And it still runs: the linked functions evaluate through the ordinary
    // reactive session, with no prelude-specific handling.
    let program = parser::parse(&source).expect("linked prelude should parse");
    assert!(
        program.statements.len() > 10,
        "expected the whole library plus the program"
    );
}

const DISCOVERY: &str = "module discovery;\n\
     claim mushroom_discovered;\n\
     evidence first_mushroom from \"first authored absorption\";\n\
     caveat single_absorption consequence material;\n\
     single_absorption qualifies first_mushroom;\n";

const GLOW_PROGRAM: &str = "use discovery;\n\
     state learned = 0 min 0 max 1;\n\
     event absorb;\n\
     proc learn() {\n\
       reveal discovery::first_mushroom supports discovery::mushroom_discovered;\n\
       set learned = qualified(1, discovery::first_mushroom);\n\
     };\n\
     on absorb when not observed(discovery::first_mushroom) call learn();\n\
     bind ability.learned = learned == 1;\n";

#[test]
fn a_multi_module_bundle_runs_as_one_program_with_one_graph() {
    let text = bundle(&[("discovery", DISCOVERY), ("main", GLOW_PROGRAM)]);
    let mut session =
        caveat_runtime::reactive::ReactiveSession::from_source(&text).expect("bundle runs");

    let before = session.snapshot();
    assert_eq!(
        before.bindings["ability"]["learned"],
        BindingValue::Bool(false)
    );

    session.dispatch_json("absorb", "{}").expect("absorb");
    let after = session.snapshot();
    assert_eq!(
        after.bindings["ability"]["learned"],
        BindingValue::Bool(true),
        "the program's rule fired on the module's evidence"
    );

    // Re-absorbing is still guarded by the imported evidence being observed.
    session
        .dispatch_json("absorb", "{}")
        .expect("second absorb");
    assert_eq!(
        session.snapshot().bindings["ability"]["learned"],
        BindingValue::Bool(true)
    );
}

#[test]
fn a_bundle_is_identified_by_its_own_bytes_not_by_the_linked_output() {
    // spec/caveat-0.5-draft.md section 5: the bundle is the artifact, so saves
    // and byte-pinned receipts keep referring to what the author shipped.
    let text = bundle(&[("discovery", DISCOVERY), ("main", GLOW_PROGRAM)]);
    let from_bundle = caveat_runtime::reactive::ReactiveSession::from_source(&text)
        .expect("bundle runs")
        .snapshot()
        .source_id;
    let again = caveat_runtime::reactive::ReactiveSession::from_source(&text)
        .expect("bundle runs")
        .snapshot()
        .source_id;
    assert_eq!(from_bundle, again, "identity is stable for the same bundle");

    let linked_text = link::link(&text).expect("bundle links");
    let from_linked = caveat_runtime::reactive::ReactiveSession::from_source(&linked_text)
        .expect("linked source runs")
        .snapshot()
        .source_id;
    assert_ne!(
        from_bundle, from_linked,
        "identity must follow the bundle, not the linker's output"
    );
}

// ---- loading from disk ----

use caveat_runtime::link::disk;
use std::path::{Path, PathBuf};

/// Fixtures live under the gitignored target directory, keyed by process, so
/// concurrent test binaries cannot sweep each other's files.
fn fixture_root(test: &str) -> PathBuf {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("target/module-fixtures")
        .join(format!("{}-{test}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).expect("fixture directory");
    root
}

fn write(root: &Path, name: &str, contents: &str) -> PathBuf {
    let path = root.join(name);
    std::fs::write(&path, contents).expect("fixture file");
    path
}

fn repo(relative: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join(relative)
}

#[test]
fn an_on_disk_program_loads_links_and_runs_its_modules() {
    let entry = repo("examples/modules/crossing.cav");
    let text = disk::load(&entry).expect("crossing loads");
    let parts = link::split_bundle(&text).expect("bundle splits");
    assert_eq!(
        parts
            .iter()
            .map(|part| part.name.as_str())
            .collect::<Vec<_>>(),
        vec!["weather", "crossing"],
        "modules come first, the program last"
    );

    let source = link::link(&text).expect("crossing links");
    let evaluation = evaluate(&source);

    // The commitment retains an imported caveat, and attention came out of the
    // program's single budget.
    let ledger = evaluation.resources.clone().expect("budget is recorded");
    assert_eq!((ledger.spent, ledger.initial, ledger.remaining), (2, 6, 4));
    assert!(
        evaluation.symbols.contains_key("enter_channel"),
        "the program's own names stay bare: {:?}",
        evaluation.symbols.keys().collect::<Vec<_>>()
    );

    // Imported evidence keeps the module's provenance, not the importer's.
    let forecast = evaluation.symbols["weather__dawn_forecast"];
    match &evaluation.graph.nodes[&forecast] {
        NodeKind::Evidence { source, .. } => {
            assert_eq!(source, "harbour forecast issued 05:00")
        }
        other => panic!("expected evidence, got {other:?}"),
    }

    // `display` in a module follows its symbol.
    assert_eq!(
        evaluation.display["weather__forecast_age"],
        "The forecast is over an hour old."
    );

    // Examining in the program is what made the imported caveat examined.
    let aged = evaluation.symbols["weather__forecast_age"];
    assert!(
        matches!(
            evaluation.graph.nodes[&aged],
            NodeKind::Caveat {
                attention: Attention::Examined,
                ..
            }
        ),
        "{:?}",
        evaluation.graph.nodes[&aged]
    );
    // The module's other caveat was never paid for.
    let refraction = evaluation.symbols["weather__refraction"];
    assert!(
        !matches!(
            evaluation.graph.nodes[&refraction],
            NodeKind::Caveat {
                attention: Attention::Examined,
                ..
            }
        ),
        "an unexamined imported caveat must stay unexamined"
    );
}

#[test]
fn a_program_without_imports_is_loaded_byte_for_byte() {
    // Vessel pins the sha256 of this file, so loading must not touch it.
    let entry = repo("examples/slime_glow_ability.cav");
    let loaded = disk::load(&entry).expect("single-file program loads");
    let raw = std::fs::read_to_string(&entry).expect("fixture reads");
    assert_eq!(
        loaded, raw,
        "a program with no imports is returned unchanged"
    );
    assert!(!loaded.starts_with(link::BUNDLE_MARKER));
}

#[test]
fn a_use_cannot_name_a_path() {
    let root = fixture_root("escape");
    for name in ["../secret", "sub/secret", "C:/secret", ".."] {
        let entry = write(&root, "main.cav", &format!("use {name};\nclaim here;\n"));
        let message = disk::load(&entry).expect_err("a path must be rejected");
        assert!(
            message.contains("is not a module name"),
            "{name} should be rejected as a name, got: {message}"
        );
    }
}

#[test]
fn a_missing_or_mislabelled_module_file_is_named_in_the_error() {
    let root = fixture_root("resolution");

    let entry = write(&root, "main.cav", "use weather;\nclaim here;\n");
    let message = disk::load(&entry).expect_err("a missing module must be reported");
    assert!(message.contains("cannot read"), "{message}");
    assert!(message.contains("weather.cav"), "{message}");

    write(&root, "weather.cav", "module climate;\nclaim fog;\n");
    let message = disk::load(&entry).expect_err("a mismatched name must be reported");
    assert!(
        message.contains("declares `module climate;` but is imported as weather"),
        "{message}"
    );

    write(&root, "weather.cav", "claim fog;\n");
    let message = disk::load(&entry).expect_err("a missing module header must be reported");
    assert!(
        message.contains("must begin with `module weather;`"),
        "{message}"
    );
}

#[test]
fn imports_are_followed_through_modules() {
    let root = fixture_root("transitive");
    write(&root, "base.cav", "module base;\nclaim shared;\n");
    write(
        &root,
        "middle.cav",
        "module middle;\nuse base;\nevidence relay from \"relay\";\nrelay supports base::shared;\n",
    );
    let entry = write(&root, "main.cav", "use middle;\nbudget 1;\n");

    let text = disk::load(&entry).expect("transitive load");
    let parts = link::split_bundle(&text).expect("splits");
    let names: Vec<&str> = parts.iter().map(|part| part.name.as_str()).collect();
    assert!(
        names.contains(&"base"),
        "a module reached only through another module must still be loaded: {names:?}"
    );

    let evaluation = evaluate(&link::link(&text).expect("links"));
    assert!(evaluation.symbols.contains_key("base__shared"));
}

#[test]
fn a_comment_in_a_use_or_module_statement_is_whitespace() {
    // Comments count as whitespace (spec/caveat-text-0.1.md). The linker read
    // `use` and `module` with their comments left in, so it did not see the
    // first import: "the program main names annex::wet without `use annex;`".
    let annex = "module annex;\nclaim wet;\n";
    let program = "evidence gauge from \"rain gauge\";\ngauge supports annex::wet;\n";
    for (module, header) in [
        (annex, "use # the annex module\n    annex;\n"),
        (annex, "use annex // for wet\n;\n"),
        (annex, "use#annex\n    annex;\n"),
        (
            "module # the annex\n    annex;\nclaim wet;\n",
            "use annex;\n",
        ),
    ] {
        let program = format!("{header}{program}");
        let source = linked(&[("annex", module), ("main", &program)]);
        let evaluation = evaluate(&source);
        assert!(evaluation.symbols.contains_key("annex__wet"), "{source}");
    }
    // Loaded from disk, the commented `use` reaches annex.cav.
    let root = fixture_root("commented-use");
    write(&root, "annex.cav", annex);
    let entry = write(
        &root,
        "main.cav",
        &format!("use # the annex module\n    annex;\n{program}"),
    );
    let text = disk::load(&entry).expect("the program loads");
    let parts = link::split_bundle(&text).expect("bundle splits");
    assert_eq!(
        parts
            .iter()
            .map(|part| part.name.as_str())
            .collect::<Vec<_>>(),
        ["annex", "main"]
    );
    let evaluation = evaluate(&link::link(&text).expect("links"));
    assert!(evaluation.symbols.contains_key("annex__wet"));
}

#[test]
fn a_part_s_last_statement_without_its_semicolon_ends_before_the_next_part() {
    // The loader reads a last statement without its `;`
    // (spec/caveat-text-0.1.md). In a bundle, a module's last statement is
    // followed by the next part's `origin` line, and ran into it: "cannot
    // parse statement: entity annex__east kind annex__plot at
    // annex__shed\norigin main". Its kind, a type tag, was also rewritten as
    // the module's own `plot`.
    let annex = "module annex;\nclaim plot;\nplace shed kind shed;\nentity east kind plot at shed";
    for end in ["", "\n", " # the last; no `;`\n", "\n// the end"] {
        let module = format!("{annex}{end}");
        let program = "use annex;\nevent read target kind plot;\n";
        let source = linked(&[("annex", &module), ("main", program)]);
        assert!(
            source.contains("entity annex__east kind plot at annex__shed;"),
            "{source}"
        );
        assert!(source.contains("\norigin main;\n"), "{source}");
        let snapshot =
            ReactiveSession::from_source(&bundle(&[("annex", &module), ("main", program)]))
                .unwrap_or_else(|error| panic!("{error}\n{source}"))
                .snapshot();
        let read = snapshot
            .events
            .iter()
            .find(|event| event.name == "read")
            .expect("read is declared");
        let ParameterDomain::Entity { members, .. } = &read.parameters[0].domain else {
            panic!("target names a plot");
        };
        assert_eq!(members, &["annex__east"]);
    }

    // Unquoted provenance took the `origin` line into its text, silently:
    // the source became "field notes origin main", and what the program
    // declared was recorded as the module's.
    let source = linked(&[
        (
            "annex",
            "module annex;\nclaim dry;\nevidence log from field notes",
        ),
        (
            "main",
            "use annex;\nclaim wet;\nevidence gauge from \"rain gauge\";\n",
        ),
    ]);
    let evaluation = evaluate(&source);
    match &evaluation.graph.nodes[&evaluation.symbols["annex__log"]] {
        NodeKind::Evidence { source, .. } => assert_eq!(source, "field notes"),
        other => panic!("expected evidence, got {other:?}"),
    }
    for (symbol, part) in [("annex__log", "annex"), ("wet", "main"), ("gauge", "main")] {
        assert_eq!(
            evaluation.graph.origin(evaluation.symbols[symbol]),
            Some(part),
            "{symbol}"
        );
    }

    // `use` and `module` are read there too.
    let source = linked(&[
        ("annex", "module annex"),
        ("main", "claim here;\nuse annex"),
    ]);
    assert!(!source.contains("use annex"), "{source}");
    evaluate(&source);
}

#[test]
fn a_part_s_last_statement_after_an_empty_statement_is_read() {
    // The loader accepts empty statements (spec/caveat-text-0.1.md), and a
    // last statement without its `;` begins at its first word. The linker
    // began it at the empty statement's `;`, so it did not read the
    // statement: the module's `entity` kept no tag, and linked as `entity
    // annex__east kind annex__plot at annex__shed;`, which declares no plot
    // ("parameter target of event read: no entity is declared kind plot").
    let program = "use annex;\nevent read target kind plot;\n";
    for empty in [";", " ;\n", "\n# nothing\n;\n"] {
        let module = format!(
            "module annex;\nclaim plot;\nplace shed kind shed;{empty}entity east kind plot at shed"
        );
        let source = linked(&[("annex", &module), ("main", program)]);
        assert!(
            source.contains("entity annex__east kind plot at annex__shed;"),
            "{source}"
        );
        let snapshot =
            ReactiveSession::from_source(&bundle(&[("annex", &module), ("main", program)]))
                .unwrap_or_else(|error| panic!("{error}\n{source}"))
                .snapshot();
        let read = snapshot
            .events
            .iter()
            .find(|event| event.name == "read")
            .expect("read is declared");
        let ParameterDomain::Entity { members, .. } = &read.parameters[0].domain else {
            panic!("target names a plot");
        };
        assert_eq!(members, &["annex__east"]);
    }

    // A last `use` or `module` there is read too. The `use` was not: "the
    // program main names annex::wet without `use annex;`".
    for (module, program) in [
        (
            "module annex;\nclaim wet;\n",
            "evidence gauge from \"rain gauge\";\ngauge supports annex::wet;;\nuse annex",
        ),
        (";\nmodule annex", "claim here;;\nuse annex"),
    ] {
        let source = linked(&[("annex", module), ("main", program)]);
        assert!(!source.contains("use annex"), "{source}");
        assert!(!source.contains("module annex"), "{source}");
        evaluate(&source);
    }
}

#[test]
fn a_first_word_that_only_begins_with_for_hides_no_statement_from_the_linker() {
    // `for{ supports plot;` is a relation about an evidence named `for{`, not
    // a block. The linker read everything after its `{` as a block's body, so
    // it did not read the statements there: the module's kinds, type tags,
    // were rewritten as its own names, `kind annex__shed` and `kind
    // annex__plot` ("parameter target of event read: no entity is declared
    // kind plot"), and a `use` there was not an import.
    let module = "module annex;\nclaim plot;\nevidence for{ from log;\nfor{ supports plot;\n\
                  place shed kind shed;\nentity east kind plot at shed;\n";
    let program = "use annex;\nevent read target kind plot;\n";
    let source = linked(&[("annex", module), ("main", program)]);
    assert!(
        source.contains(
            "place annex__shed kind shed;\nentity annex__east kind plot at annex__shed;\n"
        ),
        "{source}"
    );
    let snapshot = ReactiveSession::from_source(&bundle(&[("annex", module), ("main", program)]))
        .unwrap_or_else(|error| panic!("{error}\n{source}"))
        .snapshot();
    let read = snapshot
        .events
        .iter()
        .find(|event| event.name == "read")
        .expect("read is declared");
    let ParameterDomain::Entity { members, .. } = &read.parameters[0].domain else {
        panic!("target names a plot");
    };
    assert_eq!(members, &["annex__east"]);

    // The `use` was not read: "the program main names annex::wet without
    // `use annex;`".
    let program = "claim c;\nevidence for{ from log;\nfor{ supports c;\nuse annex;\n\
                   evidence gauge from \"rain gauge\";\ngauge supports annex::wet;\n";
    let source = linked(&[("annex", "module annex;\nclaim wet;\n"), ("main", program)]);
    assert!(!source.contains("use annex"), "{source}");
    assert!(evaluate(&source).symbols.contains_key("annex__wet"));
}

#[test]
fn a_module_may_not_shadow_a_parameter_with_a_declaration() {
    // The rewriter is lexical, so a declared name that is also a parameter
    // would be rewritten inside the body and break the parameter reference.
    let module = "module scale;\n\
         claim value;\n\
         fn double(value) = value + value;\n";
    let message = error(&[("scale", module), ("main", "use scale;\nbudget 1;\n")]);
    assert!(
        message.contains("value"),
        "a declaration shadowing a parameter must be rejected, got: {message}"
    );
}

// ---- reactive declarations in modules (draft 0.5 section 8) ----

const GLOW_MODULE: &str = "module glow;\n\
     claim mushroom_discovered;\n\
     evidence first_mushroom from \"first authored absorption\";\n\
     caveat single_absorption consequence material;\n\
     single_absorption qualifies first_mushroom;\n\
     state learned = 0 min 0 max 1;\n\
     event absorb;\n\
     proc learn() {\n\
       reveal first_mushroom supports mushroom_discovered;\n\
       set learned = qualified(1, first_mushroom);\n\
     };\n\
     on absorb when not observed(first_mushroom) call learn();\n\
     bind ability.learned = learned == 1;\n\
     bind ability.text = \"Not discovered\";\n\
     bind ability.text = \"Mushroom absorbed\" when learned == 1;\n";

#[test]
fn a_module_may_own_state_events_rules_and_bindings() {
    let text = bundle(&[
        ("glow", GLOW_MODULE),
        (
            "main",
            "use glow;\n\
             state escaped = 0 min 0 max 1;\n\
             event escape;\n\
             on escape set escaped = 1;\n\
             bind objective.complete = escaped == 1;\n",
        ),
    ]);
    let mut session =
        caveat_runtime::reactive::ReactiveSession::from_source(&text).expect("bundle runs");

    let before = session.snapshot();
    assert_eq!(
        before.bindings["ability"]["learned"],
        BindingValue::Bool(false)
    );
    assert_eq!(
        before.bindings["ability"]["text"],
        BindingValue::Text("Not discovered".into())
    );

    // The host dispatches the module's event by its linked name.
    session.dispatch_json("glow__absorb", "{}").expect("absorb");
    let after = session.snapshot();
    assert_eq!(
        after.bindings["ability"]["learned"],
        BindingValue::Bool(true)
    );
    assert_eq!(
        after.bindings["ability"]["text"],
        BindingValue::Text("Mushroom absorbed".into()),
        "the cascade inside one module still resolves in source order"
    );

    // The program's own event and binding are untouched by the module.
    assert_eq!(
        after.bindings["objective"]["complete"],
        BindingValue::Bool(false)
    );
    session.dispatch_json("escape", "{}").expect("escape");
    assert_eq!(
        session.snapshot().bindings["objective"]["complete"],
        BindingValue::Bool(true)
    );
}

#[test]
fn a_binding_target_is_a_host_name_and_is_not_rewritten() {
    // The host reads `ability.learned`. If linking renamed the target,
    // modularising a policy would silently break its consumer.
    let source = linked(&[("glow", GLOW_MODULE), ("main", "use glow;\n")]);
    assert!(
        source.contains("bind ability.learned = glow__learned == 1;"),
        "target stays, state flattens: {source}"
    );
    assert!(
        !source.contains("glow__ability"),
        "a binding target must not be namespaced: {source}"
    );
}

#[test]
fn two_parts_may_not_write_the_same_binding_or_state_cell() {
    // Across parts the order is the linker's, which nobody authored, so a
    // second writer is refused rather than silently losing to link order.
    let message = error(&[
        ("glow", GLOW_MODULE),
        ("main", "use glow;\nbind ability.learned = 1 == 1;\n"),
    ]);
    assert!(
        message.contains("ability.learned is bound by both")
            && message.contains("module glow")
            && message.contains("the program main"),
        "{message}"
    );

    let shared = "module shared;\nstate level = 0 min 0 max 9;\nevent bump;\non bump set level = level + 1;\n";
    let message = error(&[
        ("shared", shared),
        (
            "main",
            "use shared;\nevent nudge;\non nudge set shared::level = 9;\n",
        ),
    ]);
    assert!(
        message.contains("shared__level is assigned by both"),
        "{message}"
    );
}

#[test]
fn each_part_keeps_its_own_binding_cascade() {
    // Different properties of the same host target may come from different
    // parts; only the same property is a conflict.
    let text = bundle(&[
        ("glow", GLOW_MODULE),
        (
            "main",
            "use glow;\nbind ability.name = \"Glow\";\nbind objective.text = \"Absorb one.\";\n",
        ),
    ]);
    let session =
        caveat_runtime::reactive::ReactiveSession::from_source(&text).expect("bundle runs");
    let snapshot = session.snapshot();
    assert_eq!(
        snapshot.bindings["ability"]["name"],
        BindingValue::Text("Glow".into())
    );
    assert_eq!(
        snapshot.bindings["ability"]["text"],
        BindingValue::Text("Not discovered".into())
    );
}

#[test]
fn a_program_can_route_its_own_event_to_a_module_procedure() {
    // Keeps the host-facing event name in the program while the behaviour
    // lives in the module.
    let text = bundle(&[
        ("glow", GLOW_MODULE),
        (
            "main",
            "use glow;\nevent absorb;\non absorb when not observed(glow::first_mushroom) call glow::learn();\n",
        ),
    ]);
    let mut session =
        caveat_runtime::reactive::ReactiveSession::from_source(&text).expect("bundle runs");
    session
        .dispatch_json("absorb", "{}")
        .expect("the program's own event name still works");
    assert_eq!(
        session.snapshot().bindings["ability"]["learned"],
        BindingValue::Bool(true)
    );
}

#[test]
fn the_split_slime_glow_policy_behaves_exactly_like_the_single_file() {
    // examples/modules/{glow,slime_glow}.cav is examples/slime_glow_ability.cav
    // split in two. If linking changed anything the host can see, these two
    // sessions would diverge.
    use caveat_runtime::reactive::ReactiveSession;

    let single = std::fs::read_to_string(repo("examples/slime_glow_ability.cav"))
        .expect("the single-file policy reads");
    let split =
        disk::load(&repo("examples/modules/slime_glow.cav")).expect("the split policy loads");

    let mut one = ReactiveSession::from_source(&single).expect("single-file session");
    let mut two = ReactiveSession::from_source(&split).expect("split session");
    assert_eq!(
        one.snapshot().bindings,
        two.snapshot().bindings,
        "the two layouts must start identical"
    );

    // Every host event, including the ones that must do nothing yet.
    for event in [
        "toggle_glow",
        "cave_entered",
        "glow_renderer_ready",
        "absorb_mushroom",
        "toggle_glow",
        "toggle_glow",
        "absorb_mushroom",
        "clearing_started",
        "ruin_escaped",
    ] {
        let first = one.dispatch_json(event, "{}");
        let second = two.dispatch_json(event, "{}");
        assert_eq!(
            first.is_ok(),
            second.is_ok(),
            "{event} succeeded in one layout and not the other"
        );
        assert_eq!(
            one.snapshot().bindings,
            two.snapshot().bindings,
            "bindings diverged after {event}"
        );
    }

    let end = one.snapshot();
    assert_eq!(
        end.bindings["ability"]["text"],
        BindingValue::Text("Glow on".into()),
        "the sequence should end with Glow learned and on"
    );
    assert_eq!(
        end.bindings["objective"]["text"],
        BindingValue::Text("You escaped into the garden.".into())
    );

    // Same graph size, just differently spelled names.
    let (left, right) = (one.snapshot(), two.snapshot());
    assert_eq!(left.symbols.len(), right.symbols.len(), "symbol count");
    assert_eq!(
        left.relations.len(),
        right.relations.len(),
        "relation count"
    );
    assert_ne!(
        left.source_id, right.source_id,
        "different bytes, so different identities"
    );
}

#[test]
fn the_cli_emits_a_bundle_that_runs() {
    // scripts/build-web.mjs publishes exactly this stdout as the game's .cav,
    // so what the CLI writes has to be loadable program text.
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_caveat"))
        .args(["--link", "examples/modules/slime_glow.cav"])
        .current_dir(repo("."))
        .output()
        .expect("caveat --link runs");
    assert!(
        output.status.success(),
        "caveat --link failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let emitted = String::from_utf8(output.stdout).expect("bundle is text");
    assert!(emitted.starts_with(link::BUNDLE_MARKER), "{emitted:.120}");

    let mut session =
        caveat_runtime::reactive::ReactiveSession::from_source(&emitted).expect("bundle runs");
    session
        .dispatch_json("glow_renderer_ready", "{}")
        .expect("renderer");
    session
        .dispatch_json("absorb_mushroom", "{}")
        .expect("absorb");
    assert_eq!(
        session.snapshot().bindings["ability"]["text"],
        BindingValue::Text("Glow on".into())
    );

    // It is also byte-identical to what the library produces, so the CLI is
    // not a second implementation.
    let loaded = disk::load(&repo("examples/modules/slime_glow.cav")).expect("library load");
    assert_eq!(emitted, loaded);
}

#[test]
fn a_late_failure_inside_a_module_rolls_back_the_whole_event() {
    // spec/caveat-0.5-draft.md section 4 claims a call across a module
    // boundary is one transaction. CAVEAT_ESSENCE.md: "A failed event
    // publishes none of its numeric changes, graph changes, or presentation
    // cues." A module must not be able to half-commit.
    use caveat_runtime::reactive::ReactiveSession;

    let module = "module ledger;\n\
         claim counted;\n\
         evidence tally from \"tally\";\n\
         state total = 0 min 0 max 9;\n\
         proc record(amount) {\n\
           set total = total + 1;\n\
           reveal tally supports counted;\n\
           set total = total + amount;\n\
         };\n\
         bind hud.total = total;\n";
    let program = "use ledger;\n\
         event add;\n\
         on add call ledger::record(1);\n";
    let text = bundle(&[("ledger", module), ("main", program)]);

    let mut session = ReactiveSession::from_source(&text).expect("bundle runs");
    session.dispatch_json("add", "{}").expect("first add");
    let after_one = session.snapshot();
    assert_eq!(
        after_one.bindings["hud"]["total"],
        BindingValue::Number(2.0)
    );
    assert_eq!(after_one.relations.len(), 1, "the reveal landed");

    // `total` is capped at 9. Three more adds reach 8, and the fourth would
    // pass the cap partway through the procedure — after the first `set` and
    // after the `reveal`.
    for _ in 0..3 {
        session.dispatch_json("add", "{}").expect("add");
    }
    let before = session.snapshot();
    assert_eq!(before.bindings["hud"]["total"], BindingValue::Number(8.0));

    let failed = session.dispatch_json("add", "{}");
    assert!(failed.is_err(), "exceeding the cap must fail the event");
    let after = session.snapshot();
    assert_eq!(
        after.bindings, before.bindings,
        "a module's half-finished numeric change must not be published"
    );
    assert_eq!(
        after.relations.len(),
        before.relations.len(),
        "a module's graph change must not survive a failed event"
    );
    assert_eq!(after.sequence, before.sequence, "no event was recorded");
}

// ---- the rewriter only substitutes in reference positions ----

/// Every slot where a word is *not* a reference to a symbol, with a module
/// that declares a name colliding with it. Before this was enumerated, each
/// one was found by a bug rather than by the list.
#[test]
fn a_word_that_is_not_a_reference_is_never_rewritten() {
    let cases: Vec<(&str, &str, &str)> = vec![
        (
            "a caveat's consequence",
            "module m;\nclaim thing;\ncaveat doubt consequence material;\n",
            "caveat m__doubt consequence material;",
        ),
        (
            "an entity's kind",
            "module m;\nclaim reef;\nplace harbor kind harbor;\nentity reef_one kind reef at harbor;\n",
            "entity m__reef_one kind reef at m__harbor;",
        ),
        (
            "a place's kind",
            "module m;\nclaim cove;\nplace harbor kind cove;\n",
            "place m__harbor kind cove;",
        ),
        (
            "a relation word",
            "module m;\nclaim a;\nevidence b from \"s\";\nb supports a;\n",
            "m__b supports m__a;",
        ),
        (
            "a state's bounds",
            "module m;\nfn min(a, b) = if(a < b, a, b);\nstate level = min(3, 4) min 0 max 9;\n",
            "state m__level = m__min(3, 4) min 0 max 9;",
        ),
        (
            "a binding property",
            "module m;\nstate learned = 0 min 0 max 1;\nbind ability.learned = learned == 1;\n",
            "bind ability.learned = m__learned == 1;",
        ),
    ];
    for (slot, module, expected) in cases {
        let source = linked(&[("m", module), ("main", "use m;\nbudget 1;\n")]);
        assert!(
            source.contains(expected),
            "{slot}: expected `{expected}` in:\n{source}"
        );
    }
}

#[test]
fn a_module_may_not_declare_a_word_the_grammar_uses() {
    for word in [
        "material",
        "supports",
        "consequence",
        "kind",
        "when",
        "because",
        "observed",
    ] {
        let module = format!("module m;\nclaim {word};\n");
        let message = error(&[("m", &module), ("main", "use m;\n")]);
        assert!(
            message.contains(&format!("declares {word}, which the grammar already uses")),
            "{word}: {message}"
        );
    }
}

#[test]
fn a_module_may_shadow_a_function_only_with_a_function() {
    // `fn abs` in a module is its own abs; `claim abs` would make every
    // `abs(...)` in that module resolve to a claim.
    let source = linked(&[
        (
            "m",
            "module m;\nfn abs(value) = value * value;\nfn scaled(v) = abs(v) + 1;\n",
        ),
        ("main", "use m;\nbudget 1;\n"),
    ]);
    assert!(source.contains("fn m__abs(value)"), "{source}");
    assert!(
        source.contains("fn m__scaled(v) = m__abs(v) + 1;"),
        "a module's call resolves to its own function: {source}"
    );

    let message = error(&[("m", "module m;\nclaim abs;\n"), ("main", "use m;\n")]);
    assert!(
        message.ends_with("module m declares abs, which is already a function; a module may shadow it with `fn abs(...)` but not with another kind of name"),
        "{message}"
    );
}

#[test]
fn a_module_state_named_elapsed_stays_separate_from_clock_calls() {
    for gap in ["", " \t", " # clock read\n", " // clock read\n"] {
        let module = format!(
            "module timer;\n\
             state elapsed = 7;\n\
             event advance dt min 0 max 1;\n\
             clock advance every 1;\n\
             on advance set elapsed = elapsed + 1;\n\
             bind hud.now = elapsed{gap}();\n\
             bind hud.authored = elapsed;\n"
        );
        let text = bundle(&[("timer", &module), ("main", "use timer;\n")]);
        let source = link::link(&text).expect("clock and state link together");
        assert!(source.contains("state timer__elapsed = 7;"), "{source}");
        assert!(
            source.contains(&format!("bind hud.now = elapsed{gap}();")),
            "{source}"
        );
        assert!(
            source.contains("bind hud.authored = timer__elapsed;"),
            "{source}"
        );

        let mut session = caveat_runtime::reactive::ReactiveSession::from_source(&text)
            .expect("clock and state run together");
        let before = session.snapshot();
        assert_eq!(before.bindings["hud"]["now"], BindingValue::Number(0.0));
        assert_eq!(before.values["timer__elapsed"], 7.0);
        let after = session
            .dispatch_json("timer__advance", r#"{"dt":0.25}"#)
            .expect("module clock advances");
        assert_eq!(after.elapsed, 0.25);
        assert_eq!(after.bindings["hud"]["now"], BindingValue::Number(0.25));
        assert_eq!(after.bindings["hud"]["authored"], BindingValue::Number(8.0));
        assert_eq!(after.values["timer__elapsed"], 8.0);
    }
}

#[test]
fn a_module_define_named_elapsed_does_not_replace_clock_calls() {
    let text = bundle(&[
        (
            "timer",
            "module timer;\n\
             define elapsed = 7;\n\
             event advance dt min 0 max 1;\n\
             clock advance every 1;\n\
             bind hud.now = elapsed();\n\
             bind hud.authored = elapsed;\n",
        ),
        ("main", "use timer;\n"),
    ]);
    let mut session = caveat_runtime::reactive::ReactiveSession::from_source(&text)
        .expect("clock and define run together");
    let after = session
        .dispatch_json("timer__advance", r#"{"dt":0.25}"#)
        .expect("module clock advances");
    assert_eq!(after.bindings["hud"]["now"], BindingValue::Number(0.25));
    assert_eq!(after.bindings["hud"]["authored"], BindingValue::Number(7.0));
}

#[test]
fn a_module_procedure_named_elapsed_can_call_and_read_the_clock() {
    let text = bundle(&[
        (
            "timer",
            "module timer;\n\
             state captured = 0;\n\
             event advance dt min 0 max 1;\n\
             clock advance every 1;\n\
             proc # declaration\n elapsed // parameters\n(value) {\n\
                 set captured = value + elapsed();\n\
             };\n\
             on advance call // target\n elapsed # arguments\n(elapsed());\n\
             bind hud.now = elapsed();\n",
        ),
        ("main", "use timer;\n"),
    ]);
    let source = link::link(&text).expect("procedure and clock link together");
    assert!(source.contains("timer__elapsed // parameters"), "{source}");
    assert!(source.contains("timer__elapsed # arguments"), "{source}");
    let mut session = caveat_runtime::reactive::ReactiveSession::from_source(&text)
        .expect("procedure and clock run together");
    let after = session
        .dispatch_json("timer__advance", r#"{"dt":0.25}"#)
        .expect("module procedure runs");
    assert_eq!(after.bindings["hud"]["now"], BindingValue::Number(0.25));
    assert_eq!(after.values["timer__captured"], 0.5);
}

#[test]
fn a_module_function_named_elapsed_keeps_explicit_intrinsic_shadowing() {
    let text = bundle(&[
        (
            "timer",
            "module timer;\n\
             fn # declaration\n elapsed // parameters\n() = 7;\n\
             fn later(value) = elapsed() + value;\n\
             bind hud.local = elapsed();\n\
             bind hud.later = later(1);\n",
        ),
        (
            "main",
            "use timer;\n\
             event tick dt min 0 max 0.1;\n\
             bind hud.imported = timer::elapsed();\n\
             bind hud.now = elapsed();\n",
        ),
    ]);
    let source = link::link(&text).expect("module function shadows the intrinsic");
    assert!(
        source.contains("bind hud.local = timer__elapsed();"),
        "{source}"
    );
    let mut session = caveat_runtime::reactive::ReactiveSession::from_source(&text)
        .expect("module function runs");
    let after = session
        .dispatch_json("tick", r#"{"dt":0.0625}"#)
        .expect("global clock advances");
    for property in ["local", "imported"] {
        assert_eq!(after.bindings["hud"][property], BindingValue::Number(7.0));
    }
    assert_eq!(after.bindings["hud"]["later"], BindingValue::Number(8.0));
    assert_eq!(after.bindings["hud"]["now"], BindingValue::Number(0.0625));
}

#[test]
fn a_module_function_named_elapsed_keeps_its_own_arity() {
    let text = bundle(&[
        (
            "timer",
            "module timer;\n\
             fn elapsed(value) = value + 7;\n\
             fn later(value) = elapsed(value);\n\
             bind hud.local = elapsed(1);\n\
             bind hud.nested = elapsed(elapsed(2));\n\
             bind hud.later = later(3);\n",
        ),
        (
            "main",
            "use timer;\n\
             event tick dt min 0 max 0.1;\n\
             bind hud.imported = timer::elapsed(4);\n\
             bind hud.now = elapsed();\n",
        ),
    ]);
    let mut session = caveat_runtime::reactive::ReactiveSession::from_source(&text)
        .expect("module function retains its authored arity");
    let after = session
        .dispatch_json("tick", r#"{"dt":0.0625}"#)
        .expect("global clock advances");
    for (property, value) in [
        ("local", 8.0),
        ("nested", 16.0),
        ("later", 10.0),
        ("imported", 11.0),
    ] {
        assert_eq!(after.bindings["hud"][property], BindingValue::Number(value));
    }
    assert_eq!(after.bindings["hud"]["now"], BindingValue::Number(0.0625));
}

#[test]
fn the_reserved_list_does_not_drift_from_the_standard_library() {
    // The standard library is source, not a hand-kept list here. If a prelude
    // function is added and not listed, a module could declare its name as a
    // claim and silently break every call to it.
    let prelude = include_str!("../prelude.cav");
    for line in prelude.lines() {
        let Some(rest) = line.strip_prefix("fn ") else {
            continue;
        };
        let name = rest.split('(').next().expect("a function name").trim();
        assert!(
            caveat_runtime::link::is_callable(name),
            "prelude function {name} is missing from link.rs CALLABLE"
        );
    }
}

#[test]
fn a_clause_keyword_survives_a_module_that_declares_its_name() {
    // A module may legitimately own `min` — it is a prelude function, and a
    // module is allowed to shadow one with its own `fn` — and nothing stops it
    // claiming `every` or `reset`. The rewriter must still leave those words
    // alone where the grammar is using them. Substituting them produced a
    // module that no longer parsed, reported as "clock expects EVENT every
    // STEP" with nothing in the message naming the real cause.
    let source = linked(&[
        (
            "m",
            "module m;\n\
             fn min(a, b) = a;\n\
             claim every;\n\
             claim reset;\n\
             event tick dt min 0 max 1, dz min 2 max 3;\n\
             state level = min(1, 2) min 0 max 5;\n\
             clock tick every 0.1;\n\
             control steer = tick reset;\n",
        ),
        ("main", "use m;\nbudget 1;\n"),
    ]);
    assert!(
        source.contains("event m__tick dt min 0 max 1, dz min 2 max 3;"),
        "every parameter's bounds, not just the last: {source}"
    );
    assert!(source.contains("clock m__tick every 0.1;"), "{source}");
    assert!(
        source.contains("control m__steer = m__tick reset;"),
        "{source}"
    );
    // The distinction the positional rule exists for: the call is the module's
    // own function and is rewritten; the bound is the grammar's word and is not.
    assert!(
        source.contains("state m__level = m__min(1, 2) min 0 max 5;"),
        "{source}"
    );
}

#[test]
fn an_integer_clock_keyword_survives_a_module_that_declares_its_name() {
    // `integer` joined `clock` in rc.15 (spec/caveat-elapsed-0.1.md). A
    // module that claims `integer` keeps its integer clock.
    let source = linked(&[
        (
            "m",
            "module m;\n\
             claim integer;\n\
             event step dt min 0 max 100;\n\
             clock step every 16 integer;\n",
        ),
        ("main", "use m;\nbudget 1;\n"),
    ]);
    assert!(
        source.contains("clock m__step every 16 integer;"),
        "{source}"
    );
    assert!(source.contains("claim m__integer;"), "{source}");
}

#[test]
fn a_window_keyword_survives_a_module_that_declares_its_name() {
    // `window` and `journal window` joined the history declarations in rc.15
    // (spec/caveat-windows-0.1.md). A module may name a history `window` or
    // `journal` and keep every window.
    let source = linked(&[
        (
            "m",
            "module m;\n\
             claim seen;\n\
             evidence glimpse from \"a glimpse\";\n\
             evidence journal from \"a diary\";\n\
             readings window from glimpse window 3;\n\
             renewable journal window 2;\n\
             journal window 4;\n",
        ),
        ("main", "use m;\nbudget 1;\n"),
    ]);
    for expected in [
        "readings m__window from m__glimpse window 3;",
        "renewable m__journal window 2;",
        "journal window 4;",
    ] {
        assert!(source.contains(expected), "{expected}: {source}");
    }
}

#[test]
fn a_changed_trigger_survives_a_module_that_declares_its_name() {
    // `reopened by changed STREAM` joined the trigger list in 1.1
    // (spec/caveat-changed-triggers-0.1.md). A module may name a stream
    // `changed` and keep both the keyword and the stream.
    let source = linked(&[
        (
            "m",
            "module m;\n\
             claim ready;\n\
             evidence probe from \"a probe\";\n\
             readings changed from probe limit 4;\n\
             readings other from probe limit 4;\n\
             decisions go limit 4 reopened by changed changed, changed, changed other supporting ready;\n",
        ),
        ("main", "use m;\nbudget 1;\n"),
    ]);
    assert!(
        source.contains(
            "decisions m__go limit 4 reopened by changed m__changed, m__changed, changed m__other supporting m__ready;"
        ),
        "{source}"
    );
}

#[test]
fn an_evidence_trigger_survives_a_module_that_declares_any() {
    // `reopened by any evidence supporting|opposing|on CLAIM` arrives as a 1.8
    // draft (spec/caveat-evidence-triggers-0.1.md). A module may still name a
    // stream `any`, keep exact byte offsets after UTF-8 comments, and the
    // program may watch a module's claim (`m::ready`).
    let source = bundle(&[
        (
            "m",
            "# météo\n\
             module m;\n\
             claim ready;\n\
             evidence probe from \"a probe\";\n\
             evidence paper from \"a paper\";\n\
             readings any from probe limit 4;\n\
             decisions go limit 4 reopened by any, any supporting ready, changed any, any evidence on ready;\n\
             event init;\n\
             event decide;\n\
             event publish;\n\
             on init sample any = 1 supports ready;\n\
             on decide when not committed(go) or reopened(go) commit go because enough using latest(any);\n\
             on publish reveal paper supports ready;\n",
        ),
        (
            "main",
            "use m;\n\
             decisions watch limit 4 reopened by any evidence supporting m::ready;\n\
             event decide_main;\n\
             on decide_main when not committed(watch) or reopened(watch) commit watch because enough using latest(m::any);\n",
        ),
    ]);
    let linked_src = link::link(&source).unwrap();
    assert!(
        linked_src.contains(
            "decisions m__go limit 4 reopened by m__any, m__any supporting m__ready, changed m__any, any evidence on m__ready;"
        ),
        "{linked_src}"
    );
    assert!(
        linked_src
            .contains("decisions watch limit 4 reopened by any evidence supporting m__ready;"),
        "{linked_src}"
    );
    let mut session = ReactiveSession::from_source(&source).unwrap();
    session.dispatch_json("m__init", "{}").unwrap();
    session.dispatch_json("m__decide", "{}").unwrap();
    session.dispatch_json("decide_main", "{}").unwrap();
    session.dispatch_json("m__publish", "{}").unwrap();
    let snap = serde_json::to_value(session.snapshot()).unwrap();
    let reopened: Vec<_> = snap["decision_journal"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|entry| entry["change"] == "reopened")
        .map(|entry| {
            (
                entry["commitment"].as_str().unwrap().to_string(),
                entry["because"].clone(),
            )
        })
        .collect();
    assert_eq!(
        reopened,
        vec![
            ("m__go@1".to_string(), serde_json::json!(["m__paper"])),
            ("watch@1".to_string(), serde_json::json!(["m__paper"])),
        ]
    );
}

#[test]
fn a_strict_irreversible_survives_a_module_that_declares_strict() {
    // `irreversible strict` arrives in 1.4
    // (spec/caveat-strict-irreversible-0.1.md). A module may name a series
    // `strict` and keep the clause word.
    let source = linked(&[
        (
            "m",
            "module m;\n\
             decisions strict limit 4;\n\
             decisions pay limit 1 irreversible strict forecloses strict;\n",
        ),
        ("main", "use m;\nbudget 1;\n"),
    ]);
    assert!(source.contains("decisions m__strict limit 4;"), "{source}");
    assert!(
        source.contains("decisions m__pay limit 1 irreversible strict forecloses m__strict;"),
        "{source}"
    );
}

#[test]
fn a_threshold_survives_a_module_that_declares_threshold() {
    // `threshold NAME = NUMBER` arrives in 1.5 (spec/caveat-thresholds-0.1.md).
    // A module may declare a threshold, whose name is the module's own, and
    // may name a state `threshold` and keep the statement word.
    let source = linked(&[
        (
            "m",
            "module m;\n\
             state threshold = 1;\n\
             threshold bar = 0.5;\n",
        ),
        ("main", "use m;\nbudget 1;\n"),
    ]);
    assert!(source.contains("state m__threshold = 1;"), "{source}");
    assert!(source.contains("threshold m__bar = 0.5;"), "{source}");
}

#[test]
fn unset_survives_a_module_that_declares_unset() {
    // `state NAME unset` and `unset NAME` arrive in 1.5
    // (spec/caveat-unset-states-0.1.md). A 1.x module may name a state
    // `unset` and keep it, and may use both new words beside that name.
    let old = linked(&[
        (
            "m",
            "module m;\n\
             state unset = 1;\n\
             event go;\n\
             on go set unset = unset + 1;\n",
        ),
        ("main", "use m;\nbudget 1;\n"),
    ]);
    assert!(old.contains("state m__unset = 1;"), "{old}");
    assert!(
        old.contains("on m__go set m__unset = m__unset + 1;"),
        "{old}"
    );
    let both = linked(&[
        (
            "m",
            "module m;\n\
             state unset = 1;\n\
             state part unset;\n\
             event go;\n\
             on go when is_set(part) set unset = part;\n\
             on go unset part;\n",
        ),
        ("main", "use m;\nbudget 1;\n"),
    ]);
    for expected in [
        "state m__unset = 1;",
        "state m__part unset;",
        "on m__go when is_set(m__part) set m__unset = m__part;",
        "on m__go unset m__part;",
    ] {
        assert!(both.contains(expected), "{expected}: {both}");
    }
}

#[test]
fn a_hold_survives_a_module_that_declares_its_words() {
    // `hold SERIES because …` and `release SERIES because …` arrive in 1.2
    // (spec/caveat-holds-0.1.md). A module may name evidence `hold` or
    // `release` and keep both the verbs and the names.
    let source = linked(&[
        (
            "m",
            "module m;\n\
             claim ready;\n\
             evidence hold from \"a freeze\";\n\
             evidence release from \"a thaw\";\n\
             evidence probe from \"a probe\";\n\
             readings tests from probe limit 4;\n\
             decisions gate limit 4 reopened by tests;\n\
             event freeze;\n\
             event thaw;\n\
             on freeze reveal hold;\n\
             on freeze hold gate because hold;\n\
             on thaw release gate because release;\n",
        ),
        ("main", "use m;\nbudget 1;\n"),
    ]);
    for expected in [
        "on m__freeze hold m__gate because m__hold;",
        "on m__thaw release m__gate because m__release;",
        "on m__freeze reveal m__hold;",
    ] {
        assert!(source.contains(expected), "{expected}: {source}");
    }
}

#[test]
fn an_outcome_survives_a_module_that_declares_its_words() {
    // `resolve SERIES = … because … materialized …` arrives in 1.3
    // (spec/caveat-outcomes-0.1.md). A module may name evidence `resolve` and
    // a caveat `materialized` and keep both the words and the names.
    let source = linked(&[
        (
            "m",
            "module m;\n\
             claim ready;\n\
             evidence resolve from \"a report\";\n\
             caveat materialized consequence low;\n\
             materialized qualifies resolve;\n\
             decisions gate limit 4;\n\
             event go;\n\
             event close;\n\
             on go reveal resolve supports ready;\n\
             on go commit gate because enough using qualified(1, resolve);\n\
             on close resolve gate = 1 because resolve materialized materialized;\n\
             on close resolve revision(gate, 1) = 1 because resolve;\n",
        ),
        ("main", "use m;\nbudget 1;\n"),
    ]);
    for expected in [
        "on m__close resolve m__gate = 1 because m__resolve materialized m__materialized;",
        "on m__close resolve revision(m__gate, 1) = 1 because m__resolve;",
        "on m__go reveal m__resolve supports m__ready;",
    ] {
        assert!(source.contains(expected), "{expected}: {source}");
    }
}

#[test]
fn untrusted_sources_survive_a_module_that_declares_their_words() {
    // `withdraw every NAME because …` and `retaining C because once E` arrive
    // in 1.4 (spec/caveat-untrusted-sources-0.1.md). A module may name
    // evidence `every` and `once` and keep both the words and the names.
    let source = linked(&[
        (
            "m",
            "module m;\n\
             claim ready;\n\
             caveat shaky consequence material;\n\
             evidence every from \"a report\";\n\
             evidence once from \"a confirmation\";\n\
             evidence bad from \"a finding\";\n\
             shaky qualifies every;\n\
             decisions gate limit 4;\n\
             event go;\n\
             event drop;\n\
             on go reveal every supports ready;\n\
             on go reveal once;\n\
             on go commit gate because enough using qualified(1, every) retaining shaky because once once;\n\
             on drop reveal bad;\n\
             on drop withdraw every every because bad;\n\
             on drop withdraw every because once;\n",
        ),
        ("main", "use m;\nbudget 1;\n"),
    ]);
    for expected in [
        "on m__go commit m__gate because enough using qualified(1, m__every) retaining m__shaky because once m__once;",
        "on m__drop withdraw every m__every because m__bad;",
        "on m__drop withdraw m__every because m__once;",
    ] {
        assert!(source.contains(expected), "{expected}: {source}");
    }
}

#[test]
fn only_if_survives_a_module_and_a_module_name_only_if() {
    // `only_if(C, V)` arrives in 1.4 (spec/caveat-only-if-0.1.md). In a
    // module the call keeps its word, and a module may also name a state
    // `only_if` and read it.
    let source = linked(&[
        (
            "m",
            "module m;\n\
             evidence a from \"a report\";\n\
             readings r from a limit 2;\n\
             state only_if = 1;\n\
             state picked = 0;\n\
             event go;\n\
             on go reveal a;\n\
             on go sample r = 1;\n\
             on go set picked = only_if(only_if == 1, latest(r));\n",
        ),
        ("main", "use m;\nbudget 1;\n"),
    ]);
    let expected = "on m__go set m__picked = only_if(m__only_if == 1, latest(m__r));";
    assert!(source.contains(expected), "{expected}: {source}");
    // A module that defines `fn only_if` calls its own function.
    let source = linked(&[
        (
            "m",
            "module m;\n\
             fn only_if(x, y) = x + y;\n\
             state picked = 0;\n\
             event go;\n\
             on go set picked = only_if(2, 3);\n",
        ),
        ("main", "use m;\nbudget 1;\n"),
    ]);
    let expected = "on m__go set m__picked = m__only_if(2, 3);";
    assert!(source.contains(expected), "{expected}: {source}");
}

#[test]
fn modules_keep_reinstate_positional_and_reinstated_shadowable() {
    // `event reinstate;` + `on reinstate reinstate p14 because audit;`
    let source = linked(&[
        (
            "m",
            "module m;\n\
             claim harm;\n\
             evidence p14 from \"p14\";\n\
             evidence finding from \"f\";\n\
             evidence audit from \"a\";\n\
             state seen = 0;\n\
             event reinstate;\n\
             on reinstate reveal p14 supports harm;\n\
             on reinstate reveal finding;\n\
             on reinstate withdraw p14 because finding;\n\
             on reinstate reveal audit;\n\
             on reinstate reinstate p14 because audit;\n\
             on reinstate when reinstated(p14) set seen = 1;\n",
        ),
        ("main", "use m;\nbudget 1;\n"),
    ]);
    assert!(
        source.contains("on m__reinstate reinstate m__p14 because m__audit;"),
        "reinstate effect should stay bare while event/evidence scope to m: {source}"
    );
    let mut session = ReactiveSession::from_source(&source).unwrap();
    session.dispatch_json("m__reinstate", "{}").unwrap();
    let snap = session.snapshot();
    assert_eq!(snap.values["m__seen"], 1.0);
    assert_eq!(snap.reinstatements.len(), 1);
    assert_eq!(snap.reinstatements[0].occurrence, "m__p14@2");

    // `state reinstate = 1;` + guarded `when reinstate == 1 reinstate ...`
    let with_state = linked(&[
        (
            "m",
            "module m;\n\
             claim harm;\n\
             evidence p14 from \"p14\";\n\
             evidence finding from \"f\";\n\
             evidence audit from \"a\";\n\
             state reinstate = 1;\n\
             event go;\n\
             on go when reinstate == 1 reveal p14 supports harm;\n\
             on go reveal finding;\n\
             on go withdraw p14 because finding;\n\
             on go reveal audit;\n\
             on go when reinstate == 1 reinstate p14 because audit;\n",
        ),
        ("main", "use m;\nbudget 1;\n"),
    ]);
    assert!(
        with_state.contains("on m__go when m__reinstate == 1 reinstate m__p14 because m__audit;"),
        "reinstate effect should stay bare while state scopes to m: {with_state}"
    );
    let mut session = ReactiveSession::from_source(&with_state).unwrap();
    session.dispatch_json("m__go", "{}").unwrap();
    assert_eq!(session.snapshot().reinstatements[0].occurrence, "m__p14@2");

    // A module that defines `fn reinstated` keeps its own function.
    let shadowed = linked(&[
        (
            "m",
            "module m;\n\
             fn reinstated(x) = x + 4;\n\
             state out = 0;\n\
             event go;\n\
             on go set out = reinstated(3);\n",
        ),
        ("main", "use m;\nbudget 1;\n"),
    ]);
    let mut session = ReactiveSession::from_source(&shadowed).unwrap();
    session.dispatch_json("m__go", "{}").unwrap();
    assert_eq!(session.snapshot().values["m__out"], 7.0);
}

// ── The grammar's own words ────────────────────────────────────────────────
//
// RESERVED is hand-kept and nothing made it follow the parser. That is not a
// compile error when it drifts: the rewriter simply begins substituting a
// keyword inside any module that declares the same name, the module fails to
// re-parse, and the error names the statement rather than the word. `event`'s
// `min`/`max`, `clock`'s `every` and `control`'s `reset` were all broken that
// way, and each reported something like "clock expects EVENT every STEP".

/// String literals inside the delimited group that starts at `open_at`.
/// Tracks nesting and skips escapes; returns the literals and the index just
/// past the closing delimiter.
fn literals_in_group(
    source: &str,
    open_at: usize,
    open: char,
    close: char,
) -> (Vec<String>, usize) {
    let bytes: Vec<char> = source[open_at..].chars().collect();
    // `index` counts characters; the position returned is a byte offset into
    // `source`, so a multi-byte character inside the group must not shift it.
    let offsets: Vec<usize> = source[open_at..].char_indices().map(|(at, _)| at).collect();
    let mut literals = Vec::new();
    let mut depth = 0usize;
    let mut index = 0usize;
    while index < bytes.len() {
        let ch = bytes[index];
        if ch == '"' {
            let mut word = String::new();
            index += 1;
            while index < bytes.len() && bytes[index] != '"' {
                if bytes[index] == '\\' {
                    index += 1;
                }
                if index < bytes.len() {
                    word.push(bytes[index]);
                }
                index += 1;
            }
            literals.push(word);
        } else if ch == open {
            depth += 1;
        } else if ch == close {
            depth -= 1;
            if depth == 0 {
                return (literals, open_at + offsets[index] + close.len_utf8());
            }
        }
        index += 1;
    }
    (literals, source.len())
}

fn is_word(text: &str) -> bool {
    !text.is_empty()
        && text
            .chars()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_')
}

/// Every word the three parsers give a meaning, read out of their source.
///
/// Three forms carry them: `words.first() == Some(&"X")`, the
/// `matches!(keyword, "a" | "b" | ...)` gates that open the reactive and
/// presentation parsers, and the string literals inside slice patterns.
fn grammar_keywords() -> std::collections::BTreeSet<String> {
    const SOURCES: [&str; 3] = [
        include_str!("../src/parser.rs"),
        include_str!("../src/reactive.rs"),
        include_str!("../src/presentation.rs"),
    ];
    let mut words = std::collections::BTreeSet::new();
    for source in SOURCES {
        // `Some(&"X")`
        let mut from = 0;
        while let Some(found) = source[from..].find("Some(&\"") {
            let start = from + found + "Some(&\"".len();
            let end = start + source[start..].find('"').expect("a closed literal");
            if is_word(&source[start..end]) {
                words.insert(source[start..end].to_string());
            }
            from = end;
        }

        // `matches!( ... )`
        let mut from = 0;
        while let Some(found) = source[from..].find("matches!(") {
            let open = from + found + "matches!".len();
            let (literals, next) = literals_in_group(source, open, '(', ')');
            words.extend(literals.into_iter().filter(|word| is_word(word)));
            from = next;
        }

        // Slice patterns: `[ ... ] =>`
        let mut from = 0;
        while let Some(found) = source[from..].find('[') {
            let open = from + found;
            let (literals, next) = literals_in_group(source, open, '[', ']');
            if source[next..].trim_start().starts_with("=>") {
                words.extend(literals.into_iter().filter(|word| is_word(word)));
            }
            from = if next > open { next } else { open + 1 };
        }
    }
    words
}

/// Words the rewriter protects by position in `tag_offsets` instead of by
/// name, because a module may legitimately declare them too — `min` and `max`
/// are also prelude functions, and nothing stops a module claiming `every` or
/// `reset`. Each is covered by a test above.
const POSITIONAL: &[&str] = &[
    "any",
    "min",
    "max",
    "every",
    "integer",
    "reset",
    "window",
    "journal",
    "changed",
    "hold",
    "release",
    "resolve",
    "materialized",
    "once",
    "strict",
    "threshold",
    "unset",
    "reinstate",
];

/// Words that only ever appear in a statement a module may not contain —
/// actions, choices, investigations and the executing statements draft 0.5
/// section 1 lists. `module_declarations` rejects those before the rewriter
/// runs, so the word cannot reach it. The test below checks that premise.
const OUTSIDE_MODULES: &[&str] = &[
    "action",
    // `agent NAME sends …` is the program's: link.rs refuses it in a module.
    "agent",
    "choice",
    "converge",
    "infer",
    "inspect",
    "investigate",
    "move",
    "observe",
    "open",
    "operate",
    "options",
    // `work skips other routes;` is the program's: link.rs refuses it in a
    // module (spec/caveat-routed-work-0.1.md).
    "other",
    "otherwise",
    "requires_open",
    "routes",
    "select",
    "skips",
    "start_at",
    "stay",
    "then",
    "when_committed",
    "work",
];

#[test]
fn the_reserved_list_does_not_drift_from_the_grammar() {
    let keywords = grammar_keywords();

    // If a parser is rewritten into a shape these three scans do not read,
    // the set silently empties and the check passes while guarding nothing.
    assert!(
        keywords.len() >= 60,
        "only {} keywords were read out of the parsers — the scan has gone blind, \
         not the grammar shrunk",
        keywords.len()
    );

    let unclassified: Vec<&String> = keywords
        .iter()
        .filter(|word| {
            !link::is_reserved(word)
                && !POSITIONAL.contains(&word.as_str())
                && !OUTSIDE_MODULES.contains(&word.as_str())
        })
        .collect();

    assert!(
        unclassified.is_empty(),
        "the grammar has words link.rs does not account for: {unclassified:?}\n\
         Each one needs a decision, not a default:\n\
           - RESERVED, if a module must not declare it;\n\
           - POSITIONAL, with a tag_offsets rule and a test, if a module may declare it\n\
           and the rewriter must tell the two uses apart by position;\n\
           - OUTSIDE_MODULES, if it only appears in a statement a module cannot contain.\n\
         Leaving it unlisted means the rewriter substitutes it inside any module that\n\
         declares the same name, and the module stops parsing."
    );
}

#[test]
fn a_module_cannot_contain_the_statements_outside_modules_names() {
    // OUTSIDE_MODULES rests on the module validator rejecting these statements
    // outright. If that ever loosened, those words would reach the rewriter
    // with nothing protecting them, so the premise is checked rather than
    // assumed. `select` stands for the group; the reason is shared.
    let message = error(&[
        ("m", "module m;\nclaim mist;\nconverge mist;\n"),
        ("main", "use m;\nbudget 1;\n"),
    ]);
    assert!(
        message.contains("which executes; a module may only declare"),
        "a module must still refuse executing statements: {message}"
    );
}

#[test]
fn unset_still_clears_a_state_when_the_module_also_declares_unset() {
    let source = bundle(&[
        (
            "m",
            "module m;\nstate value unset;\nstate unset = 1;\nevent go;\n\
             on go set value = 5;\non go unset value;\n",
        ),
        ("main", "use m;\n"),
    ]);
    let linked = link::link(&source).unwrap();
    assert!(linked.contains("unset m__value;"), "{linked}");
    let mut session = ReactiveSession::from_source(&source).unwrap();
    session.dispatch_json("m__go", "{}").unwrap();
    let snapshot = serde_json::to_value(session.snapshot()).unwrap();
    assert_eq!(snapshot["unset"], serde_json::json!(["m__value"]));
    assert_eq!(snapshot["values"]["m__unset"], 1.0);
}
