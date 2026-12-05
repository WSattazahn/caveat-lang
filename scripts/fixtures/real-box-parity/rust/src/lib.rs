//! Synthetic task: reports a receipt based on the approved amount, not a payment.
wit_bindgen::generate!({
    path: "../../../../spec/wit/caveat-task-0.1.0.wit",
    world: "task",
});

struct Refund;

impl Guest for Refund {
    fn perform(req: Request) -> Result<(), String> {
        let amount = req.value.ok_or("missing amount")?;
        if !(0.0..=10_000.0).contains(&amount) || amount.trunc() != amount {
            return Err("expected a whole amount from 0 through 10000".into());
        }
        if !caveat::task::host::waiting() {
            return Err("request is no longer waiting".into());
        }
        let payload = format!(
            r#"{{"amount":{},"receipt":"synthetic-{}"}}"#,
            amount as u32, amount as u32
        );
        match caveat::task::host::report("refunded", &payload) {
            caveat::task::host::Reply::Accepted => Ok(()),
            caveat::task::host::Reply::Refused(reason) => Err(reason.message),
        }
    }

    fn lookup(_req: Request) -> Result<(), String> {
        Err("no lookup".into())
    }
}

export!(Refund);
