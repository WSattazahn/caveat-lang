//! Synthetic task: makes the WASI calls an ordinary Rust program makes, inside
//! the box, and reports what it saw as one receipt. It moves no money.
//!
//! The test grants `/data` read-only, `/out` read-write, the clock, random
//! numbers and three web origins; `/data/ports.txt` names the loopback ports
//! of an allowed and a refused web server. Every step turns its outcome into
//! a short word, so the receipt shows a refusal as plainly as a success.
wit_bindgen::generate!({
    path: "../../../../spec/wit/caveat-task-0.1.0.wit",
    world: "task",
});

use std::collections::HashMap;
use std::fmt::Debug;
use std::fs;
use std::io::Write;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use wasi::http::outgoing_handler::handle;
use wasi::http::types::{
    Fields, HeaderError, IncomingBody, IncomingResponse, Method, OutgoingBody, OutgoingRequest, Scheme,
};

struct Probe;

fn kind(error: std::io::Error) -> String {
    format!("{:?}", error.kind())
}

/// The case name of a WASI variant, such as a web-call error, without its
/// type or payload.
fn case_name(value: &impl Debug) -> String {
    let text = format!("{value:?}");
    let case = text.split('(').next().unwrap_or("");
    case.rsplit("::").next().unwrap_or("").chars().filter(|c| c.is_ascii_alphanumeric()).collect()
}

/// `1` for each value the call accepts and `0` for each it refuses.
fn bits(values: &[&str], accepts: impl Fn(&str) -> bool) -> String {
    values.iter().map(|value| if accepts(value) { '1' } else { '0' }).collect()
}

fn bit(ok: bool) -> char {
    if ok {
        '1'
    } else {
        '0'
    }
}

/// `ok`, or the case of the header error.
fn header(result: Result<(), HeaderError>) -> String {
    match result {
        Ok(()) => "ok".into(),
        Err(error) => case_name(&error),
    }
}

/// One web call. Gives `s<status>`, the body as text, the `x-reply` header and
/// the trailers; or the error's case name.
fn fetch(scheme: Scheme, authority: &str, method: Method, body: Option<&[u8]>) -> String {
    let headers = Fields::new();
    if headers.append("x-probe", b"1").is_err() {
        return "header".into();
    }
    let request = OutgoingRequest::new(headers);
    if request.set_scheme(Some(&scheme)).is_err()
        || request.set_authority(Some(authority)).is_err()
        || request.set_path_with_query(Some("/probe")).is_err()
        || request.set_method(&method).is_err()
    {
        return "setup".into();
    }
    if let Some(bytes) = body {
        let Ok(outgoing) = request.body() else { return "nobody".into() };
        {
            let Ok(stream) = outgoing.write() else { return "nostream".into() };
            if stream.blocking_write_and_flush(bytes).is_err() {
                return "write".into();
            }
        }
        if OutgoingBody::finish(outgoing, None).is_err() {
            return "finish".into();
        }
    }
    let future = match handle(request, None) {
        Ok(future) => future,
        Err(code) => return case_name(&code),
    };
    future.subscribe().block();
    let response = match future.get() {
        Some(Ok(Ok(response))) => response,
        Some(Ok(Err(code))) => return case_name(&code),
        Some(Err(())) => return "taken".into(),
        None => return "pending".into(),
    };
    let status = response.status();
    let reply = match response.headers().get("x-reply").first() {
        Some(value) => String::from_utf8_lossy(value).into_owned(),
        None => "none".into(),
    };
    let Ok(incoming) = response.consume() else { return "noconsume".into() };
    let mut text = Vec::new();
    {
        let Ok(stream) = incoming.stream() else { return "noread".into() };
        while let Ok(chunk) = stream.blocking_read(5) {
            text.extend_from_slice(&chunk);
        }
    }
    let trailers = IncomingBody::finish(incoming);
    trailers.subscribe().block();
    let trailers = match trailers.get() {
        Some(Ok(Ok(None))) => "none",
        Some(Ok(Ok(Some(_)))) => "some",
        Some(Ok(Err(_))) => "error",
        Some(Err(())) => "taken",
        None => "pending",
    };
    let text: String = String::from_utf8_lossy(&text).chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '_' }).collect();
    format!("s{status}.{text}.h{reply}.t{trailers}")
}

