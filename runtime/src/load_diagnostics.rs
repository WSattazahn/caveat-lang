//! Where a load error's unknown name is, and what it may have meant.
//!
//! Most load-time checks run on directives that no longer carry their source
//! positions, so their messages name the offending identifier but not where it
//! is. When a message names an unknown or undeclared identifier, this finds
//! its first use in the source and the closest name the source does use, and
//! adds both. It changes only the message text (docs/COMPATIBILITY.md lets
//! diagnostics change); whether the source loads is decided before it runs.

/// Phrases after which a message names the unknown identifier, and the one
/// before which it does (`X must name a declared ...`).
const AFTER: &[&str] = &[
    "unknown numeric identifier ",
    "unknown reactive commitment ",
    "unknown reactive state ",
    "unknown procedure ",
    "unknown history ",
    "unknown expression function ",
    "unknown source function ",
    "unknown citation identifier ",
    "unknown commit reason ",
    "unknown attention ",
    "unknown relation ",
    "unknown graph symbol ",
    "unknown caveat ",
    "unknown event ",
    "undeclared event ",
    "undeclared state ",
    "undeclared cue ",
    "names unknown evidence ",
    "names unknown commitment ",
    "names unknown event ",
    "names unknown reading ",
    "names unknown ",
];
const BEFORE: &str = " must name a declared ";

/// Built-in expression functions and predicates, used to suggest the right name
/// when an author misspells or guesses a function call.
const BUILTINS: &[&str] = &[
    "abs",
    "all",
    "any",
    "atan2",
    "carries",
    "carries_any",
    "ceil",
    "choose",
    "clamp",
    "committed",
    "cos",
    "elapsed",
    "examined",
    "floor",
    "fold_history",
    "grounds_of",
    "has_caveat",
    "has_sample",
    "highest",
    "history_at",
    "history_count",
    "id_text",
    "if",
    "in_basis",
    "is_set",
    "latest",
    "lowest",
    "max",
    "min",
    "number_text",
    "observed",
    "occurrence",
    "on_hold",
    "only_if",
    "outcome",
    "percent_text",
    "permission_withdrawn",
    "qualified",
    "reading",
    "reinstated",
    "reopened",
    "require",
    "resolved",
    "rests_on_withdrawn",
    "revision",
    "round",
    "sin",
    "sqrt",
    "sum",
    "text",
    "time_second_text",
    "time_text",
    "time_total_text",
    "withdrawn",
    "wrap",
];

/// Common names guessed by authors coming from general-purpose languages,
/// mapped to the Caveat built-in that answers the same question.
const BUILTIN_ALIASES: &[(&str, &str)] = &[
    ("count", "history_count"),
    ("len", "history_count"),
    ("length", "history_count"),
    ("size", "history_count"),
    ("has_reading", "has_sample"),
    ("latest_reading", "latest"),
    ("latest_sample", "latest"),
    ("is_committed", "committed"),
    ("is_reopened", "reopened"),
    ("is_resolved", "resolved"),
    ("is_withdrawn", "withdrawn"),
    ("is_observed", "observed"),
    ("is_reinstated", "reinstated"),
    ("is_on_hold", "on_hold"),
    ("caveat_of", "has_caveat"),
    ("has_any_caveat", "carries_any"),
    ("sum_of", "sum"),
];

