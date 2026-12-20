//! `save_sweep`, with every program opened under Caveat 1's defaults
//! (spec/caveat-defaults-0.1.md, "Asking for the defaults"). It is the sweep
//! the departure gate runs on the current build: what the gate compares with
//! rc.15 is then a session that reads its program as rc.15 did, in a release
//! whose fresh sessions read it under later defaults too. A save such a
//! session writes names no defaults, so its restore reads the same way.
//!
//!   git ls-files '*.cav' | cargo run --release --example save_sweep_caveat_1 -- [RUNS] [EVENTS]
//!
//! The sweep is `save_sweep.rs`, shared and unchanged: the gate builds that
//! file alone in rc.15's source, which knows no defaults to ask for. In a
//! release whose fresh sessions have Caveat 1's defaults the two examples
//! print the same lines.
use caveat_runtime::reactive::{Defaults, OpenOptions, ReactiveSession};

// The shared file's own `main` opens a session as this release opens any.
#[allow(dead_code)]
#[path = "save_sweep.rs"]
mod sweep;

fn main() {
    sweep::run(|source| {
        ReactiveSession::from_source_cached_with_options(
            source,
            &OpenOptions {
                defaults: Some(Defaults::Caveat1),
            },
        )
    })
}