/// Sends a GET for `path` and gives the response, or the error's case name.
fn send(scheme: &Scheme, authority: &str, path: &str, headers: Fields) -> Result<IncomingResponse, String> {
    let request = OutgoingRequest::new(headers);
    if request.set_scheme(Some(scheme)).is_err()
        || request.set_authority(Some(authority)).is_err()
        || request.set_path_with_query(Some(path)).is_err()
    {
        return Err("setup".into());
    }
    let future = handle(request, None).map_err(|code| case_name(&code))?;
    future.subscribe().block();
    match future.get() {
        Some(Ok(Ok(response))) => Ok(response),
        Some(Ok(Err(code))) => Err(case_name(&code)),
        Some(Err(())) => Err("taken".into()),
        None => Err("pending".into()),
    }
}

/// A response's body read to its end, each byte other than a letter or a digit
/// shown as `_`.
fn read_text(response: IncomingResponse) -> String {
    let Ok(body) = response.consume() else { return "noconsume".into() };
    let mut bytes = Vec::new();
    {
        let Ok(stream) = body.stream() else { return "noread".into() };
        while let Ok(chunk) = stream.blocking_read(64) {
            bytes.extend_from_slice(&chunk);
        }
    }
    let _ = IncomingBody::finish(body);
    bytes.iter().map(|&byte| if byte.is_ascii_alphanumeric() { char::from(byte) } else { '_' }).collect()
}

/// The rules WASI's reference host (Wasmtime's, through the http crate)
/// applies to a request's parts and to fields, which both boxes follow, and
/// what a task may take only once (D132, D134, D136).
fn request_rules(parts: &mut Vec<String>, allowed: &str) {
    let request = OutgoingRequest::new(Fields::new());
    let paths = ["/a b", "/a<b", "/q?x=\"y\"", "/a\\b", "/caf\u{e9}?q=\u{fc}#f", "rel"];
    parts.push(format!("path.{}", bits(&paths, |path| request.set_path_with_query(Some(path)).is_ok())));
    let authorities = ["a:1:2", "[::1", "user@", "a%20b", "[::1]:80", "u:p%20w@host:80"];
    parts.push(format!("auth.{}", bits(&authorities, |authority| request.set_authority(Some(authority)).is_ok())));
    let schemes = ["ht:tp", "a b", "1http", ""];
    let scheme_ok = |scheme: &str| request.set_scheme(Some(&Scheme::Other(scheme.into()))).is_ok();
    parts.push(format!("scheme.{}", bits(&schemes, scheme_ok)));
    let methods = ["GE T", "PURGE"];
    parts.push(format!("method.{}", bits(&methods, |method| request.set_method(&Method::Other(method.into())).is_ok())));

    let fields = Fields::new();
    parts.push(format!(
        "fields.{}.{}.{}.{}",
        header(fields.append("bad name", b"1")),
        header(fields.append("host", b"1")),
        header(fields.append("x-a", b"a\nb")),
        header(fields.append("x-a", b"a\tb")),
    ));
    parts.push(match Fields::from_list(&[("x-a".to_string(), b"a\x7f".to_vec())]) {
        Ok(_) => "list.ok".into(),
        Err(error) => format!("list.{}", case_name(&error)),
    });
    // A request's headers can be read but not changed; a copy of them can.
    let own = request.headers();
    parts.push(format!("own.{}.{}", header(own.append("x-a", b"1")), header(own.clone().append("x-a", b"1"))));

    // A request's body and its stream, and a response's body and its stream,
    // are each taken once: a second take is an error, not a trap.
    let mut taken = String::new();
    let sent = OutgoingRequest::new(Fields::new());
    let body = sent.body();
    taken.push(bit(body.is_ok()));
    taken.push(bit(sent.body().is_ok()));
    if let Ok(body) = &body {
        taken.push(bit(body.write().is_ok()));
        taken.push(bit(body.write().is_ok()));
    }
    match send(&Scheme::Http, allowed, "/probe", Fields::new()) {
        Ok(response) => {
            let body = response.consume();
            taken.push(bit(body.is_ok()));
            taken.push(bit(response.consume().is_ok()));
            if let Ok(body) = &body {
                taken.push(bit(body.stream().is_ok()));
                taken.push(bit(body.stream().is_ok()));
            }
        }
        Err(name) => taken.push_str(&name),
    }
    parts.push(format!("take.{taken}"));

    // Only http and https are sent.
    parts.push(match send(&Scheme::Other("ftp".into()), allowed, "/probe", Fields::new()) {
        Ok(_) => "SENT".into(),
        Err(name) => format!("other.{name}"),
    });

    // The path goes out as set, without its fragment and with each byte
    // outside printable ASCII escaped; header bytes cross unchanged both ways,
    // and a response's headers cannot be changed (D133). The server answers
    // the target it saw and the header bytes in hex.
    let headers = Fields::new();
    let _ = headers.append("x-probe", b"caf\xc3\xa9");
    let _ = headers.append("x-latin", b"a\xe9");
    parts.push(match send(&Scheme::Http, allowed, "/caf\u{e9}/../x?q='1'#frag", headers) {
        Ok(response) => {
            let bytes: String = response.headers().get("x-bytes").iter().flatten().map(|b| format!("{b:02x}")).collect();
            let frozen = header(response.headers().append("x-a", b"1"));
            format!("wire.s{}.xb{bytes}.{frozen}.{}", response.status(), read_text(response))
        }
        Err(name) => format!("wire.{name}"),
    });
}