/// Names of user-defined `fn NAME(...)` functions declared in `source`
/// (outside comments and strings). Requires `fn` at a statement boundary
/// (start of source or after `;`, `{`, or `}`) and `NAME` followed by `(`,
/// so `evidence fn from "x"` or `fn + foo` never produces false candidates.
fn declared_functions(source: &str) -> Vec<&str> {
    let bytes = source.as_bytes();
    let mut names = Vec::new();
    let mut i = 0;
    let mut at_stmt_start = true;
    while i < bytes.len() {
        let ch = bytes[i];
        if ch == b'"' {
            i += 1;
            while i < bytes.len() {
                if bytes[i] == b'\\' {
                    i = (i + 2).min(bytes.len());
                } else if bytes[i] == b'"' {
                    i += 1;
                    break;
                } else {
                    i += 1;
                }
            }
            at_stmt_start = false;
        } else if ch == b'#' || (ch == b'/' && bytes.get(i + 1) == Some(&b'/')) {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
        } else if ch.is_ascii_whitespace() {
            i += 1;
        } else if matches!(ch, b';' | b'{' | b'}') {
            at_stmt_start = true;
            i += 1;
        } else if ch.is_ascii_alphabetic() || ch == b'_' {
            let start = i;
            i += 1;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            let word = &source[start..i];
            if at_stmt_start && word == "fn" {
                let mut j = i;
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if j < bytes.len() && (bytes[j].is_ascii_alphabetic() || bytes[j] == b'_') {
                    let name_start = j;
                    j += 1;
                    while j < bytes.len() && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'_')
                    {
                        j += 1;
                    }
                    let name = &source[name_start..j];
                    let mut k = j;
                    while k < bytes.len() && bytes[k].is_ascii_whitespace() {
                        k += 1;
                    }
                    if bytes.get(k) == Some(&b'(') {
                        names.push(name);
                    }
                }
            }
            at_stmt_start = false;
        } else {
            at_stmt_start = false;
            i += 1;
        }
    }
    names
}

