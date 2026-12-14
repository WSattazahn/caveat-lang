//! Experimental interpreter for bounded, checked task instructions.
wit_bindgen::generate!({
    path: "../../../spec/wit/caveat-task-0.1.0.wit",
    world: "task",
});

use caveat::task::host::{report, waiting, Reply};

const TASK: &str = include_str!(env!("CAVEAT_TASK_IR"));
struct Task;

fn score_snapshot(req: &Request, none: u32, present: u32) -> Result<(u32, &str), String> {
    let score = match req.value {
        Some(1.0) => none,
        Some(2.0) => present,
        _ => return Err("snapshot requires human review".into()),
    };
    let ground_name = format!("docs@{}", req.revision);
    let mut grounds = req.grounds.iter().filter(|g| g.name == ground_name);
    let ground = grounds.next().ok_or("missing snapshot ground")?;
    if grounds.next().is_some() || ground.value != req.value {
        return Err("snapshot ground does not match request fact".into());
    }
    let id = ground.note.as_deref().ok_or("missing snapshot ID")?;
    let digest = id.strip_prefix("sha256-").ok_or("invalid snapshot ID")?;
    if digest.len() != 64
        || !digest
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err("invalid snapshot ID".into());
    }
    Ok((score, id))
}

fn field_value(
    kind: &str,
    parts: &mut std::str::Split<'_, char>,
    number: Option<u32>,
) -> Result<String, String> {
    // Source checking restricts identifiers and ID literals to JSON-safe ASCII.
    match kind {
        "number-request" => Ok(number.ok_or("missing whole-number guard")?.to_string()),
        "receipt-number" => {
            let prefix = parts.next().ok_or("missing prefix")?;
            Ok(format!(
                r#""{prefix}{}""#,
                number.ok_or("missing whole-number guard")?
            ))
        }
        "receipt-literal" => Ok(format!(r#""{}""#, parts.next().ok_or("missing literal")?)),
        "number-literal" | "number-if" => {
            let mut operand = || {
                parts
                    .next()
                    .and_then(|s| s.parse::<u32>().ok())
                    .ok_or("invalid numeric operand")
            };
            let value = operand()?;
            if kind == "number-literal" {
                return Ok(value.to_string());
            }
            let yes = operand()?;
            let no = operand()?;
            let score = if number.ok_or("missing whole-number guard")? == value {
                yes
            } else {
                no
            };
            Ok(score.to_string())
        }
        _ => Err("unknown report value instruction".into()),
    }
}

fn send_report(event: &str, payload: &str) -> Result<(), String> {
    match report(event, payload) {
        Reply::Accepted => Ok(()),
        Reply::Refused(reason) => Err(reason.message),
    }
}

fn run(body: &str, req: Request) -> Result<(), String> {
    let mut number = None;
    let mut checked_waiting = false;
    for (i, line) in body.lines().enumerate() {
        if i >= 16 {
            return Err("instruction budget exhausted".into());
        }
        let mut parts = line.split('\t');
        match parts.next() {
            Some("whole") => {
                let lo: u32 = parts
                    .next()
                    .and_then(|s| s.parse().ok())
                    .ok_or("invalid lower bound")?;
                let hi: u32 = parts
                    .next()
                    .and_then(|s| s.parse().ok())
                    .ok_or("invalid upper bound")?;
                let value = req.value.ok_or("missing amount")?;
                if !(f64::from(lo)..=f64::from(hi)).contains(&value) || value.trunc() != value {
                    return Err("amount must be a whole number in the declared bounds".into());
                }
                number = Some(value as u32);
            }
            Some("waiting") => {
                if !waiting() {
                    return Err("request is no longer waiting".into());
                }
                checked_waiting = true;
            }
            Some("fail") => return Err(parts.next().unwrap_or("task failed").into()),
            Some("snapshot-score") => {
                if !checked_waiting {
                    return Err("missing waiting check".into());
                }
                let event = parts.next().ok_or("missing event")?;
                let field = parts.next().ok_or("missing confidence field")?;
                let id_field = parts.next().ok_or("missing snapshot field")?;
                let none = parts
                    .next()
                    .and_then(|s| s.parse().ok())
                    .ok_or("invalid score for no dependencies")?;
                let present = parts
                    .next()
                    .and_then(|s| s.parse().ok())
                    .ok_or("invalid score for dependencies present")?;
                if parts.next().is_some() {
                    return Err("unexpected snapshot score operand".into());
                }
                let (score, id) = score_snapshot(&req, none, present)?;
                let payload = format!(r#"{{"{field}":{score},"{id_field}":"{id}"}}"#);
                return send_report(event, &payload);
            }
            Some("report") => {
                if !checked_waiting {
                    return Err("missing waiting check".into());
                }
                let event = parts.next().ok_or("missing event")?;
                let count: usize = parts
                    .next()
                    .and_then(|s| s.parse().ok())
                    .filter(|n| (1..=8).contains(n))
                    .ok_or("report must have 1 to 8 fields")?;
                let mut fields = Vec::with_capacity(count);
                let mut names = Vec::with_capacity(count);
                for _ in 0..count {
                    let kind = parts.next().ok_or("missing field instruction")?;
                    let field = parts.next().ok_or("missing field")?;
                    if field == "revision" || names.contains(&field) {
                        return Err("duplicate or runner-owned field".into());
                    }
                    names.push(field);
                    let value = field_value(kind, &mut parts, number)?;
                    fields.push(format!(r#""{field}":{value}"#));
                }
                if parts.next().is_some() {
                    return Err("unexpected report operand".into());
                }
                return send_report(event, &format!("{{{}}}", fields.join(",")));
            }
            Some(kind @ ("receipt-number" | "receipt-literal" | "number-if")) => {
                if !checked_waiting {
                    return Err("missing waiting check".into());
                }
                let event = parts.next().ok_or("missing event")?;
                let field = parts.next().ok_or("missing field")?;
                let value = field_value(kind, &mut parts, number)?;
                return send_report(event, &format!(r#"{{"{field}":{value}}}"#));
            }
            _ => return Err("unknown instruction".into()),
        }
    }
    Err("task ended without a report or failure".into())
}

impl Guest for Task {
    fn perform(req: Request) -> Result<(), String> {
        run(TASK.split_once("\n\n").ok_or("invalid task")?.0, req)
    }

    fn lookup(req: Request) -> Result<(), String> {
        run(TASK.split_once("\n\n").ok_or("invalid task")?.1, req)
    }
}

export!(Task);
