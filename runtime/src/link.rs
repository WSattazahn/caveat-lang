//! Draft 0.5 modules.
//!
//! Linking is a source-to-source pre-pass. It splits a bundle into modules,
//! checks the static rules in spec/caveat-0.5-draft.md, rewrites every name a
//! module declares or imports into a flat identifier, and concatenates the
//! result into one ordinary program. The evaluator, the transaction model and
//! the epistemic graph are untouched by this file: after linking there is one
//! program, one budget and one graph, exactly as before.

use crate::ast::Statement;
use crate::reactive::Directive;
use crate::release_line::Release;

/// First line of a multi-module source. A source without it is a single
/// program, so every existing `.cav` file and every existing save stays valid.
pub const BUNDLE_MARKER: &str = "#caveat-bundle 1";

/// Words the grammar has already given a meaning.
///
/// Rewriting is word-level: it cannot tell a reference to a symbol from a word
/// the grammar reads as something else. Rather than teach it the whole grammar,
/// two rules close that gap together — a module may not declare one of these,
/// and the rewriter never substitutes one. Both are needed: the first makes the
/// collision impossible, the second makes the keyword safe even so.
///
/// `tag_offsets` protects the rest, by position rather than by name, in two
/// cases this list cannot serve. Open-ended tags — an entity's `kind`, a
/// binding's target — are not a closed set. And a few clause keywords are words
/// a module may also legitimately declare: `min` and `max` are prelude
/// functions it may shadow, and nothing stops it claiming `every` or `reset`.
/// Reserving those would forbid the declaration; leaving them out would rewrite
/// the clause. Position tells the two uses apart.
///
/// `tests/modules.rs` derives the grammar's words from the parsers and fails
/// on any that neither list accounts for.
const RESERVED: &[&str] = &[
    // statements and clauses reachable inside a module
    "after",
    "and",
    "as",
    "at",
    "because",
    "bind",
    "budget",
    "by",
    "call",
    "camera",
    "caveat",
    "claim",
    "clock",
    "commit",
    "connect",
    "consequence",
    "control",
    "cost",
    "cue",
    "decisions",
    "define",
    "defer",
    "display",
    "emit",
    "entity",
    "event",
    "evidence",
    "examine",
    "fn",
    "for",
    // spec/caveat-foreclosure-0.1.md: clause words of a decisions declaration.
    "forecloses",
    "from",
    "id",
    "identifiers",
    "if",
    "irreversible",
    "kind",
    "limit",
    "module",
    "not",
    "nothing",
    "on",
    "opposing",
    "or",
    "permitted",
    "origin",
    "overview",
    "place",
    "position",
    "proc",
    "qualify",
    "readings",
    "reject",
    "renew",
    "renewable",
    "reopen",
    "require",
    "retaining",
    "reveal",
    "route",
    "rule",
    "sample",
    "scene",
    "set",
    "state",
    "supporting",
    "through",
    "to",
    "toward",
    "unqualify",
    "use",
    "using",
    "via",
    "when",
    "with",
    "withdraw",
    // closed value words
    "catastrophic",
    "deadline",
    "enough",
    "false",
    "flash",
    "high",
    "live",
    "low",
    "material",
    "negligible",
    "opposes",
    "qualifies",
    "relies_on",
    "reopens",
    "retains",
    "ring",
    "sound",
    "supports",
    "toast",
    "true",
    // epistemic predicates and qualified values
    "carries",
    "caveated",
    "committed",
    "examined",
    "has_sample",
    "has_caveat",
    "in_context",
    "latest",
    "observed",
    "qualified",
    "permission_withdrawn",
    "reopened",
    "rests_on_withdrawn",
    "withdrawn",
];

/// Names that are already callable: the runtime's primitives and the standard
/// library in `runtime/prelude.cav`.
///
/// These are not grammar keywords — they are ordinary symbols — so a module may
/// declare one, but only as a function. `fn abs(...)` in a module is its own
/// `abs`, and every call inside that module resolves to it, which is what
/// scoping means. `claim abs;` is refused instead, because it would make every
/// `abs(...)` in the module resolve to a claim.
const CALLABLE: &[&str] = &[
    "abs",
    "atan2",
    "ceil",
    "clamp",
    "cos",
    "floor",
    "id_text",
    "max",
    "min",
    "number_text",
    "percent_text",
    "round",
    "sin",
    "sqrt",
    "text",
    "time_second_text",
    "time_text",
    "time_total_text",
    "wrap",
];

/// Whether the grammar has already given this word a meaning.
pub fn is_reserved(word: &str) -> bool {
    RESERVED.contains(&word)
}

/// Whether this name is already a callable function.
pub fn is_callable(word: &str) -> bool {
    CALLABLE.contains(&word)
}

/// Separator for flattened names. Source may not declare an identifier
/// containing it, so a rewritten name can never collide with a written one.
const FLAT: &str = "__";

/// One part of a bundle: a module, or the program that imports them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BundlePart {
    pub name: String,
    pub source: String,
}

/// Split a bundle into its parts. Header byte lengths are exact, so this needs
/// no parsing and cannot disagree with what the author wrote.
pub fn split_bundle(bundle: &str) -> Result<Vec<BundlePart>, String> {
    let Some(rest) = bundle.strip_prefix(BUNDLE_MARKER) else {
        return Ok(vec![BundlePart {
            name: String::new(),
            source: bundle.to_string(),
        }]);
    };
    let mut rest = rest.strip_prefix('\n').unwrap_or(rest);
    let mut parts: Vec<BundlePart> = Vec::new();
    while !rest.is_empty() {
        let (header, after) = rest.split_once('\n').ok_or_else(|| {
            format!(
                "bundle header is not terminated: {header_hint}",
                header_hint = rest.trim()
            )
        })?;
        let fields: Vec<&str> = header.split_whitespace().collect();
        let ["#module", name, length] = fields.as_slice() else {
            return Err(format!(
                "expected a #module header, found: {}",
                header.trim()
            ));
        };
        let length: usize = length.parse().map_err(|_| {
            format!("bundle header for {name} has an invalid byte length: {length}")
        })?;
        if after.len() < length {
            return Err(format!(
                "bundle header for {name} declares {length} bytes but only {} remain",
                after.len()
            ));
        }
        if !after.is_char_boundary(length) {
            return Err(format!(
                "bundle header for {name} ends inside a multi-byte character"
            ));
        }
        if parts.iter().any(|part| part.name == *name) {
            return Err(format!("duplicate module in bundle: {name}"));
        }
        parts.push(BundlePart {
            name: (*name).to_string(),
            source: after[..length].to_string(),
        });
        rest = &after[length..];
    }
    if parts.is_empty() {
        return Err("bundle contains no parts".into());
    }
    Ok(parts)
}

/// Link a bundle into one program source.
pub fn link(bundle: &str) -> Result<String, String> {
    link_reading(bundle, Reading::NOW).map(|linked| linked.source)
}

/// One linked program source and the earliest release line that reads every
/// source-expanded form (`repeat::expand`) used to produce it (finding D089).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Linked {
    pub(crate) source: String,
    pub(crate) first_release: Release,
}