fn unknown_function_hint(name: &str, source: &str) -> String {
    if let Some((_, target)) = BUILTIN_ALIASES.iter().find(|(alias, _)| *alias == name) {
        return format!("; did you mean {target}?");
    }
    if BUILTINS.contains(&name) {
        if name == "examined" {
            return "; examined is a built-in predicate (takes a declared caveat name)".into();
        }
        return format!(
            "; {name} is a built-in — check its arguments with `caveat-lang lookup {name}`"
        );
    }
    if name.chars().count() >= 3 {
        let mut candidates: Vec<(&str, usize, usize)> =
            BUILTINS.iter().map(|&builtin| (builtin, 0, 0)).collect();
        for fn_name in declared_functions(source) {
            candidates.push((fn_name, 0, 0));
        }
        if let Some(close) = closest(name, &candidates) {
            return format!("; did you mean {close}?");
        }
    }
    "; run `caveat-lang lookup functions` to list built-ins".into()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SymbolKind {
    State,
    Numeric,
    Claim,
    Evidence,
    Caveat,
    ReadingStream,
    Decision,
    Event,
    Procedure,
    Cue,
    Entity,
}

/// Declared user symbol names and their declaration kinds extracted from
/// top-level or `{ ... }`-nested statements (outside comments and strings).
/// Lets `locate` suggest only names of the matching kind (and valid user
/// states even if named like a keyword, without suggesting raw keywords).
fn declared_symbols(source: &str) -> Vec<(&str, SymbolKind)> {
    fn flush<'a>(tokens: &mut Vec<&'a str>, out: &mut Vec<(&'a str, SymbolKind)>) {
        if tokens.len() >= 2 {
            match tokens[0] {
                "state" => out.push((tokens[1], SymbolKind::State)),
                "define" | "threshold" => out.push((tokens[1], SymbolKind::Numeric)),
                "claim" => out.push((tokens[1], SymbolKind::Claim)),
                "evidence" => out.push((tokens[1], SymbolKind::Evidence)),
                "caveat" => out.push((tokens[1], SymbolKind::Caveat)),
                "readings" => out.push((tokens[1], SymbolKind::ReadingStream)),
                "decisions" => out.push((tokens[1], SymbolKind::Decision)),
                "proc" => {
                    out.push((tokens[1], SymbolKind::Procedure));
                    let mut idx = 2;
                    while idx < tokens.len() {
                        let kind = match tokens.get(idx + 1).copied() {
                            Some("readings") => {
                                idx += 1;
                                SymbolKind::ReadingStream
                            }
                            Some("decisions") => {
                                idx += 1;
                                SymbolKind::Decision
                            }
                            Some("evidence") => {
                                idx += 1;
                                SymbolKind::Evidence
                            }
                            Some("claim") => {
                                idx += 1;
                                SymbolKind::Claim
                            }
                            Some("caveat") => {
                                idx += 1;
                                SymbolKind::Caveat
                            }
                            _ => SymbolKind::Numeric,
                        };
                        out.push((tokens[idx - usize::from(kind != SymbolKind::Numeric)], kind));
                        idx += 1;
                    }
                }
                "cue" => out.push((tokens[1], SymbolKind::Cue)),
                "entity" => out.push((tokens[1], SymbolKind::Entity)),
                "event" => {
                    out.push((tokens[1], SymbolKind::Event));
                    // Event parameters: `NAME min A max B`, `NAME in ...`, `NAME kind KIND`, `NAME id`.
                    let mut idx = 2;
                    while idx + 1 < tokens.len() {
                        if matches!(tokens[idx + 1], "min" | "in" | "kind" | "id") {
                            out.push((tokens[idx], SymbolKind::Numeric));
                            idx += 2;
                        } else {
                            idx += 1;
                        }
                    }
                }
                _ => {}
            }
        }
        tokens.clear();
    }

    let mut symbols = Vec::new();
    let bytes = source.as_bytes();
    let mut i = 0;
    let mut stmt_tokens: Vec<&str> = Vec::new();

    while i < bytes.len() {
        let ch = bytes[i];
        if ch == b'"' {
            i += 1;
            while i < bytes.len() {
                if bytes[i] == b'\\' {
                    i = (i + 2).min(bytes.len());
                } else if bytes[i] == b'"' {
                    i += 1;
                    break;
                } else {
                    i += 1;
                }
            }
        } else if ch == b'#' || (ch == b'/' && bytes.get(i + 1) == Some(&b'/')) {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
        } else if matches!(ch, b';' | b'{' | b'}') {
            flush(&mut stmt_tokens, &mut symbols);
            i += 1;
        } else if ch.is_ascii_alphabetic() || ch == b'_' {
            let start = i;
            i += 1;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            stmt_tokens.push(&source[start..i]);
        } else {
            i += 1;
        }
    }
    flush(&mut stmt_tokens, &mut symbols);
    symbols
}

fn suggest_for_message<'a>(message: &str, name: &str, source: &'a str) -> Option<&'a str> {
    let symbols = declared_symbols(source);
    let pick = |allowed: &[SymbolKind]| -> Option<&'a str> {
        let list: Vec<(&'a str, usize, usize)> = symbols
            .iter()
            .filter(|(_, kind)| allowed.contains(kind))
            .map(|&(sym, _)| (sym, 0, 0))
            .collect();
        closest(name, &list)
    };
    if message.contains("undeclared state ") || message.contains("unknown reactive state ") {
        return pick(&[SymbolKind::State]);
    }
    if message.contains("must name a declared claim") {
        return pick(&[SymbolKind::Claim]);
    }
    if message.contains("must name a declared caveat") || message.contains("unknown caveat ") {
        return pick(&[SymbolKind::Caveat]);
    }
    if message.contains("must name a declared evidence")
        || message.contains("names unknown evidence ")
    {
        return pick(&[SymbolKind::Evidence]);
    }
    if message.contains("must name a declared reading stream")
        || message.contains("names unknown reading ")
    {
        return pick(&[SymbolKind::ReadingStream]);
    }
    if message.contains("must name a declared reading or decision history")
        || message.contains("unknown history ")
    {
        return pick(&[SymbolKind::ReadingStream, SymbolKind::Decision]);
    }
    if message.contains("unknown reactive commitment ")
        || message.contains("names unknown commitment ")
    {
        return pick(&[SymbolKind::Decision]);
    }
    if message.contains("unknown procedure ") {
        return pick(&[SymbolKind::Procedure]);
    }
    if message.contains("unknown event ")
        || message.contains("undeclared event ")
        || message.contains("names unknown event ")
    {
        return pick(&[SymbolKind::Event]);
    }
    if message.contains("undeclared cue ") {
        return pick(&[SymbolKind::Cue]);
    }
    if message.contains("unknown numeric identifier ") {
        return pick(&[SymbolKind::State, SymbolKind::Numeric])
            .or_else(|| pick(&[SymbolKind::Evidence]));
    }
    let all: Vec<(&'a str, usize, usize)> = symbols.iter().map(|&(sym, _)| (sym, 0, 0)).collect();
    closest(name, &all)
}

