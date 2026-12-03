//! Experimental interpreter for bounded, checked task instructions.
wit_bindgen::generate!({
    path: "../../../spec/wit/caveat-task-0.1.0.wit",
    world: "task",
});

use caveat::task::host::{report, waiting, Reply};

const SNAPSHOTS: &str = include_str!(env!("CAVEAT_SNAPSHOT_IR"));
const TASK: &str = include_str!(env!("CAVEAT_TASK_IR"));
struct Task;

fn score_snapshot(req: &Request) -> Result<(u32, &'static str), String> {
    let version = req.value.ok_or("missing document version")?;
    if !(1.0..=1000.0).contains(&version) || version.trunc() != version {
        return Err("invalid document version".into());
    }
    let mut grounds = req
        .grounds
        .iter()
        .filter(|g| g.name.starts_with("docs@") && g.value == Some(version));
    let id = grounds
        .next()
        .and_then(|g| g.note.as_deref())
        .ok_or("missing snapshot ground")?;
    if grounds.next().is_some() {
        return Err("ambiguous snapshot ground".into());
    }
    for line in SNAPSHOTS.lines() {
        let mut fields = line.splitn(3, '\t');
        let key: u32 = fields
            .next()
            .and_then(|s| s.parse().ok())
            .ok_or("invalid snapshot version")?;
        let stored = fields.next().ok_or("missing snapshot ID")?;
        let text = fields.next().ok_or("missing document text")?;
        if key == version as u32 {
            if stored != id {
                return Err("snapshot does not match request".into());
            }
            let lower = text.to_ascii_lowercase();
            let score = if lower.contains("depends on") {
                10
            } else if lower.contains("no runtime dependencies") {
                90
            } else {
                50
            };
            return Ok((score, stored));
        }
    }
    Err("snapshot not in bundle".into())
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
                let (score, id) = score_snapshot(&req)?;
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