/// How a line of releases linked a bundle, as far as the lines differ
/// (finding D088). The reactive loader reads a bundle as the newest release
/// that could load it linked it (`Readings` in reactive.rs), and restores a
/// save as the releases that could have written it read it.
///
/// Each minor that added a clause word kept it by position, so that a
/// module could still declare it, from that minor on (`tag_offsets`):
/// `changed` in `reopened by` from 1.1.0, `resolve` and `materialized` from
/// 1.3.0, and `irreversible strict`, `withdraw every` and `because once`
/// from 1.4.0. Before that minor a module's word was its own wherever it
/// stood. 1.2.0 reserved `irreversible` and `forecloses` and kept a
/// module's `hold` and `release` bare before a `because`; 1.4.0 read
/// `only_if(…)` as the form.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Reading {
    /// The line of releases whose linking this is.
    line: Release,
    hold_words: HoldWords,
    /// Whether `irreversible` and `forecloses` are reserved, as from 1.2.0,
    /// which made them clause words. Before 1.2.0 a module could declare
    /// them, and its references to them were its own.
    reserves_series_words: bool,
}

impl Reading {
    /// This runtime, and 1.4.1 corrected: 1.4's linking, with a module's
    /// `hold` and `release` its own.
    pub(crate) const NOW: Self = Self::V1_4.scoped();
    /// 1.4.0 and 1.4.1: a module's `hold` or `release` two words before a
    /// `because` is left bare, naming the program's where it declares one
    /// (finding D091).
    pub(crate) const V1_4: Self = Self {
        line: Release::V1_4,
        hold_words: HoldWords::Legacy,
        reserves_series_words: true,
    };
    /// 1.3.x: as 1.4, but before 1.4.0's clause words, and in a module that
    /// declares `only_if` as something other than a function, `only_if(…)`
    /// calls its flattened name, `MODULE__only_if(…)`, which the bundle's
    /// program may declare.
    pub(crate) const V1_3: Self = Self {
        line: Release::V1_3,
        ..Self::V1_4
    };
    /// 1.2.0: as 1.3, but before outcomes, so a module's `resolve` and
    /// `materialized` are its own wherever they stand.
    pub(crate) const V1_2: Self = Self {
        line: Release::V1_2,
        ..Self::V1_3
    };
    /// 1.1.0, before `hold` and `release` were effects, and a module may
    /// declare `irreversible` and `forecloses`. It is also 1.2.0 corrected
    /// as now, for a bundle 1.2.0 could load, which declares neither.
    pub(crate) const V1_1: Self = Self {
        line: Release::V1_1,
        hold_words: HoldWords::Effects,
        reserves_series_words: false,
    };
    /// rc.1 to 1.0.3: as 1.1.0, but `changed` is not yet a clause word, so a
    /// module's own `changed` is its own wherever it stands.
    pub(crate) const V1_0: Self = Self {
        line: Release::Before1_1,
        ..Self::V1_1
    };

    /// This reading with a module's `hold` and `release` its own, as this
    /// runtime reads them: bare only where they are the effects.
    pub(crate) const fn scoped(self) -> Self {
        Self {
            hold_words: HoldWords::Effects,
            ..self
        }
    }

    /// This reading with a module's `hold` or `release` two words before a
    /// `because` left bare, naming the program's where it declares one, as
    /// releases from 1.2.0 to 1.4.1 read them.
    pub(crate) const fn captured(self) -> Self {
        Self {
            hold_words: HoldWords::Legacy,
            ..self
        }
    }

    /// Whether the grammar has given `word` a meaning, as this reading reads
    /// a bundle.
    fn reserves(self, word: &str) -> bool {
        is_reserved(word)
            && (self.reserves_series_words || !matches!(word, "irreversible" | "forecloses"))
    }

    /// Whether this reading keeps the clause words that `since` added by
    /// their position.
    fn keeps(self, since: Release) -> bool {
        self.line >= since
    }
}