/// The message with ` (line L, column C)` and, when one is close, `; did you
/// mean NAME?` added. A message that already has a position, or names no
/// identifier the source uses, comes back unchanged.
pub(crate) fn locate(source: &str, message: String) -> String {
    if message.starts_with("line ") || message.contains(", line ") {
        return message;
    }
    let Some(name) = named(&message) else {
        return message;
    };
    let is_unknown_function = message.starts_with("unknown source function ")
        || message.starts_with("unknown expression function ");
    let words = identifiers(source);
    let Some(&(_, line, column)) = words.iter().find(|(word, _, _)| *word == name) else {
        if is_unknown_function {
            return format!("{message}{}", unknown_function_hint(name, source));
        }
        // A name made by a `for` block's expansion appears nowhere in the
        // source as written; the name it was near may still be there.
        return match suggest_for_message(&message, name, source) {
            Some(close) => format!("{message}; did you mean {close}?"),
            None => message,
        };
    };
    let mut located = format!("{message} (line {line}, column {column})");
    if is_unknown_function {
        located.push_str(&unknown_function_hint(name, source));
    } else if let Some(close) = suggest_for_message(&message, name, source) {
        located.push_str(&format!("; did you mean {close}?"));
    }
    located
}

/// Words that begin a statement or directive.
const KEYWORDS: &[&str] = &[
    "action",
    "agent",
    "bind",
    "budget",
    "caveat",
    "claim",
    "clock",
    "commit",
    "connect",
    "control",
    "cue",
    "decisions",
    "define",
    "display",
    "entity",
    "event",
    "evidence",
    "examine",
    "fn",
    "for",
    "identifiers",
    "journal",
    "on",
    "origin",
    "place",
    "proc",
    "readings",
    "renewable",
    "reopen",
    "require",
    "resolve",
    "scene",
    "start_at",
    "state",
    "threshold",
    "work",
];

/// The written form of the declarations an author most often gets wrong,
/// as the language reference states them.
const FORMS: &[(&str, &str)] = &[
    ("claim", "`claim NAME;`"),
    ("evidence", "`evidence NAME from \"SOURCE\";`"),
    ("caveat", "`caveat NAME consequence LEVEL;`, where LEVEL is negligible, low, material, high or catastrophic"),
    ("readings", "`readings NAME from EVIDENCE limit N;` (or `window N`)"),
    ("decisions", "`decisions NAME limit N [reopened by TRIGGER, ...];` (or `window N`)"),
    ("state", "`state NAME = EXPRESSION [min A max B];` or `state NAME unset [min A max B];`"),
    ("event", "`event NAME [PARAM min A max B | PARAM in A B | PARAM kind KIND | PARAM id, ...];`"),
    ("agent", "`agent NAME sends EVENT, ...;`"),
    ("define", "`define NAME = EXPRESSION;`"),
    ("threshold", "`threshold NAME = NUMBER;`"),
    ("fn", "`fn NAME(A, B) = EXPRESSION;`"),
    ("proc", "`proc NAME(PARAM, ...) { STEP; ... };`"),
    ("bind", "`bind TARGET.PROPERTY = EXPRESSION [when CONDITION] [because CITATION, ...];`"),
    ("clock", "`clock EVENT every STEP;`"),
    ("renewable", "`renewable EVIDENCE limit N;` (or `window N`)"),
    ("identifiers", "`identifiers limit N;`"),
    ("journal", "`journal window N;`"),
    ("for", "`for KIND as $NAME [routed by PARAM] { STATEMENT; ... };`"),
];