fn steps() -> Vec<String> {
    let mut parts: Vec<String> = Vec::new();

    // The command line and environment are empty; printing goes nowhere.
    parts.push(format!("env{}", std::env::vars().count()));
    parts.push(format!("args{}", std::env::args().count()));
    println!("to stdout");
    eprintln!("to stderr");

    // Clock and random numbers, both granted. A sleep returns at once.
    let after_2001 = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() > 1_000_000_000).unwrap_or(false);
    parts.push(format!("clock{}", u8::from(after_2001)));
    let started = Instant::now();
    std::thread::sleep(Duration::from_millis(5));
    let _ = started.elapsed();
    parts.push("slept".into());
    let mut map = HashMap::new();
    map.insert("seeded", 1);
    parts.push(format!("map{}", map.len()));
    parts.push(format!("rand{}", wasi::random::random::get_random_bytes(16).len()));

    // The read-only folder.
    parts.push(match fs::read_to_string("/data/hello.txt") {
        Ok(text) => text.trim().to_string(),
        Err(error) => kind(error),
    });
    parts.push(match fs::metadata("/data/hello.txt") {
        Ok(meta) => format!("len{}", meta.len()),
        Err(error) => kind(error),
    });
    // Directory listings come in name order on both engines (D129).
    parts.push(match fs::read_dir("/data") {
        Ok(entries) => {
            let names: Vec<String> = entries
                .map(|entry| entry.map(|e| e.file_name().to_string_lossy().into_owned()).unwrap_or_else(kind))
                .collect();
            format!("dir.{}", names.join("."))
        }
        Err(error) => kind(error),
    });
    parts.push(match fs::symlink_metadata("/data/escape") {
        Ok(meta) => format!("link{}", u8::from(meta.file_type().is_symlink())),
        Err(error) => kind(error),
    });
    parts.push(match fs::read_to_string("/data/escape/secret.txt") {
        Ok(_) => "LEAKED".into(),
        Err(error) => kind(error),
    });
    parts.push(match fs::write("/data/new.txt", b"x") {
        Ok(()) => "WROTE".into(),
        Err(error) => kind(error),
    });
    parts.push(match fs::metadata("/data/sub") {
        Ok(meta) => format!("subdir{}", u8::from(meta.is_dir())),
        Err(error) => kind(error),
    });
    // Reading a folder as a file is an error, not a trap (D128).
    parts.push(match fs::read_to_string("/data/sub") {
        Ok(_) => "READ".into(),
        Err(error) => format!("readdir{}", kind(error)),
    });

    // The read-write folder.
    let big = vec![7u8; 300_000];
    parts.push(match fs::write("/out/big.bin", &big).and_then(|()| fs::read("/out/big.bin")) {
        Ok(back) => format!("big{}", u8::from(back == big)),
        Err(error) => kind(error),
    });
    parts.push(match fs::create_dir("/out/made") {
        Ok(()) => "made".into(),
        Err(error) => kind(error),
    });
    parts.push(match fs::create_dir("/out/made") {
        Ok(()) => "MADE".into(),
        Err(error) => kind(error),
    });
    parts.push(match fs::remove_file("/out/big.bin") {
        Ok(()) => "removed".into(),
        Err(error) => kind(error),
    });
    // A dropped file is closed: a try can open more files over its life than
    // it may hold at once (D126).
    let mut opened = 0;
    for _ in 0..70 {
        if fs::File::open("/data/hello.txt").is_ok() {
            opened += 1;
        }
    }
    parts.push(format!("opened{opened}"));
    parts.push(match fs::File::create("/out/synced.txt").and_then(|mut file| {
        file.write_all(b"synced")?;
        file.sync_all()
    }) {
        Ok(()) => "SYNCED".into(),
        Err(error) => kind(error),
    });

    // Web calls: the allowed loopback server, a refused one, and refusals the
    // host gives as error codes (D127).
    let ports = fs::read_to_string("/data/ports.txt").unwrap_or_default();
    let mut ports = ports.split_whitespace();
    let allowed = format!("127.0.0.1:{}", ports.next().unwrap_or("0"));
    let refused = format!("127.0.0.1:{}", ports.next().unwrap_or("0"));
    parts.push(fetch(Scheme::Http, &allowed, Method::Get, None));
    parts.push(fetch(Scheme::Http, &allowed, Method::Post, Some(b"abc")));
    parts.push(fetch(Scheme::Http, &refused, Method::Get, None));
    parts.push(fetch(Scheme::Https, "localhost:9", Method::Get, None));
    parts.push(fetch(Scheme::Https, "caveat-probe.invalid", Method::Get, None));
    // At most 32 responses the task can still read are held at once; one it
    // drops no longer counts (D135).
    let dropped = (0..33).filter(|_| send(&Scheme::Http, &allowed, "/probe", Fields::new()).is_ok()).count();
    let mut held = Vec::new();
    let mut last = String::from("none");
    for _ in 0..33 {
        match send(&Scheme::Http, &allowed, "/probe", Fields::new()) {
            Ok(response) => held.push(response),
            Err(name) => last = name,
        }
    }
    parts.push(format!("dropped{dropped}.held{}.{last}", held.len()));
    drop(held);
    request_rules(&mut parts, &allowed);

    // Sockets are always denied.
    parts.push(match std::net::TcpStream::connect("127.0.0.1:9") {
        Ok(_) => "CONNECTED".into(),
        Err(error) => format!("tcp{}", kind(error)),
    });
    parts
}

impl Guest for Probe {
    fn perform(req: Request) -> Result<(), String> {
        let amount = req.value.unwrap_or(0.0) as u64;
        let receipt = steps().join("-");
        let payload = format!(r#"{{"amount":{amount},"receipt":"{receipt}"}}"#);
        match caveat::task::host::report("refunded", &payload) {
            caveat::task::host::Reply::Accepted => Ok(()),
            caveat::task::host::Reply::Refused(reason) => Err(reason.message),
        }
    }

    fn lookup(_req: Request) -> Result<(), String> {
        Err("no lookup".into())
    }
}

export!(Probe);