/// The bundle as `reading` links it, with the earliest release line that
/// reads its expanded repetition and across-members forms.
pub(crate) fn link_reading(bundle: &str, reading: Reading) -> Result<Linked, String> {
    link_with(bundle, reading)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum HoldWords {
    Legacy,
    Effects,
}

fn link_with(bundle: &str, reading: Reading) -> Result<Linked, String> {
    let mut parts = split_bundle(bundle)?;
    // Repetition 0.1 expands first, so everything downstream — the declared
    // names, the single-writer check, the rewriter — sees the statements the
    // block generated rather than the block. A part with no `for` block is
    // returned unchanged, so this is a no-op for every existing program.
    let mut first_release = Release::Before1_1;
    for part in &mut parts {
        let (expanded, part_first) =
            crate::repeat::expand_with_release(&part.source).map_err(|error| {
                if part.name.is_empty() {
                    error.clone()
                } else {
                    format!("{}: {error}", part.name)
                }
            })?;
        part.source = expanded;
        first_release = first_release.max(part_first);
    }
    if parts.len() == 1 && parts[0].name.is_empty() {
        return Ok(Linked {
            source: parts[0].source.clone(),
            first_release,
        });
    }

    let (root, modules) = parts
        .split_last()
        .ok_or_else(|| "bundle contains no program".to_string())?;
    let mut declarations: Vec<(String, Vec<String>)> = Vec::new();
    for part in modules {
        let declared = module_declarations(part, reading)?;
        declarations.push((part.name.clone(), declared));
    }
    if declared_module(&root.source).is_some() {
        return Err(format!(
            "the last bundle part ({}) is the program and must not declare a module",
            root.name
        ));
    }

    // Import edges, checked against the modules actually present.
    let mut imports: Vec<(String, Vec<String>)> = Vec::new();
    for (part, is_module) in modules
        .iter()
        .map(|part| (part, true))
        .chain(std::iter::once((root, false)))
    {
        let used = used_modules(&part.source)?;
        for name in &used {
            if !declarations.iter().any(|(module, _)| module == name) {
                return Err(format!(
                    "{} imports a module that is not in the bundle: {name}",
                    describe(part, is_module)
                ));
            }
            if *name == part.name {
                return Err(format!("{} imports itself", describe(part, is_module)));
            }
        }
        imports.push((part.name.clone(), used));
    }
    let order = topological_order(&imports, modules)?;

    let mut linked = String::new();
    let mut writes: Vec<(String, PartWrites)> = Vec::new();
    for name in &order {
        let part = modules
            .iter()
            .find(|part| part.name == *name)
            .expect("ordered module is present");
        let declared = declarations
            .iter()
            .find(|(module, _)| module == name)
            .map(|(_, declared)| declared.as_slice())
            .expect("ordered module was checked");
        // The record of who declared what belongs in the artifact, not in a
        // side channel: a reader of the linked text sees it too.
        linked.push_str(&format!(
            "origin {name};
"
        ));
        let rewritten = rewrite(part, Some(name), declared, &declarations, reading)?;
        let written = part_writes(&rewritten).map_err(|error| format!("module {name}: {error}"))?;
        writes.push((format!("module {name}"), written));
        linked.push_str(&terminated(&rewritten));
        if !linked.ends_with('\n') {
            linked.push('\n');
        }
    }
    if !root.name.is_empty() {
        linked.push_str(&format!(
            "origin {};
",
            root.name
        ));
    }
    let rewritten = rewrite(root, None, &[], &declarations, reading)?;
    let label = describe(root, false);
    let written = part_writes(&rewritten).map_err(|error| format!("{label}: {error}"))?;
    writes.push((label, written));
    linked.push_str(&rewritten);
    check_single_writer(&writes)?;
    Ok(Linked {
        source: linked,
        first_release,
    })
}

/// A module's text with its last statement ended by `;`. The loader reads a
/// last statement without one only at the end of the program, and in the
/// linked text a module is followed by the next part's `origin` line. The
/// `;` goes right after the statement's last word, before any comment, so no
/// line moves.
fn terminated(text: &str) -> String {
    let Some(&(start, end)) = statements_of(text).last() else {
        return text.to_string();
    };
    if text[..end].ends_with(';') {
        return text.to_string();
    }
    let end = start + blank_comments(&text[start..end]).trim_end().len();
    format!("{};{}", &text[..end], &text[end..])
}

/// How a part is named in diagnostics. The program carries a name too (its
/// file stem), so rootness has to be passed in rather than guessed from it.
fn describe(part: &BundlePart, module: bool) -> String {
    match (module, part.name.is_empty()) {
        (true, _) => format!("module {}", part.name),
        (false, true) => "the program".into(),
        (false, false) => format!("the program {}", part.name),
    }
}

/// The names a module declares, after checking that it only declares.
fn module_declarations(part: &BundlePart, reading: Reading) -> Result<Vec<String>, String> {
    let header = declared_module(&part.source).ok_or_else(|| {
        format!(
            "bundle part {} must begin with `module {};`",
            part.name, part.name
        )
    })?;
    if header != part.name {
        return Err(format!(
            "bundle part {} declares `module {header};`",
            part.name
        ));
    }
    let program = crate::parser::parse(&strip_headers(&part.source))
        .map_err(|message| format!("module {}: {message}", part.name))?;
    let mut declared = Vec::new();
    let mut parameters: Vec<(String, String)> = Vec::new();
    for statement in &program.statements {
        let declares_function = matches!(statement, Statement::Reactive(Directive::Function(_)));
        let name = match statement {
            Statement::Claim { name } => Some(name.clone()),
            Statement::Evidence { name, .. } => Some(name.clone()),
            Statement::Caveat { name, .. } => Some(name.clone()),
            Statement::Rule { name, .. } => Some(name.clone()),
            Statement::Reactive(directive) => match directive {
                Directive::Function(function) => {
                    for parameter in &function.parameters {
                        parameters.push((parameter.clone(), function.name.clone()));
                    }
                    Some(function.name.clone())
                }
                Directive::Procedure(procedure) => {
                    for parameter in &procedure.parameters {
                        parameters.push((parameter.clone(), procedure.name.clone()));
                    }
                    for parameter in &procedure.symbol_parameters {
                        parameters.push((parameter.name.clone(), procedure.name.clone()));
                    }
                    Some(procedure.name.clone())
                }
                Directive::Event {
                    name,
                    parameters: declared_parameters,
                } => {
                    for parameter in declared_parameters {
                        parameters.push((parameter.name.clone(), name.clone()));
                    }
                    Some(name.clone())
                }
                // Who may send an event is the program's to say, as its
                // budget is: spec/caveat-agents-0.1.md.
                Directive::Agent { name, .. } => {
                    return Err(format!(
                        "module {} declares agent {name}; agents are declared by the program, not by a module",
                        part.name
                    ));
                }
                // An event's work is counted across the whole program:
                // spec/caveat-routed-work-0.1.md.
                Directive::RoutedWork => {
                    return Err(format!(
                        "module {} declares `work skips other routes;`; how an event's work is counted is the program's to say, not a module's",
                        part.name
                    ));
                }
                Directive::State { name, .. }
                | Directive::Readings { name, .. }
                | Directive::Decisions { name, .. }
                | Directive::Define { name, .. }
                | Directive::Threshold { name, .. }
                | Directive::Control { name, .. } => Some(name.clone()),
                // Respond or project, but introduce no name of their own.
                Directive::Rule(_)
                | Directive::Renewable { .. }
                | Directive::JournalWindow { .. }
                | Directive::Identifiers { .. }
                | Directive::Binding(_)
                | Directive::Cue(_)
                | Directive::Clock(_) => None,
            },
            // The world's nouns. A module may declare them so that a
            // `for KIND` block has a kind to iterate in its own part; the
            // kind itself is a type tag like `consequence material`, not a
            // symbol, so it is not namespaced.
            Statement::Place { name, .. } => Some(name.clone()),
            Statement::Entity { name, .. } => Some(name.clone()),
            // Declare nothing, but are allowed to appear.
            Statement::Connect { .. }
            | Statement::Relate { .. }
            | Statement::Display { .. }
            | Statement::Presentation(_) => None,
            Statement::Budget { .. } => {
                return Err(format!(
                    "module {} declares a budget; attention is spent by the program, not by a module",
                    part.name
                ));
            }
            // Not an executing statement, so it needs its own reason: the
            // linker records where a part's declarations came from, and a
            // module that set its own could name a part that did not write it.
            Statement::Origin { part: claimed } => {
                return Err(format!(
                    "module {} declares `origin {claimed};`; the linker records a part's origin",
                    part.name
                ));
            }
            other => {
                return Err(format!(
                    "module {} contains {}, which executes; a module may only declare",
                    part.name,
                    statement_kind(other)
                ));
            }
        };
        if let Some(name) = name {
            if name.contains(FLAT) {
                return Err(format!(
                    "module {} declares {name}; `{FLAT}` is reserved for linked names",
                    part.name
                ));
            }
            if reading.reserves(&name) {
                return Err(format!(
                    "module {} declares {name}, which the grammar already uses",
                    part.name
                ));
            }
            if is_callable(&name) && !declares_function {
                return Err(format!(
                    "module {} declares {name}, which is already a function; a module may shadow it with `fn {name}(...)` but not with another kind of name",
                    part.name
                ));
            }
            if declared.contains(&name) {
                return Err(format!("module {} declares {name} twice", part.name));
            }
            declared.push(name);
        }
    }
    // Rewriting is lexical, so a declared name that is also a parameter would
    // be rewritten inside the body and fuse the parameter with the
    // declaration. Refuse rather than silently rename one into the other.
    for (parameter, owner) in &parameters {
        if declared.contains(parameter) {
            return Err(format!(
                "module {} declares {parameter} and also takes it as a parameter of {owner}; rename one",
                part.name
            ));
        }
    }
    Ok(declared)
}

/// What a part writes: state cells it assigns, and host bindings it projects.
/// Collected from the rewritten text, so the names are already flat and can be
/// compared across parts.
#[derive(Default)]
struct PartWrites {
    assigned: Vec<String>,
    bound: Vec<(String, String)>,
}

fn part_writes(linked: &str) -> Result<PartWrites, String> {
    let program = crate::parser::parse(linked)?;
    let mut writes = PartWrites::default();
    for statement in &program.statements {
        let Statement::Reactive(directive) = statement else {
            continue;
        };
        match directive {
            Directive::Rule(rule) => collect_assignment(&rule.effect, &mut writes.assigned),
            Directive::Procedure(procedure) => {
                for step in &procedure.body {
                    collect_assignment(&step.effect, &mut writes.assigned);
                }
            }
            Directive::Binding(binding) => {
                // A part may cascade over one property as many times as it
                // likes; that order is the one the author wrote. Record it
                // once so only a second *part* counts as a conflict.
                let bound = (binding.target.clone(), binding.property.clone());
                if !writes.bound.contains(&bound) {
                    writes.bound.push(bound);
                }
            }
            _ => {}
        }
    }
    Ok(writes)
}

fn collect_assignment(effect: &crate::reactive::Effect, assigned: &mut Vec<String>) {
    if let crate::reactive::Effect::Set { name, .. } | crate::reactive::Effect::Unset { name } =
        effect
    {
        if !assigned.contains(name) {
            assigned.push(name.clone());
        }
    }
}

/// Refuse a state cell or a host binding written by more than one part.
///
/// Within a part, order is what the author wrote: `on` rules fire in source
/// order and the last matching `bind` wins. Across parts the order is the
/// linker's topological one, which nobody authored, so letting two parts write
/// the same name would hand the outcome to an ordering decision the author
/// never made. See spec/caveat-0.5-draft.md section 8.
fn check_single_writer(writes: &[(String, PartWrites)]) -> Result<(), String> {
    let mut cells: Vec<(&str, &str)> = Vec::new();
    let mut bindings: Vec<((&str, &str), &str)> = Vec::new();
    for (part, written) in writes {
        for cell in &written.assigned {
            if let Some((_, owner)) = cells.iter().find(|(name, _)| *name == cell) {
                return Err(format!(
                    "{cell} is assigned by both {owner} and {part}; a state cell is written by one part"
                ));
            }
            cells.push((cell, part));
        }
        for (target, property) in &written.bound {
            let key = (target.as_str(), property.as_str());
            if let Some((_, owner)) = bindings.iter().find(|(bound, _)| *bound == key) {
                return Err(format!(
                    "{target}.{property} is bound by both {owner} and {part}; a binding is written by one part"
                ));
            }
            bindings.push((key, part));
        }
    }
    Ok(())
}

/// A short name for a statement, used only in link diagnostics.
fn statement_kind(statement: &Statement) -> &'static str {
    match statement {
        Statement::Attention { .. } => "an attention statement",
        Statement::Examine { .. } => "an examination",
        Statement::Inspect { .. } => "an inspection",
        Statement::Infer { .. } => "an inference",
        Statement::Select { .. } => "a selection",
        Statement::Converge { .. } => "a convergence",
        Statement::Commit { .. } => "a commitment",
        Statement::Reopen { .. } => "a reopening",
        Statement::StartAt { .. } => "a starting place",
        Statement::Budget { .. } => "a budget",
        _ => "a statement that draft 0.5 does not allow in a module",
    }
}