/// The written form of each reactive effect, shown when an effect inside `on`
/// or `proc` does not parse.
const EFFECT_FORMS: &[(&str, &str)] = &[
    ("set", "`set STATE = EXPRESSION [because CITATION, ...]`"),
    ("unset", "`unset STATE`"),
    ("sample", "`sample STREAM = EXPRESSION [supports|opposes CLAIM] [noting ID] [with CAVEAT, ... [when CONDITION]]`"),
    ("reveal", "`reveal EVIDENCE [supports|opposes CLAIM]`"),
    ("commit", "`commit SERIES because enough|budget|deadline [using EXPR | citing EXPR, ...] [permitted by GRANT [for EXPR]] [retaining CAVEAT [because [once] E], ...]`"),
    ("reopen", "`reopen SERIES because EVIDENCE|latest(STREAM)|caveated(STATE, CAVEAT)`"),
    ("withdraw", "`withdraw EVIDENCE|latest(STREAM)|reading(STREAM, N)|every NAME because EVIDENCE`"),
    ("reinstate", "`reinstate EVIDENCE because EVIDENCE`"),
    ("qualify", "`qualify EVIDENCE|latest(STREAM)|reading(STREAM, N)|occurrence(E, N) with CAVEAT [after SECONDS]`"),
    ("unqualify", "`unqualify EVIDENCE|latest(STREAM)|reading(STREAM, N)|occurrence(E, N) with CAVEAT`"),
    ("hold", "`hold SERIES because EVIDENCE|latest(STREAM)`"),
    ("release", "`release SERIES because EVIDENCE|latest(STREAM)`"),
    ("resolve", "`resolve SERIES = VALUE because EVIDENCE|latest(STREAM) [materialized CAVEAT, ...]`"),
    ("renew", "`renew EVIDENCE`"),
    ("reject", "`reject \"MESSAGE\"`"),
    ("call", "`call PROCEDURE(ARGUMENT, ...)`"),
    ("examine", "`examine CAVEAT cost N`"),
    ("emit", "`emit CUE`"),
];

/// The message for a line no statement form matches: `--` is the most common
/// comment from other languages, and a first word one edit from a keyword is
/// most likely that keyword.
pub(crate) fn unparsed(line: &str) -> String {
    let first = line.split_whitespace().next().unwrap_or("");
    if first.starts_with("--") {
        return format!(
            "-- does not start a comment (comments start with # or //), so this statement runs on to the next semicolon: {line}"
        );
    }
    let mut message = format!("cannot parse statement: {line}");
    if let Some((_, form)) = FORMS.iter().find(|(keyword, _)| *keyword == first) {
        message.push_str(&format!("; its form is {form}"));
    } else if first.len() >= 3 && !KEYWORDS.contains(&first) {
        let near = KEYWORDS
            .iter()
            .filter(|keyword| edits(first, keyword) <= if first.len() >= 6 { 2 } else { 1 })
            .min_by_key(|keyword| edits(first, keyword));
        if let Some(keyword) = near {
            message.push_str(&format!("; did you mean {keyword}?"));
        }
    }
    message
}

