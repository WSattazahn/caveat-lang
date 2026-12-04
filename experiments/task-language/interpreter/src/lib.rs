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
                return match report(event, &payload) {
                    Reply::Accepted => Ok(()),
                    Reply::Refused(reason) => Err(reason.message),
                };
            }
            Some(kind @ ("receipt-number" | "receipt-literal" | "number-if")) => {
                if !checked_waiting {
                    return Err("missing waiting check".into());
                }
                let event = parts.next().ok_or("missing event")?;
                let field = parts.next().ok_or("missing field")?;
                let operand = parts.next().ok_or("missing operand")?;
                // Source checker permits only plain ASCII identifiers and prefixes.
                let payload = match kind {
                    "receipt-number" => format!(
                        r#"{{"{field}":"{operand}{}"}}"#,
                        number.ok_or("missing whole-number guard")?
                    ),
                    "receipt-literal" => format!(r#"{{"{field}":"{operand}"}}"#),
                    _ => {
                        let case: u32 = operand.parse().map_err(|_| "invalid if input")?;
                        let yes: u32 = parts
                            .next()
                            .and_then(|s| s.parse().ok())
                            .ok_or("invalid if result")?;
                        let no: u32 = parts
                            .next()
                            .and_then(|s| s.parse().ok())
                            .ok_or("invalid else result")?;
                        let score = if number.ok_or("missing whole-number guard")? == case {
                            yes
                        } else {
                            no
                        };
                        format!(r#"{{"{field}":{score}}}"#)
                    }
                };
                return match report(event, &payload) {
                    Reply::Accepted => Ok(()),
                    Reply::Refused(reason) => Err(reason.message),
                };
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