/// Byte ranges of each `;`-terminated statement. Strings, comments and
/// procedure braces follow the same rules as the parser's own scanner, so a
/// semicolon inside quoted text or inside an effect body does not end a
/// statement here either.
///
/// Like the parser, this counts `{` and `}` only in a statement whose first
/// word is `proc`, where every brace counts (parser.rs `scan_statements_at`),
/// even a `{` right after `proc`. A `for` block's braces count too, since
/// Repetition 0.1 expands the block before the parser reads it, and the
/// statements in its body are read as the parser reads them once expanded.
/// A block is a statement whose first word is `for`, ended by whitespace or a
/// comment, as Repetition reads its words (`statement_words`), so the `{` in
/// `for{ supports c;`, about an evidence named `for{`, is text. A brace in
/// any other statement is not syntax, so it does not keep the `;` from ending
/// the statement. In a block's body, a `}` in such a statement closes the
/// body unless it closes a `{` earlier in the same statement, so a pair such
/// as `see{appendix}b` in unquoted provenance stays text. A `{` the statement
/// leaves open pairs with no `}` in a later one, and Repetition refuses it
/// (`block_braces`).
pub(crate) fn statement_spans(source: &str) -> Vec<(usize, usize)> {
    let mut spans = Vec::new();
    read_statements(source, |read| {
        if let Read::Statement(start, end) = read {
            spans.push((start, end));
        }
    });
    spans
}

/// Where a `for` block statement's body opens and closes, as
/// `statement_spans` reads the statement, and the first `{` in the body that
/// its own statement does not close. A brace in unquoted text pairs only
/// within its statement, so such a `{` is refused (Repetition 0.1 section 2).
#[derive(Default)]
pub(crate) struct BlockBraces {
    /// The `{` that opens the body.
    pub(crate) open: Option<usize>,
    /// The first `}` after it that closes no `{` earlier in its statement.
    pub(crate) close: Option<usize>,
    /// Where the body statement that `close` ends begins, when that `}`
    /// comes after a statement's text and before its `;`, as in `from a}b;`
    /// or the body's last statement without its `;`.
    pub(crate) ends_statement: Option<usize>,
    /// The first `{` of a body statement that is text and still open at the
    /// `;` that ends the statement, before the body closes.
    pub(crate) unclosed: Option<usize>,
}

/// Read a `for` block statement's braces, as `statement_spans` reads them.
pub(crate) fn block_braces(statement: &str) -> BlockBraces {
    let mut braces = BlockBraces::default();
    let mut depth = 0usize;
    read_statements(statement, |read| match read {
        Read::BodyOpens(at) => {
            depth += 1;
            braces.open.get_or_insert(at);
        }
        Read::BodyCloses(at, ended) => {
            if depth == 1 && braces.close.is_none() {
                braces.close = Some(at);
                braces.ends_statement = ended;
            }
            depth = depth.saturating_sub(1);
        }
        Read::Unclosed(at) if braces.close.is_none() => {
            braces.unclosed.get_or_insert(at);
        }
        Read::Unclosed(_) | Read::Statement(..) => {}
    });
    braces
}

/// What the statement reader finds, in source order.
enum Read {
    /// A top-level statement's range, its `;` included.
    Statement(usize, usize),
    /// The `{` that opens a `for` block's body.
    BodyOpens(usize),
    /// The `}` that closes a `for` block's body, and where the body
    /// statement it ends begins, if its text comes before that `}`.
    BodyCloses(usize, Option<usize>),
    /// At the `;` that ends a statement in a `for` block's body, the first
    /// `{` of its unquoted text that the statement did not close.
    Unclosed(usize),
}

/// The reader behind `statement_spans` and `block_braces`.
fn read_statements(source: &str, mut found: impl FnMut(Read)) {
    let mut start = None;
    // The bodies open around the current character, innermost last: None for
    // a procedure's, in which every brace counts, and for a `for` block's
    // the statement its body interrupted, which resumes when it closes.
    let mut bodies: Vec<Option<(Option<usize>, Option<usize>)>> = Vec::new();
    // Outside a procedure's body, the statement being read, at the top level
    // or in a block's body: where it starts, and where its first word ends.
    let (mut statement, mut first_end) = (None, None);
    // Where the `{`s in that statement that are text and not yet closed by a
    // `}` are. Only a statement that is neither a `proc` nor a `for` has any,
    // so the block statement a closed body resumes has none.
    let mut text_braces: Vec<usize> = Vec::new();
    let mut chars = source.char_indices().peekable();
    while let Some((index, ch)) = chars.next() {
        let in_procedure = bodies.last() == Some(&None);
        if ch == '"' {
            start.get_or_insert(index);
            if !in_procedure {
                statement.get_or_insert(index);
            }
            let mut escaped = false;
            for (_, ch) in chars.by_ref() {
                if escaped {
                    escaped = false;
                } else if ch == '\\' {
                    escaped = true;
                } else if ch == '"' {
                    break;
                }
            }
            continue;
        }
        if ch == '#' || (ch == '/' && chars.peek().map(|(_, next)| *next) == Some('/')) {
            if statement.is_some() && first_end.is_none() {
                first_end = Some(index);
            }
            for (_, ch) in chars.by_ref() {
                if ch == '\n' {
                    break;
                }
            }
            continue;
        }
        if in_procedure {
            match ch {
                '{' => bodies.push(None),
                '}' => {
                    bodies.pop();
                }
                _ => {}
            }
            continue;
        }
        if ch.is_whitespace() {
            if statement.is_some() && first_end.is_none() {
                first_end = Some(index);
            }
            continue;
        }
        let first = statement.map(|begin| &source[begin..first_end.unwrap_or(index)]);
        match (ch, first) {
            ('{', Some("proc")) => bodies.push(None),
            // `for{` is a word, and `for {` a block.
            ('{', Some("for")) if first_end.is_some() => {
                bodies.push(Some((statement.take(), first_end.take())));
                found(Read::BodyOpens(index));
                continue;
            }
            ('{', _) => text_braces.push(index),
            ('}', _) if !text_braces.is_empty() => {
                text_braces.pop();
            }
            ('}', _) if !bodies.is_empty() => {
                let ended = statement;
                if let Some(Some(interrupted)) = bodies.pop() {
                    (statement, first_end) = interrupted;
                }
                found(Read::BodyCloses(index, ended));
                continue;
            }
            (';', _) => {
                if bodies.is_empty() {
                    if let Some(begin) = start.take() {
                        found(Read::Statement(begin, index + 1));
                    }
                } else if let Some(open) = text_braces.first() {
                    found(Read::Unclosed(*open));
                }
                (statement, first_end) = (None, None);
                text_braces.clear();
                continue;
            }
            _ => {}
        }
        start.get_or_insert(index);
        statement.get_or_insert(index);
    }
}