/// The message for a reactive effect inside `on` or `proc` that does not match
/// any effect form: names the expected form for known verbs, or suggests the
/// nearest verb for a typo.
pub(crate) fn invalid_effect(effect: &str) -> String {
    let first = effect.split_whitespace().next().unwrap_or("");
    let mut message = format!("invalid reactive effect: {effect}");
    if let Some((_, form)) = EFFECT_FORMS.iter().find(|(verb, _)| *verb == first) {
        message.push_str(&format!("; its form is {form}"));
    } else if !first.is_empty() {
        let near = EFFECT_FORMS
            .iter()
            .map(|(verb, _)| *verb)
            .filter(|verb| edits(first, verb) <= if first.len() >= 6 { 2 } else { 1 })
            .min_by_key(|verb| edits(first, verb));
        if let Some(verb) = near {
            message.push_str(&format!("; did you mean {verb}?"));
        }
    }
    message
}

/// The message for a rule (`on EVENT ...`) or procedure step whose words name
/// no recognized effect verb. Shows the written form if a positionally gated
/// verb (such as `hold`, `release`, `reinstate`, `resolve` or `unset`) appears
/// in effect position, suggests the nearest effect verb if one looks misspelled
/// outside `when` guard expressions/parentheses, or points to
/// `caveat-lang lookup effects`.
pub(crate) fn missing_effect(words: &[&str]) -> String {
    let base = "rule requires an effect (set, unset, sample, reveal, commit, reopen, withdraw, reinstate, qualify, unqualify, hold, release, resolve, renew, examine, emit, call or reject)";
    let is_expr_op = |token: &str| {
        matches!(
            token,
            "==" | "!=" | "<" | "<=" | ">" | ">=" | "+" | "-" | "*" | "/" | "and" | "or" | ","
        )
    };
    let is_ident = |token: &str| {
        !token.is_empty()
            && token
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
            && token.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
    };
    let exact_form = |word: &str| -> Option<&'static str> {
        EFFECT_FORMS
            .iter()
            .find(|(verb, _)| *verb == word)
            .map(|(_, form)| *form)
    };
    let near_verb = |word: &str| -> Option<&'static str> {
        if word.len() < 3 || !word.chars().all(|c| c.is_ascii_alphabetic() || c == '_') {
            return None;
        }
        let limit = if word.len() >= 6 { 2 } else { 1 };
        EFFECT_FORMS
            .iter()
            .map(|(verb, _)| *verb)
            .filter(|verb| {
                let d = edits(word, verb);
                d > 0 && d <= limit
            })
            .min_by_key(|verb| edits(word, verb))
    };

    if words.first() != Some(&"when") {
        if let Some(&first) = words.first() {
            if let Some(form) = exact_form(first) {
                return format!(
                    "invalid reactive effect: {}; its form is {form}",
                    words.join(" ")
                );
            }
            if let Some(verb) = near_verb(first) {
                return format!("{base}; did you mean {verb}?");
            }
        }
        return format!("{base}; run `caveat-lang lookup effects`");
    }

    // Inside `when CONDITION EFFECT`, index 1 always starts CONDITION, so the
    // effect begins at the first top-level, unquoted identifier at index >= 2
    // that is not part of a guard expression. Stop at that first verb-position
    // token so arguments after a bad verb are never mistaken for verbs.
    let mut depth = 0isize;
    let mut in_quotes = false;
    for (index, &word) in words.iter().enumerate() {
        let started_quoted = in_quotes;
        let at_top = depth == 0 && !started_quoted;
        let mut had_quote = false;
        let mut escaped = false;
        for ch in word.chars() {
            if in_quotes {
                if escaped {
                    escaped = false;
                } else if ch == '\\' {
                    escaped = true;
                } else if ch == '"' {
                    in_quotes = false;
                    had_quote = true;
                }
            } else if ch == '"' {
                in_quotes = true;
                had_quote = true;
            } else if ch == '(' {
                depth += 1;
            } else if ch == ')' {
                depth = (depth - 1).max(0);
            }
        }
        if index < 2 || !at_top || had_quote || !is_ident(word) || is_expr_op(word) || word == "not"
        {
            continue;
        }
        let prev = words.get(index - 1).copied();
        let next = words.get(index + 1).copied();
        if prev.is_some_and(|p| is_expr_op(p) || p == "not")
            || next.is_some_and(|n| is_expr_op(n) || n.starts_with('('))
        {
            continue;
        }
        if let Some(form) = exact_form(word) {
            return format!(
                "invalid reactive effect: {}; its form is {form}",
                words[index..].join(" ")
            );
        }
        return match near_verb(word) {
            Some(verb) => format!("{base}; did you mean {verb}?"),
            None => format!("{base}; run `caveat-lang lookup effects`"),
        };
    }
    format!("{base}; run `caveat-lang lookup effects`")
}