/// Each statement's range, and a last statement without its `;`, which the
/// parser reads as well (parser.rs `scan_statements_at`).
pub(crate) fn statements_of(text: &str) -> Vec<(usize, usize)> {
    let mut spans = statement_spans(text);
    spans.extend(tail(text, &spans));
    spans
}

/// The range of what follows the last `;`-terminated statement, from its
/// first word, when anything other than whitespace, comments and empty
/// statements does. The parser reads each `;` with nothing before it as an
/// empty statement, and begins the last statement at its first word.
fn tail(text: &str, spans: &[(usize, usize)]) -> Option<(usize, usize)> {
    let after = spans.last().map_or(0, |(_, end)| *end);
    let first = blank_comments(&text[after..]).find(|ch: char| !ch.is_whitespace() && ch != ';')?;
    Some((after + first, text.len()))
}

/// The words of a statement as the parser splits them: at whitespace, with
/// each comment read as whitespace, so a comment is no word and ends the word
/// it touches (parser.rs `scan_statements_at`).
pub(crate) fn statement_words(text: &str) -> Vec<&str> {
    let text = text.trim_end_matches(';');
    let code = blank_comments(text);
    word_offsets(&code)
        .map(|(offset, word)| &text[offset..offset + word.len()])
        .collect()
}

/// A statement with each comment replaced by spaces, byte for byte, so a
/// word's range in it is its range in the statement. The loader reads a
/// statement with its comments blanked the same way (parser.rs
/// `scan_statements_at`).
pub(crate) fn blank_comments(statement: &str) -> String {
    let mut out = String::with_capacity(statement.len());
    let (mut quoted, mut escaped, mut comment) = (false, false, false);
    let mut chars = statement.chars().peekable();
    while let Some(ch) = chars.next() {
        if comment {
            if ch == '\n' {
                comment = false;
                out.push('\n');
            } else {
                out.push_str(&" ".repeat(ch.len_utf8()));
            }
        } else if quoted {
            out.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                quoted = false;
            }
        } else if ch == '#' || (ch == '/' && chars.peek() == Some(&'/')) {
            comment = true;
            out.push(' ');
        } else {
            quoted = ch == '"';
            out.push(ch);
        }
    }
    out
}

/// The name in a leading `module NAME;` statement, if there is one.
fn declared_module(source: &str) -> Option<String> {
    let (start, end) = *statements_of(source).first()?;
    match statement_words(&source[start..end]).as_slice() {
        ["module", name] => Some((*name).to_string()),
        _ => None,
    }
}

/// Every module named by a `use NAME;` statement, in source order.
fn used_modules(source: &str) -> Result<Vec<String>, String> {
    let mut used = Vec::new();
    for (start, end) in statements_of(source) {
        if let ["use", name] = statement_words(&source[start..end]).as_slice() {
            check_module_name(name)?;
            if used.iter().any(|existing| existing == name) {
                return Err(format!("duplicate import of {name}"));
            }
            used.push((*name).to_string());
        }
    }
    Ok(used)
}

/// A module name is a plain identifier. `load` turns one into a file path, so
/// anything that could name a directory, a parent, or a drive is rejected here
/// rather than at the filesystem.
fn check_module_name(name: &str) -> Result<(), String> {
    let mut chars = name.chars();
    let valid = chars.next().is_some_and(is_identifier_start) && chars.all(is_identifier_char);
    if !valid {
        return Err(format!("{name} is not a module name"));
    }
    if name.contains(FLAT) {
        return Err(format!(
            "module {name} contains `{FLAT}`, which is reserved for linked names"
        ));
    }
    Ok(())
}

/// Byte offsets of words that name an open-ended tag rather than a symbol.
///
/// An entity's kind is author-chosen, so it cannot be a reserved word; the
/// only thing that distinguishes `reef` in `kind reef` from a reference is
/// where it sits. spec/caveat-0.5-draft.md section 1 says a kind is a type tag
/// and is not namespaced, and this is what makes that true.
fn tag_offsets(source: &str, reading: Reading) -> Vec<usize> {
    let code = blank_noncode(source);
    let mut offsets = Vec::new();
    for (start, end) in statements_of(&code) {
        let words: Vec<(usize, &str)> = word_offsets(&code[start..end])
            .map(|(offset, word)| (start + offset, word))
            .collect();
        let shape: Vec<&str> = words.iter().map(|(_, word)| *word).collect();
        let tag = match shape.as_slice() {
            ["entity", _, "kind", _, "at", _] => Some(3),
            ["place", _, "kind", _] => Some(3),
            _ => None,
        };
        if let Some(index) = tag {
            offsets.push(words[index].0);
        }
        // `window N` takes a limit's place (spec/caveat-windows-0.1.md,
        // spec/caveat-decision-windows-0.1.md), at a fixed position, because a
        // history may itself be named `window`. `journal window N` is two
        // clause words.
        let window = match shape.as_slice() {
            ["readings", _, "from", _, "window", _] => &[4][..],
            ["decisions", _, "window", _, ..] => &[2][..],
            ["renewable", _, "window", _] => &[2][..],
            ["journal", "window", _] => &[0, 1][..],
            _ => &[][..],
        };
        offsets.extend(window.iter().map(|&index| words[index].0));
        // `reopened by changed STREAM` (spec/caveat-changed-triggers-0.1.md):
        // `changed` leads a trigger only when a stream follows it, so a module
        // may still name a stream `changed`. This mirrors the parser's split
        // of the trigger list at commas, as 1.1.0 to 1.4.1 linked it: a
        // trigger ends at a word that ends in `,` or `;`. The parser also
        // splits at a comma that starts a word, so `changed ,r` keeps
        // `changed` bare, naming the program's stream `changed`. Before
        // 1.1.0, `changed` was not a clause word.
        if reading.keeps(Release::V1_1) {
            let trigger_start = match shape.as_slice() {
                ["decisions", _, "limit" | "window", _, "reopened", "by", ..] => Some(6),
                ["decisions", _, "window", _, ..] => shape[4..]
                    .windows(2)
                    .position(|pair| pair == ["reopened", "by"])
                    .map(|pos| pos + 6),
                _ => None,
            };
            if let Some(trigger_start) = trigger_start {
                let mut trigger: Vec<(usize, &str)> = Vec::new();
                for &(offset, word) in &words[trigger_start..] {
                    trigger.push((offset, word));
                    let last = word.ends_with(',') || word.ends_with(';');
                    if last || offset == words[words.len() - 1].0 {
                        if matches!(trigger.len(), 2 | 4) && trigger[0].1 == "changed" {
                            offsets.push(trigger[0].0);
                        }
                        trigger.clear();
                    }
                }
            }
        }
        // `threshold NAME = NUMBER` (spec/caveat-thresholds-0.1.md) came
        // after modules, so a module may still declare a state `threshold`.
        // The statement word leads a four-word statement whose third is `=`.
        // It came after 1.4.1, but no release read a statement that starts
        // so, so every reading keeps it.
        if let ["threshold", _, "=", _] = shape.as_slice() {
            offsets.push(words[0].0);
        }
        // `irreversible strict` (spec/caveat-strict-irreversible-0.1.md)
        // came after modules, so a module may still declare `strict`. The
        // clause word sits straight after `irreversible`.
        if reading.keeps(Release::V1_4)
            && matches!(
                shape.as_slice(),
                ["decisions", _, "limit", _, "irreversible", "strict", ..]
            )
        {
            offsets.push(words[5].0);
        }
        // `hold SERIES because …` and `release SERIES because …`
        // (spec/caveat-holds-0.1.md) came after modules, so a module may
        // still declare `hold` or `release`. The verb is two words before a
        // `because`; a name used there is the series, one word before.
        if matches!(reading.hold_words, HoldWords::Legacy) {
            for (index, (offset, word)) in words.iter().enumerate() {
                if matches!(*word, "hold" | "release")
                    && words
                        .get(index + 2)
                        .is_some_and(|(_, next)| *next == "because")
                {
                    offsets.push(*offset);
                }
            }
        }
        // `resolve SERIES = … because … [materialized C, …]`
        // (spec/caveat-outcomes-0.1.md) came after modules, so a module may
        // still declare `resolve` or `materialized`. The verb comes before a
        // name and `=`, or before `revision(`; `materialized` is the clause
        // word after its `because`. Before 1.3.0 they were a module's own.
        let outcomes = if reading.keeps(Release::V1_3) {
            &words[..]
        } else {
            &[]
        };
        let mut resolving = false;
        let mut after_because = false;
        for (index, (offset, word)) in outcomes.iter().enumerate() {
            if *word == "resolve"
                && (words.get(index + 2).is_some_and(|(_, next)| *next == "=")
                    || words.get(index + 1).is_some_and(|(_, next)| {
                        next.starts_with("revision(") || *next == "revision"
                    }))
            {
                offsets.push(*offset);
                resolving = true;
                after_because = false;
            } else if resolving && *word == "because" {
                after_because = true;
            } else if resolving && after_because && *word == "materialized" {
                offsets.push(*offset);
            }
        }
        // `withdraw every NAME because …` and `retaining C because once E`
        // (spec/caveat-untrusted-sources-0.1.md) came after modules, so a
        // module may still declare `every` or `once`. `every` is the word
        // after `withdraw` when a name and `because` follow it; `once` is the
        // word after a retained caveat's `because` when a name follows it and
        // ends the item. Before 1.4.0 they were a module's own.
        let untrusted = if reading.keeps(Release::V1_4) {
            &words[..]
        } else {
            &[]
        };
        let mut retaining = false;
        for (index, (offset, word)) in untrusted.iter().enumerate() {
            let next = |step: usize| words.get(index + step).map(|(_, word)| *word);
            if *word == "every"
                && index > 0
                && words[index - 1].1 == "withdraw"
                && next(2) == Some("because")
            {
                offsets.push(*offset);
            }
            if *word == "retaining" {
                retaining = true;
            } else if retaining
                && *word == "once"
                && index > 0
                && words[index - 1].1 == "because"
                && next(1).is_some_and(|name| {
                    name.ends_with(',') || next(2).is_none_or(|after| after.starts_with(','))
                })
            {
                offsets.push(*offset);
            }
        }
        // `state NAME = <expr> min N max N` ends in a fixed four words, so the
        // bounds keywords are known by position. They share their names with
        // prelude functions, which a module may legitimately call in the
        // expression part of the same statement.
        if shape.first() == Some(&"state") && shape.len() >= 4 {
            let bounds = shape.len() - 4;
            if shape[bounds] == "min" && shape[bounds + 2] == "max" {
                offsets.push(words[bounds].0);
                offsets.push(words[bounds + 2].0);
            }
        }
        // The other three declarations that carry a clause keyword have no
        // expression part at all: an event is a comma-separated list of
        // `NAME min NUMBER max NUMBER`, a clock is `EVENT every STEP [integer]`, a
        // control is `NAME = EVENT [reset]`. Nothing else in those statements
        // can be written as one of these words, so every occurrence is the
        // clause keyword and none of them may be substituted. `state` needs
        // the positional rule above instead, because its expression part may
        // legitimately call a module's own `min`.
        let clause: &[&str] = match shape.first().copied() {
            Some("event") => &["min", "max"],
            Some("clock") => &["every", "integer"],
            Some("control") => &["reset"],
            _ => &[],
        };
        if !clause.is_empty() {
            for (offset, word) in &words {
                if clause.contains(&word.trim_end_matches(';')) {
                    offsets.push(*offset);
                }
            }
        }
    }
    if code.contains("unset")
        || code.contains("any")
        || code.contains("reinstate")
        || matches!(reading.hold_words, HoldWords::Effects)
    {
        offsets.extend(parsed_keyword_offsets(source, reading.hold_words));
    }
    offsets
}

/// `unset` in declarations and effects, `any` leading an evidence trigger
/// (`reopened by any evidence supporting|opposing|on CLAIM`), and
/// `hold`/`release` effects in the corrected linker, read with exact UTF-8 byte
/// offsets. Ordinary references retain their module scope, including
/// `state n= unset`, `f( unset )`, and streams named `any`.
fn parsed_keyword_offsets(source: &str, hold_words: HoldWords) -> Vec<usize> {
    // Keep strings for the parser, and preserve every byte offset, including
    // after non-ASCII text in comments and strings.
    let code = blank_comments(source);
    let mut offsets = Vec::new();
    for (start, end) in statements_of(&code) {
        let statement = code[start..end]
            .strip_suffix(';')
            .unwrap_or(&code[start..end]);
        let spans = crate::reactive::syntax_word_spans(statement);
        let first = spans.first().map(|(from, to)| &statement[*from..*to]);
        if first == Some("state")
            && spans
                .get(2)
                .is_some_and(|(from, to)| &statement[*from..*to] == "unset")
            && matches!(
                crate::reactive::parse_directive(statement),
                Some(Ok(Directive::State { unset: true, .. }))
            )
        {
            offsets.push(start + spans[2].0);
        } else if first == Some("decisions") && statement.contains("any") {
            for offset in evidence_trigger_any_offsets(statement, &spans) {
                offsets.push(start + offset);
            }
        } else if first == Some("on") {
            if let Some(offset) = effect_keyword_offset(statement, 2, hold_words) {
                offsets.push(start + offset);
            }
        } else if first == Some("proc") {
            // Match parse_procedure's body boundaries, then scan each step
            // as a statement, including a last step without its semicolon.
            let Some(open) = statement.find('{') else {
                continue;
            };
            let Some(body) = statement[open + 1..].trim_end().strip_suffix('}') else {
                continue;
            };
            for (step_start, step_end) in statements_of(body) {
                let step = body[step_start..step_end]
                    .strip_suffix(';')
                    .unwrap_or(&body[step_start..step_end]);
                if let Some(offset) = effect_keyword_offset(step, 0, hold_words) {
                    offsets.push(start + open + 1 + step_start + offset);
                }
            }
        }
    }
    offsets
}