fn ident(text: &str) -> Option<&str> {
    let end = text
        .find(|ch: char| !(ch.is_ascii_alphanumeric() || ch == '_'))
        .unwrap_or(text.len());
    (end > 0).then(|| &text[..end])
}

fn named(message: &str) -> Option<&str> {
    if let Some(at) = message.find(BEFORE) {
        let head = &message[..at];
        let start = head
            .rfind(|ch: char| !(ch.is_ascii_alphanumeric() || ch == '_'))
            .map_or(0, |index| index + 1);
        let name = &head[start..];
        return (!name.is_empty()).then_some(name);
    }
    AFTER
        .iter()
        .find_map(|phrase| message.find(phrase).map(|at| &message[at + phrase.len()..]))
        .and_then(ident)
}

/// Every identifier outside comments and strings, with its 1-based line and
/// column (in characters), in source order.
fn identifiers(source: &str) -> Vec<(&str, usize, usize)> {
    let mut words = Vec::new();
    for (index, text) in source.lines().enumerate() {
        let mut chars = text.char_indices().peekable();
        let mut column = 0;
        let mut quoted = false;
        while let Some((at, ch)) = chars.next() {
            column += 1;
            if quoted {
                if ch == '\\' {
                    chars.next();
                    column += 1;
                } else if ch == '"' {
                    quoted = false;
                }
            } else if ch == '"' {
                quoted = true;
            } else if ch == '#' || (ch == '/' && text[at + 1..].starts_with('/')) {
                break;
            } else if ch.is_ascii_alphabetic() || ch == '_' {
                let start = column;
                let mut end = at + ch.len_utf8();
                while let Some(&(next, more)) = chars.peek() {
                    if !(more.is_ascii_alphanumeric() || more == '_') {
                        break;
                    }
                    end = next + more.len_utf8();
                    chars.next();
                    column += 1;
                }
                words.push((&text[at..end], index + 1, start));
            }
        }
    }
    words
}

/// "; did you mean NAME?" for the candidate nearest `name`, or nothing.
pub(crate) fn suggestion<'a>(name: &str, candidates: impl Iterator<Item = &'a str>) -> String {
    let words: Vec<(&str, usize, usize)> = candidates.map(|word| (word, 0, 0)).collect();
    closest(name, &words).map_or_else(String::new, |word| format!("; did you mean {word}?"))
}

/// The source identifier nearest `name` by edit distance, within 2 edits and
/// a third of its length; the first in source order wins a tie.
fn closest<'a>(name: &str, words: &[(&'a str, usize, usize)]) -> Option<&'a str> {
    let limit = (name.chars().count() / 3).clamp(1, 2);
    let mut best: Option<(usize, &str)> = None;
    for &(word, _, _) in words {
        if word == name || best.is_some_and(|(_, seen)| seen == word) {
            continue;
        }
        let distance = edits(name, word);
        if distance <= limit && best.is_none_or(|(least, _)| distance < least) {
            best = Some((distance, word));
        }
    }
    best.map(|(_, word)| word)
}