fn effect_keyword_offset(statement: &str, skip: usize, hold_words: HoldWords) -> Option<usize> {
    let spans = crate::reactive::syntax_word_spans(statement);
    let words = spans
        .get(skip..)?
        .iter()
        .map(|(start, end)| &statement[*start..*end])
        .collect::<Vec<_>>();
    let effect = crate::reactive::complete_effect_at(&words)?;
    (matches!(words[effect], "unset" | "reinstate")
        || matches!(hold_words, HoldWords::Effects) && matches!(words[effect], "hold" | "release"))
    .then_some(spans[skip + effect].0)
}

/// Byte offsets of `any` leading an evidence trigger inside a `decisions`
/// statement (`reopened by any evidence supporting|opposing|on CLAIM`),
/// including when CLAIM is module-qualified (`other::c`). A stream named `any`
/// in `reopened by any`, `any supporting c` or `changed any` is left for
/// module rewriting. See spec/caveat-evidence-triggers-0.1.md.
fn evidence_trigger_any_offsets(statement: &str, spans: &[(usize, usize)]) -> Vec<usize> {
    let mut found = Vec::new();
    if spans.len() < 10 || !matches!(&statement[spans[2].0..spans[2].1], "limit" | "window") {
        return found;
    }
    let Some(pos) = spans[4..].windows(2).position(|pair| {
        &statement[pair[0].0..pair[0].1] == "reopened" && &statement[pair[1].0..pair[1].1] == "by"
    }) else {
        return found;
    };
    let after_by = spans[4 + pos + 1].1;
    let mut offset = after_by;
    for part in statement[after_by..].split(',') {
        let part_spans = crate::reactive::syntax_word_spans(part);
        if part_spans.len() == 4
            && &part[part_spans[0].0..part_spans[0].1] == "any"
            && &part[part_spans[1].0..part_spans[1].1] == "evidence"
            && matches!(
                &part[part_spans[2].0..part_spans[2].1],
                "supporting" | "opposing" | "on"
            )
        {
            found.push(offset + part_spans[0].0);
        }
        offset += part.len() + 1;
    }
    found
}

/// Words of a statement with their byte offsets.
fn word_offsets(text: &str) -> impl Iterator<Item = (usize, &str)> {
    text.split_whitespace()
        .map(move |word| (word.as_ptr() as usize - text.as_ptr() as usize, word))
}

/// Replace the contents of comments and quoted text with spaces, keeping every
/// byte offset. Shape matching then cannot be thrown off by either.
fn blank_noncode(source: &str) -> String {
    let mut out: Vec<char> = source.chars().collect();
    let offsets: Vec<usize> = source.char_indices().map(|(index, _)| index).collect();
    let blank = |from: usize, to: usize, out: &mut Vec<char>| {
        for (position, offset) in offsets.iter().enumerate() {
            if *offset >= from && *offset < to && out[position] != '\n' {
                out[position] = ' ';
            }
        }
    };
    let mut chars = source.char_indices().peekable();
    while let Some((index, ch)) = chars.next() {
        if ch == '"' {
            let mut escaped = false;
            let mut end = index + ch.len_utf8();
            for (next, ch) in chars.by_ref() {
                end = next + ch.len_utf8();
                if escaped {
                    escaped = false;
                } else if ch == '\\' {
                    escaped = true;
                } else if ch == '"' {
                    break;
                }
            }
            blank(index, end, &mut out);
        } else if ch == '#' || (ch == '/' && chars.peek().map(|(_, next)| *next) == Some('/')) {
            let mut end = index + ch.len_utf8();
            for (next, ch) in chars.by_ref() {
                if ch == '\n' {
                    break;
                }
                end = next + ch.len_utf8();
            }
            blank(index, end, &mut out);
        }
    }
    out.into_iter().collect()
}

/// Blank out `module NAME;` and `use NAME;` statements. They are link-time
/// declarations, not program statements, so the evaluator must never see them.
/// Their bytes become spaces rather than disappearing, which keeps every later
/// statement at the line and column the author wrote *within its own part*.
/// Concatenation then shifts whole parts, which `SourceMap` undoes.
fn strip_headers(source: &str) -> String {
    let mut out: Vec<char> = source.chars().collect();
    let offsets: Vec<usize> = source.char_indices().map(|(index, _)| index).collect();
    for (start, end) in statements_of(source) {
        let words = statement_words(&source[start..end]);
        if !matches!(words.as_slice(), ["module", _] | ["use", _]) {
            continue;
        }
        for (position, offset) in offsets.iter().enumerate() {
            if *offset >= start && *offset < end && out[position] != '\n' {
                out[position] = ' ';
            }
        }
    }
    out.into_iter().collect()
}

/// Modules in dependency order. Rejects cycles by name.
fn topological_order(
    imports: &[(String, Vec<String>)],
    modules: &[BundlePart],
) -> Result<Vec<String>, String> {
    let mut order: Vec<String> = Vec::new();
    let mut visiting: Vec<String> = Vec::new();
    for part in modules {
        visit(&part.name, imports, &mut order, &mut visiting)?;
    }
    Ok(order)
}

fn visit(
    name: &str,
    imports: &[(String, Vec<String>)],
    order: &mut Vec<String>,
    visiting: &mut Vec<String>,
) -> Result<(), String> {
    if order.iter().any(|done| done == name) {
        return Ok(());
    }
    if visiting.iter().any(|open| open == name) {
        visiting.push(name.to_string());
        return Err(format!("import cycle: {}", visiting.join(" -> ")));
    }
    visiting.push(name.to_string());
    if let Some((_, used)) = imports.iter().find(|(module, _)| module == name) {
        for dependency in used {
            visit(dependency, imports, order, visiting)?;
        }
    }
    visiting.pop();
    order.push(name.to_string());
    Ok(())
}

/// Rewrite one part's identifiers. `module` is None for the program, whose own
/// names stay bare.
fn rewrite(
    part: &BundlePart,
    module: Option<&str>,
    declared: &[String],
    declarations: &[(String, Vec<String>)],
    reading: Reading,
) -> Result<String, String> {
    let imported = used_modules(&part.source)?;
    let stripped = strip_headers(&part.source);
    let tags = tag_offsets(&stripped, reading);
    // Like other intrinsics, a module's own function may shadow elapsed().
    // Other declarations named elapsed coexist with the clock instead. Only
    // inspect declaration kinds for the modules where that distinction matters.
    let elapsed_is_function = module.is_some()
        && declared.iter().any(|name| name == "elapsed")
        && crate::parser::parse(&stripped)?.statements.iter().any(|statement| {
            matches!(statement, Statement::Reactive(Directive::Function(function)) if function.name == "elapsed")
        });
    // `only_if(…)` reads the form beside a state or define named only_if,
    // unless the module defines that function (spec/caveat-only-if-0.1.md),
    // or the bundle is read as before 1.4.0.
    let only_if_is_function = module.is_some()
        && declared.iter().any(|name| name == "only_if")
        && crate::parser::parse(&stripped)?.statements.iter().any(|statement| {
            matches!(statement, Statement::Reactive(Directive::Function(function)) if function.name == "only_if")
        });
    let mut out = String::with_capacity(stripped.len());
    let mut chars = stripped.char_indices().peekable();
    let source = stripped.as_str();
    let mut previous_word = None;

    while let Some((index, ch)) = chars.next() {
        if ch == '"' {
            previous_word = None;
            out.push(ch);
            let mut escaped = false;
            for (_, ch) in chars.by_ref() {
                out.push(ch);
                if escaped {
                    escaped = false;
                } else if ch == '\\' {
                    escaped = true;
                } else if ch == '"' {
                    break;
                }
            }
            continue;
        }
        if ch == '#' || (ch == '/' && chars.peek().map(|(_, next)| *next) == Some('/')) {
            out.push(ch);
            for (_, ch) in chars.by_ref() {
                out.push(ch);
                if ch == '\n' {
                    break;
                }
            }
            continue;
        }
        if !is_identifier_start(ch) {
            if !ch.is_whitespace() {
                previous_word = None;
            }
            out.push(ch);
            continue;
        }

        // Three kinds of word are not references to a symbol, and none may be
        // rewritten. A member name after `.` — the property in
        // `bind ability.learned`, the axis in `ferry.x` — belongs to the host's
        // contract. A reserved word already has a meaning from the grammar. An
        // open-ended tag, like the kind in `entity r kind reef at h`, is named
        // by where it sits.
        let member = out.ends_with('.') || tags.contains(&index);

        let mut end = index + ch.len_utf8();
        while let Some((next, ch)) = chars.peek() {
            if is_identifier_char(*ch) {
                end = next + ch.len_utf8();
                chars.next();
            } else {
                break;
            }
        }
        let word = &source[index..end];

        // A qualified reference: WORD :: SYMBOL.
        if source[end..].starts_with("::") {
            let symbol_start = end + 2;
            let mut symbol_end = symbol_start;
            while let Some(ch) = source[symbol_end..].chars().next() {
                if (symbol_end == symbol_start && is_identifier_start(ch))
                    || (symbol_end > symbol_start && is_identifier_char(ch))
                {
                    symbol_end += ch.len_utf8();
                } else {
                    break;
                }
            }
            if symbol_end == symbol_start {
                return Err(format!(
                    "{}: `{word}::` names no symbol",
                    describe(part, module.is_some())
                ));
            }
            let symbol = &source[symbol_start..symbol_end];
            if !imported.iter().any(|used| used == word) {
                return Err(format!(
                    "{} names {word}::{symbol} without `use {word};`",
                    describe(part, module.is_some())
                ));
            }
            let Some((_, names)) = declarations.iter().find(|(module, _)| module == word) else {
                return Err(format!(
                    "{}: unknown module {word}",
                    describe(part, module.is_some())
                ));
            };
            if !names.iter().any(|declared| declared == symbol) {
                return Err(format!("module {word} does not declare {symbol}"));
            }
            out.push_str(&flat(word, symbol));
            // Skip the consumed `::SYMBOL`.
            while chars.peek().map(|(next, _)| *next < symbol_end) == Some(true) {
                chars.next();
            }
            previous_word = Some(symbol);
            continue;
        }

        // Procedure declarations/calls still name the module's procedure;
        // expression calls read the intrinsic even beside a state or define
        // named elapsed. Comments are whitespace at this grammar boundary.
        let clock_read = word == "elapsed"
            && !elapsed_is_function
            && !matches!(previous_word, Some("proc" | "call"))
            && after_trivia(&source[end..]).starts_with('(');
        let only_if_form = word == "only_if"
            && reading.keeps(Release::V1_4)
            && !only_if_is_function
            && !matches!(previous_word, Some("proc" | "call"))
            && after_trivia(&source[end..]).starts_with('(');
        match module {
            Some(module)
                if !member
                    && !clock_read
                    && !only_if_form
                    && !reading.reserves(word)
                    && declared.iter().any(|name| name == word) =>
            {
                out.push_str(&flat(module, word));
            }
            _ => out.push_str(word),
        }
        previous_word = Some(word);
    }
    Ok(out)
}

/// The next code token after whitespace and the parser's line comments.
fn after_trivia(mut source: &str) -> &str {
    loop {
        source = source.trim_start();
        if source.starts_with('#') || source.starts_with("//") {
            source = source.split_once('\n').map_or("", |(_, rest)| rest);
        } else {
            return source;
        }
    }
}

fn flat(module: &str, symbol: &str) -> String {
    format!("{module}{FLAT}{symbol}")
}

pub(crate) fn is_identifier_start(ch: char) -> bool {
    ch.is_ascii_alphabetic() || ch == '_'
}

pub(crate) fn is_identifier_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '_'
}

/// Build a bundle from ordered parts. The program is last.
pub fn bundle(parts: &[BundlePart]) -> String {
    let mut out = String::from(BUNDLE_MARKER);
    out.push('\n');
    for part in parts {
        out.push_str(&format!("#module {} {}\n", part.name, part.source.len()));
        out.push_str(&part.source);
    }
    out
}

/// Reading a program and its modules from disk.
///
/// `use weather;` resolves to `weather.cav` beside the entry file. Nothing
/// searches a wider path, and a module name is checked to be a plain
/// identifier before it becomes a filename, so source cannot reach outside the
/// directory it was loaded from.
#[cfg(not(target_arch = "wasm32"))]
pub mod disk {
    use super::{check_module_name, declared_module, used_modules, BundlePart};
    use std::path::{Path, PathBuf};

    /// Read an entry program and every module it reaches, returning a bundle.
    ///
    /// A program with no imports is returned byte-for-byte, with no bundle
    /// header, so single-file programs keep exactly the identity they have now.
    pub fn load(entry: &Path) -> Result<String, String> {
        let source = read(entry)?;
        let directory = entry.parent().unwrap_or_else(|| Path::new("."));
        let mut parts: Vec<BundlePart> = Vec::new();
        let mut pending = used_modules(&source)?;
        if pending.is_empty() {
            return Ok(source);
        }
        if let Some(name) = declared_module(&source) {
            return Err(format!(
                "{} is the program and must not declare `module {name};`",
                entry.display()
            ));
        }
        while let Some(name) = pending.pop() {
            if parts.iter().any(|part| part.name == name) {
                continue;
            }
            check_module_name(&name)?;
            let path = module_path(directory, &name);
            let module = read(&path)?;
            match declared_module(&module) {
                Some(declared) if declared == name => {}
                Some(declared) => {
                    return Err(format!(
                        "{} declares `module {declared};` but is imported as {name}",
                        path.display()
                    ))
                }
                None => {
                    return Err(format!(
                        "{} must begin with `module {name};`",
                        path.display()
                    ))
                }
            }
            pending.extend(used_modules(&module)?);
            parts.push(BundlePart {
                name,
                source: module,
            });
        }
        // Deterministic order regardless of filesystem or discovery order; the
        // linker sorts by dependency afterwards.
        parts.sort_by(|left, right| left.name.cmp(&right.name));
        parts.push(BundlePart {
            name: program_name(entry),
            source,
        });
        Ok(super::bundle(&parts))
    }

    fn module_path(directory: &Path, name: &str) -> PathBuf {
        directory.join(format!("{name}.cav"))
    }

    /// The program's part name is its file stem, which is what diagnostics and
    /// `SourceMap` report. It is a label, not an importable module name.
    fn program_name(entry: &Path) -> String {
        entry
            .file_stem()
            .map(|stem| stem.to_string_lossy().into_owned())
            .filter(|stem| !stem.is_empty())
            .unwrap_or_else(|| "program".into())
    }

    fn read(path: &Path) -> Result<String, String> {
        std::fs::read_to_string(path)
            .map_err(|error| format!("cannot read {}: {error}", path.display()))
    }
}