/// Optimal string alignment distance: insertions, deletions, substitutions
/// and adjacent transpositions. Strings more than two characters apart in
/// length return `usize::MAX`, since no caller accepts more than two edits.
pub(crate) fn edits(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    if a.len().abs_diff(b.len()) > 2 {
        return usize::MAX;
    }
    let mut rows = vec![vec![0usize; b.len() + 1]; a.len() + 1];
    for (i, row) in rows.iter_mut().enumerate() {
        row[0] = i;
    }
    for (j, cell) in rows[0].iter_mut().enumerate() {
        *cell = j;
    }
    for i in 1..=a.len() {
        for j in 1..=b.len() {
            let cost = usize::from(a[i - 1] != b[j - 1]);
            let mut value = (rows[i - 1][j] + 1)
                .min(rows[i][j - 1] + 1)
                .min(rows[i - 1][j - 1] + cost);
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                value = value.min(rows[i - 2][j - 2] + 1);
            }
            rows[i][j] = value;
        }
    }
    rows[a.len()][b.len()]
}

#[cfg(test)]
mod tests {
    use super::locate;

    const SOURCE: &str = "readings rain_chance from forecast limit 4;\n\
        event read_forecast chance min 0 max 100;\n\
        # rain_chanse in a comment is skipped\n\
        on read_forecast sample rain_chanse = chanse supports rain_likely;\n";

    #[test]
    fn a_misspelled_name_gets_its_position_and_the_name_it_was_near() {
        assert_eq!(
            locate(SOURCE, "rain_chanse must name a declared reading stream".into()),
            "rain_chanse must name a declared reading stream (line 4, column 25); did you mean rain_chance?"
        );
        assert_eq!(
            locate(SOURCE, "unknown numeric identifier chanse".into()),
            "unknown numeric identifier chanse (line 4, column 39); did you mean chance?"
        );
    }

    #[test]
    fn a_message_with_a_position_or_no_name_from_the_source_is_unchanged() {
        for message in [
            "line 3, column 1: cannot parse statement: clam x",
            "unknown numeric identifier nowhere",
            "reactive program must declare an event",
        ] {
            assert_eq!(locate(SOURCE, message.into()), message);
        }
    }

    #[test]
    fn an_unparsed_line_names_the_comment_syntax_or_the_keyword_it_was_near() {
        assert_eq!(
            super::unparsed("-- hello"),
            "-- does not start a comment (comments start with # or //), so this statement runs on to the next semicolon: -- hello"
        );
        assert_eq!(
            super::unparsed("clam rain_likely"),
            "cannot parse statement: clam rain_likely; did you mean claim?"
        );
        assert_eq!(
            super::unparsed("evidense sky from \"x\""),
            "cannot parse statement: evidense sky from \"x\"; did you mean evidence?"
        );
        assert_eq!(super::unparsed("x y z"), "cannot parse statement: x y z");
    }

    #[test]
    fn a_name_from_an_expansion_still_gets_the_name_it_was_near() {
        let source = "caveat mislabeled consequence material;\nfor doubt as $d { on flag qualify x with $dd; };\n";
        assert_eq!(
            locate(source, "mislabeledd must name a declared caveat".into()),
            "mislabeledd must name a declared caveat; did you mean mislabeled?"
        );
    }

    #[test]
    fn a_malformed_declaration_shows_its_written_form() {
        assert_eq!(
            super::unparsed("caveat stale"),
            "cannot parse statement: caveat stale; its form is `caveat NAME consequence LEVEL;`, where LEVEL is negligible, low, material, high or catastrophic"
        );
        assert_eq!(
            super::unparsed("evidence memo"),
            "cannot parse statement: evidence memo; its form is `evidence NAME from \"SOURCE\";`"
        );
    }

    #[test]
    fn no_suggestion_when_nothing_is_close() {
        let source = "event go;\non go set zzz = 1;\n";
        assert_eq!(
            locate(source, "set references undeclared state zzz".into()),
            "set references undeclared state zzz (line 2, column 11)"
        );
    }
}
