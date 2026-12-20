use crate::map::to_json_pretty;
use crate::reactive::{
    Defaults, OpenOptions, ReactiveSession, RestoreOptions, ViewDeltaBase, ViewPatchBase,
};
#[cfg(target_arch = "wasm32")]
use wasm_bindgen::prelude::*;

/// The WebAssembly build's allocator: the system allocator, recording
/// whether an allocation has ever failed. A failed allocation aborts the
/// instance with the trap `unreachable`, which says nothing about memory; the
/// record lets a host name the cause afterwards (`out_of_memory`). A host
/// that never frees its sessions exhausts memory this way (Glowcap round 8,
/// item 7).
#[cfg(target_arch = "wasm32")]
mod allocation {
    use std::alloc::{GlobalAlloc, Layout, System};
    use std::sync::atomic::{AtomicBool, Ordering};

    pub static FAILED: AtomicBool = AtomicBool::new(false);

    pub struct Recording;

    fn record(pointer: *mut u8) -> *mut u8 {
        if pointer.is_null() {
            FAILED.store(true, Ordering::Relaxed);
        }
        pointer
    }

    // SAFETY: each method forwards to `System` with the caller's arguments
    // unchanged, and only reads the pointer it returns.
    unsafe impl GlobalAlloc for Recording {
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            record(unsafe { System.alloc(layout) })
        }

        unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
            record(unsafe { System.alloc_zeroed(layout) })
        }

        unsafe fn realloc(&self, pointer: *mut u8, layout: Layout, size: usize) -> *mut u8 {
            record(unsafe { System.realloc(pointer, layout, size) })
        }

        unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
            unsafe { System.dealloc(pointer, layout) }
        }
    }

    #[global_allocator]
    static ALLOCATOR: Recording = Recording;
}

// The sequential, graphics and 3D sessions. A host that only runs reactive
// programs can build without them: cargo build --no-default-features.
#[cfg(feature = "games")]
pub use crate::web_games::*;

/// A generic event bridge: arithmetic, collisions, and epistemic effects all
/// execute in CAVEAT source. The host supplies only bounded event parameters.
#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
pub struct WebReactiveSession {
    inner: ReactiveSession,
    /// The view as `dispatch_view_delta_outcome` last left it; every other
    /// method that changes the session clears it.
    delta_base: ViewDeltaBase,
    /// The view as `dispatch_view_patch_outcome` last left it; every other
    /// method that changes the session clears it.
    patch_base: ViewPatchBase,
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
impl WebReactiveSession {
    #[cfg_attr(target_arch = "wasm32", wasm_bindgen(constructor))]
    pub fn new(source: &str) -> Result<WebReactiveSession, String> {
        Ok(Self {
            inner: ReactiveSession::from_source_cached(source)?,
            delta_base: ViewDeltaBase::default(),
            patch_base: ViewPatchBase::default(),
        })
    }

    pub fn snapshot(&self) -> String {
        to_json_pretty(&self.inner.snapshot()).expect("finite reactive snapshot")
    }

    /// The same snapshot as compact JSON, for a host that parses it rather
    /// than shows the text.
    pub fn snapshot_compact(&self) -> String {
        serde_json::to_string(&self.inner.snapshot()).expect("finite reactive snapshot")
    }

    /// Whether this runtime instance has failed to allocate memory. After a
    /// trap, true means the instance ran out of WebAssembly memory, as when
    /// sessions are never freed or a restored save is too large for it.
    /// Reading it is safe after a trap; nothing else is. Always false
    /// outside WebAssembly.
    pub fn out_of_memory() -> bool {
        #[cfg(target_arch = "wasm32")]
        return allocation::FAILED.load(std::sync::atomic::Ordering::Relaxed);
        #[cfg(not(target_arch = "wasm32"))]
        false
    }

    /// Advisory warnings for a program that loads, as JSON
    /// (spec/caveat-check-0.1.md). Errors as `new` does when it does not.
    pub fn check(source: &str) -> Result<String, String> {
        let report = crate::reactive::check_source(source)?;
        to_json_pretty(&report).map_err(|error| error.to_string())
    }

    /// `check`, with the checks asked for as well: `unused` adds C007
    /// `unused-declaration`.
    pub fn check_with(source: &str, unused: bool) -> Result<String, String> {
        let options = crate::reactive::CheckOptions {
            unused,
            ..Default::default()
        };
        let report = crate::reactive::check_source_with(source, options)?;
        to_json_pretty(&report).map_err(|error| error.to_string())
    }

    /// `check`, with the checks `options` asks for, as JSON:
    /// `{"unused": true}` adds C007, `{"records": true}` adds C008, and
    /// `"save": TEXT` with `records` adds C009 for that save, and
    /// `{"withdrawals": true}` adds C010 and C011, and `{"names": true}`
    /// adds C012, and `{"caveat2": true}` adds C014, C015 and C016. An unknown
    /// option is an error, so a host learns this build does not have it.
    pub fn check_options(source: &str, options: &str) -> Result<String, String> {
        #[derive(serde::Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Options {
            #[serde(default)]
            unused: bool,
            #[serde(default)]
            records: bool,
            #[serde(default)]
            names: bool,
            #[serde(default)]
            withdrawals: bool,
            #[serde(default, rename = "caveat2")]
            caveat_2: bool,
            save: Option<String>,
        }
        let Options {
            unused,
            records,
            names,
            withdrawals,
            caveat_2,
            save,
        } = serde_json::from_str(options).map_err(|error| format!("check options: {error}"))?;
        let options = crate::reactive::CheckOptions {
            unused,
            records,
            names,
            withdrawals,
            caveat_2,
        };
        let report = match save {
            Some(save) => crate::reactive::check_save_with(source, &save, options)?,
            None => crate::reactive::check_source_with(source, options)?,
        };
        to_json_pretty(&report).map_err(|error| error.to_string())
    }

    /// The program's events, states, bindings and declared names, as JSON
    /// (spec/caveat-interface-0.1.md). Errors as `new` does when it does not load.
    pub fn interface(source: &str) -> Result<String, String> {
        let interface = crate::reactive::interface_source(source)?;
        to_json_pretty(&interface).map_err(|error| error.to_string())
    }

    pub fn dispatch(&mut self, event: &str, payload_json: &str) -> Result<String, String> {
        self.forget_views();
        self.inner
            .dispatch_json(event, payload_json)
            .and_then(|snapshot| to_json_pretty(&snapshot))
    }

    /// Structured refusals are returned values; every thrown error is fatal.
    /// Uses the same interpreter/transaction as dispatch. See Dispatch 0.1.
    pub fn dispatch_outcome(&mut self, event: &str, payload_json: &str) -> Result<String, String> {
        self.forget_views();
        match self.inner.dispatch_outcome_json(event, payload_json) {
            Ok(outcome) => serde_json::to_string(&outcome).map_err(|error| error.to_string()),
            Err(fatal) => {
                Err(serde_json::to_string(&fatal).expect("serializable fatal dispatch error"))
            }
        }
    }

    /// `dispatch_outcome` for an event the host says `agent` sent. See
    /// spec/caveat-agents-0.1.md.
    pub fn dispatch_outcome_as(
        &mut self,
        event: &str,
        payload_json: &str,
        agent: &str,
    ) -> Result<String, String> {
        self.forget_views();
        match self
            .inner
            .dispatch_outcome_as_json(event, payload_json, Some(agent))
        {
            Ok(outcome) => serde_json::to_string(&outcome).map_err(|error| error.to_string()),
            Err(fatal) => {
                Err(serde_json::to_string(&fatal).expect("serializable fatal dispatch error"))
            }
        }
    }

    /// `dispatch_view_outcome` for an event the host says `agent` sent.
    pub fn dispatch_view_outcome_as(
        &mut self,
        event: &str,
        payload_json: &str,
        agent: &str,
    ) -> Result<String, String> {
        self.forget_views();
        match self
            .inner
            .dispatch_view_outcome_as_json(event, payload_json, Some(agent))
        {
            Ok(outcome) => serde_json::to_string(&outcome).map_err(|error| error.to_string()),
            Err(fatal) => {
                Err(serde_json::to_string(&fatal).expect("serializable fatal dispatch error"))
            }
        }
    }

    /// `dispatch_view_fields_outcome` for an event the host says `agent` sent.
    pub fn dispatch_view_fields_outcome_as(
        &mut self,
        event: &str,
        payload_json: &str,
        fields_json: &str,
        agent: &str,
    ) -> Result<String, String> {
        let fields = crate::reactive::ViewFields::from_json(fields_json)?;
        self.forget_views();
        match self.inner.dispatch_view_fields_outcome_as_json(
            event,
            payload_json,
            fields,
            Some(agent),
        ) {
            Ok(outcome) => serde_json::to_string(&outcome).map_err(|error| error.to_string()),
            Err(fatal) => {
                Err(serde_json::to_string(&fatal).expect("serializable fatal dispatch error"))
            }
        }
    }

    /// `dispatch_view_delta_outcome` for an event the host says `agent` sent.
    pub fn dispatch_view_delta_outcome_as(
        &mut self,
        event: &str,
        payload_json: &str,
        agent: &str,
    ) -> Result<String, String> {
        self.patch_base.clear();
        match self.inner.dispatch_view_delta_outcome_as_json_from(
            &mut self.delta_base,
            event,
            payload_json,
            Some(agent),
        ) {
            Ok(outcome) => serde_json::to_string(&outcome).map_err(|error| error.to_string()),
            Err(fatal) => {
                Err(serde_json::to_string(&fatal).expect("serializable fatal dispatch error"))
            }
        }
    }

    /// `dispatch_outcome` with the view after an accepted event, as `view`
    /// returns it, in place of the snapshot, which is not built. A refusal is
    /// the same returned value and a fatal error the same thrown report. See
    /// Dispatch 0.1.
    pub fn dispatch_view_outcome(
        &mut self,
        event: &str,
        payload_json: &str,
    ) -> Result<String, String> {
        self.forget_views();
        match self.inner.dispatch_view_outcome_json(event, payload_json) {
            Ok(outcome) => serde_json::to_string(&outcome).map_err(|error| error.to_string()),
            Err(fatal) => {
                Err(serde_json::to_string(&fatal).expect("serializable fatal dispatch error"))
            }
        }
    }

    /// `dispatch_view_outcome` with only the view fields `fields_json` names,
    /// a JSON array of field names. An unknown or repeated name throws before
    /// the event is applied. See spec/caveat-view-0.1.md.
    pub fn dispatch_view_fields_outcome(
        &mut self,
        event: &str,
        payload_json: &str,
        fields_json: &str,
    ) -> Result<String, String> {
        let fields = crate::reactive::ViewFields::from_json(fields_json)?;
        self.forget_views();
        match self
            .inner
            .dispatch_view_fields_outcome_json(event, payload_json, fields)
        {
            Ok(outcome) => serde_json::to_string(&outcome).map_err(|error| error.to_string()),
            Err(fatal) => {
                Err(serde_json::to_string(&fatal).expect("serializable fatal dispatch error"))
            }
        }
    }

    /// What `dispatch_view_outcome` would return for this event, run on a copy
    /// of the session that is then dropped: this session, its save and its
    /// delta base are unchanged, whatever the outcome. See
    /// spec/caveat-dispatch-0.1.md, "The what-if path".
    pub fn what_if_view_outcome(&self, event: &str, payload_json: &str) -> Result<String, String> {
        self.what_if_view(event, payload_json, None)
    }

    /// `what_if_view_outcome` for an event the host says `agent` sent: what
    /// `dispatch_view_outcome_as` would return. See spec/caveat-agents-0.1.md.
    pub fn what_if_view_outcome_as(
        &self,
        event: &str,
        payload_json: &str,
        agent: &str,
    ) -> Result<String, String> {
        self.what_if_view(event, payload_json, Some(agent))
    }

    /// `what_if_view_outcome` with only the view fields `fields_json` names,
    /// as `dispatch_view_fields_outcome` takes them.
    pub fn what_if_view_fields_outcome(
        &self,
        event: &str,
        payload_json: &str,
        fields_json: &str,
    ) -> Result<String, String> {
        self.what_if_view_fields(event, payload_json, fields_json, None)
    }

    /// `what_if_view_fields_outcome` for an event the host says `agent` sent.
    pub fn what_if_view_fields_outcome_as(
        &self,
        event: &str,
        payload_json: &str,
        fields_json: &str,
        agent: &str,
    ) -> Result<String, String> {
        self.what_if_view_fields(event, payload_json, fields_json, Some(agent))
    }

    fn what_if_view(
        &self,
        event: &str,
        payload_json: &str,
        agent: Option<&str>,
    ) -> Result<String, String> {
        let mut copy = self.inner.clone();
        match copy.dispatch_view_outcome_as_json(event, payload_json, agent) {
            Ok(outcome) => serde_json::to_string(&outcome).map_err(|error| error.to_string()),
            Err(fatal) => {
                Err(serde_json::to_string(&fatal).expect("serializable fatal dispatch error"))
            }
        }
    }

    fn what_if_view_fields(
        &self,
        event: &str,
        payload_json: &str,
        fields_json: &str,
        agent: Option<&str>,
    ) -> Result<String, String> {
        let fields = crate::reactive::ViewFields::from_json(fields_json)?;
        let mut copy = self.inner.clone();
        match copy.dispatch_view_fields_outcome_as_json(event, payload_json, fields, agent) {
            Ok(outcome) => serde_json::to_string(&outcome).map_err(|error| error.to_string()),
            Err(fatal) => {
                Err(serde_json::to_string(&fatal).expect("serializable fatal dispatch error"))
            }
        }
    }

    /// The per-event view, as compact JSON. See spec/caveat-view-0.1.md.
    pub fn view(&self) -> String {
        serde_json::to_string(&self.inner.view()).expect("finite reactive view")
    }

    /// The per-event view in schema 0.2, as compact JSON. See
    /// spec/caveat-view-0.2.md.
    pub fn view_v2(&self) -> String {
        serde_json::to_string(&self.inner.view_v2()).expect("finite reactive view")
    }

    /// `dispatch_outcome` with the View 0.2 delta of an accepted event in
    /// place of the snapshot. A refusal is the same returned value and a fatal
    /// error the same thrown report. See spec/caveat-view-0.2.md.
    pub fn dispatch_view_delta_outcome(
        &mut self,
        event: &str,
        payload_json: &str,
    ) -> Result<String, String> {
        self.patch_base.clear();
        match self.inner.dispatch_view_delta_outcome_json_from(
            &mut self.delta_base,
            event,
            payload_json,
        ) {
            Ok(outcome) => serde_json::to_string(&outcome).map_err(|error| error.to_string()),
            Err(fatal) => {
                Err(serde_json::to_string(&fatal).expect("serializable fatal dispatch error"))
            }
        }
    }

    /// Everything the session knows that an event can change, as JSON a host
    /// can store. See spec/caveat-save-0.1.md.
    pub fn save(&self) -> Result<String, String> {
        self.inner.save_json()
    }

    /// The replay save while the session's accepted events fit in one and it
    /// is smaller, otherwise the state save `save` returns. `restore` takes
    /// either. See spec/caveat-replay-save-0.1.md.
    pub fn save_compact(&self) -> Result<String, String> {
        self.inner.save_compact_json()
    }

    /// `save_compact` with the positional replay save, which holds more
    /// events. See spec/caveat-replay-save-0.2.md.
    pub fn save_compact_positional(&self) -> Result<String, String> {
        self.inner.save_compact_positional_json()
    }

    /// The records departed since the last drain, as a JSON array, and an
    /// empty archive. See spec/caveat-departure-0.1.md, "The archive".
    pub fn drain_archive(&mut self) -> String {
        self.forget_views();
        serde_json::to_string(&self.inner.drain_archive()).expect("finite archive entries")
    }

    /// How many departed records wait in the archive.
    pub fn undrained(&self) -> usize {
        self.inner.undrained()
    }

    /// A session of `source` resumed from a state save, without replaying
    /// events, or from a replay save, by dispatching its events again.
    pub fn restore(source: &str, saved: &str) -> Result<WebReactiveSession, String> {
        Ok(Self {
            inner: ReactiveSession::restore_json(source, saved)?,
            delta_base: ViewDeltaBase::default(),
            patch_base: ViewPatchBase::default(),
        })
    }

    /// Restore with an explicit interpretation for an older, unmarked module
    /// save. `options` is JSON: `{"moduleBindings":"scoped"}` or
    /// `{"moduleBindings":"legacy-hold-capture"}`. Unknown options and a
    /// choice conflicting with the save's recorded interpretation are errors.
    pub fn restore_options(
        source: &str,
        saved: &str,
        options: &str,
    ) -> Result<WebReactiveSession, String> {
        // Serde structs also accept positional arrays. This public JSON
        // options interface takes an object; then decode the original text
        // so duplicate fields are still refused rather than collapsed.
        if !options.trim_start().starts_with('{') {
            return Err("invalid restore options: expected an object".into());
        }
        let options: RestoreOptions = serde_json::from_str(options)
            .map_err(|error| format!("invalid restore options: {error}"))?;
        Ok(Self {
            inner: ReactiveSession::restore_json_with_options(source, saved, &options)?,
            delta_base: ViewDeltaBase::default(),
            patch_base: ViewPatchBase::default(),
        })
    }

    /// The defaults a session opened without asking reads its program under
    /// in this release, as the number `open_options` names them by: 1 for
    /// Caveat 1's, 2 for Caveat 2's. They are also the latest this release
    /// opens a session under.
    pub fn fresh_defaults() -> u8 {
        Defaults::FRESH.number()
    }

    /// A session of `source` opened fresh as a host asks. `options` is JSON:
    /// `{"defaults":1}` reads the program under Caveat 1's defaults and
    /// `{"defaults":2}` under Caveat 2's (spec/caveat-defaults-0.1.md), and
    /// `{}` is `new`. Unknown options, and defaults this release does not
    /// open a session under, are errors.
    pub fn open_options(source: &str, options: &str) -> Result<WebReactiveSession, String> {
        // As `restore_options`: an object, decoded from the original text
        // so that a repeated field is refused rather than collapsed.
        if !options.trim_start().starts_with('{') {
            return Err("invalid open options: expected an object".into());
        }
        let options: OpenOptions = serde_json::from_str(options)
            .map_err(|error| format!("invalid open options: {error}"))?;
        Ok(Self {
            inner: ReactiveSession::from_source_cached_with_options(source, &options)?,
            delta_base: ViewDeltaBase::default(),
            patch_base: ViewPatchBase::default(),
        })
    }

    /// The defaults `open_options` is asked for to open a session of the
    /// same source that reads the program as this one does: 2 where this
    /// session's saves name Caveat 2's defaults, and 1 where they name none,
    /// as under Caveat 1's defaults and for a program both read alike.
    pub fn defaults(&self) -> u8 {
        self.inner.named_defaults().number()
    }

    /// `dispatch_view_outcome` with the View 0.1 patch of an accepted event
    /// in place of the view: what changed since the view as of `held`, the
    /// sequence of the view the host holds from the last call, or every
    /// member when `held` is `None` or that view is no longer kept. A refusal
    /// is the same returned value and a fatal error the same thrown report.
    /// See spec/caveat-view-patch-0.1.md.
    pub fn dispatch_view_patch_outcome(
        &mut self,
        event: &str,
        payload_json: &str,
        held: Option<f64>,
    ) -> Result<String, String> {
        self.view_patch(event, payload_json, held, None)
    }

    /// `dispatch_view_patch_outcome` for an event the host says `agent` sent.
    pub fn dispatch_view_patch_outcome_as(
        &mut self,
        event: &str,
        payload_json: &str,
        held: Option<f64>,
        agent: &str,
    ) -> Result<String, String> {
        self.view_patch(event, payload_json, held, Some(agent))
    }

    /// Binary wire encoding of `dispatch_view_patch_outcome` for low-overhead
    /// host decoding into frozen View 0.1 objects without JSON serialization
    /// or `JSON.parse`. Fatal errors keep the same JSON error string.
    pub fn dispatch_view_patch_binary_outcome(
        &mut self,
        event: &str,
        payload_json: &str,
        held: Option<f64>,
    ) -> Result<Vec<u8>, String> {
        self.view_patch_binary(event, payload_json, held, None)
    }

    /// `dispatch_view_patch_binary_outcome` for an event the host says `agent` sent.
    pub fn dispatch_view_patch_binary_outcome_as(
        &mut self,
        event: &str,
        payload_json: &str,
        held: Option<f64>,
        agent: &str,
    ) -> Result<Vec<u8>, String> {
        self.view_patch_binary(event, payload_json, held, Some(agent))
    }

    /// Dispatch and return the per-event view rather than the full snapshot.
    pub fn dispatch_view(&mut self, event: &str, payload_json: &str) -> Result<String, String> {
        self.forget_views();
        self.inner
            .dispatch_view_json(event, payload_json)
            .map(|view| serde_json::to_string(&view).expect("finite reactive view"))
    }
}

impl WebReactiveSession {
    /// Forget both kept views, as after anything but their own dispatch
    /// changes the session.
    fn forget_views(&mut self) {
        self.delta_base.clear();
        self.patch_base.clear();
    }

    fn view_patch(
        &mut self,
        event: &str,
        payload_json: &str,
        held: Option<f64>,
        agent: Option<&str>,
    ) -> Result<String, String> {
        self.delta_base.clear();
        // A sequence is a whole number; anything else holds no view.
        let held = held
            .filter(|held| held.fract() == 0.0 && *held >= 0.0)
            .map(|held| held as u64);
        match self.inner.dispatch_view_patch_outcome_text_from(
            &mut self.patch_base,
            held,
            event,
            payload_json,
            agent,
        ) {
            Ok(text) => Ok(text),
            Err(fatal) => {
                Err(serde_json::to_string(&fatal).expect("serializable fatal dispatch error"))
            }
        }
    }

    fn view_patch_binary(
        &mut self,
        event: &str,
        payload_json: &str,
        held: Option<f64>,
        agent: Option<&str>,
    ) -> Result<Vec<u8>, String> {
        self.delta_base.clear();
        // A sequence is a whole number; anything else holds no view.
        let held = held
            .filter(|held| held.fract() == 0.0 && *held >= 0.0)
            .map(|held| held as u64);
        match self.inner.dispatch_view_patch_outcome_binary_from(
            &mut self.patch_base,
            held,
            event,
            payload_json,
            agent,
        ) {
            Ok(bytes) => Ok(bytes),
            Err(fatal) => {
                Err(serde_json::to_string(&fatal).expect("serializable fatal dispatch error"))
            }
        }
    }
}

#[cfg(test)]
mod restore_options_tests {
    use super::WebReactiveSession;
    use crate::reactive::Defaults;

    #[test]
    fn malformed_options_are_refused_before_source_or_save_loading() {
        for options in [
            "not JSON",
            "[]",
            r#"["scoped"]"#,
            "null",
            r#"{"unknown":true}"#,
            r#"{"moduleBindings":"guess"}"#,
            r#"{"moduleBindings":null}"#,
            r#"{"moduleBindings":"scoped","moduleBindings":"legacy-hold-capture"}"#,
        ] {
            let error = WebReactiveSession::restore_options("", "not a save", options)
                .err()
                .expect("invalid options must fail");
            assert!(
                error.starts_with("invalid restore options:"),
                "{options}: {error}"
            );
        }
    }

    #[test]
    fn malformed_open_options_are_refused_before_the_source_is_read() {
        for options in [
            "not JSON",
            "[]",
            "[1]",
            "null",
            r#"{"unknown":true}"#,
            r#"{"defaults":"1"}"#,
            r#"{"defaults":null}"#,
            r#"{"defaults":0}"#,
            r#"{"defaults":3}"#,
            r#"{"defaults":1.5}"#,
            r#"{"defaults":-1}"#,
            r#"{"defaults":1,"defaults":1}"#,
            r#"{"moduleBindings":"scoped"}"#,
        ] {
            let error = WebReactiveSession::open_options("not a program", options)
                .err()
                .expect("invalid options must fail");
            assert!(
                error.starts_with("invalid open options:"),
                "{options}: {error}"
            );
        }
    }

    #[test]
    fn open_options_open_the_session_new_opens() {
        let source = include_str!("../tests/fixtures/only-if-functions/v1.0.0-numeric.cav");
        let session = WebReactiveSession::new(source).unwrap();
        // Asked for nothing, or for the defaults `new` opens under.
        let fresh = WebReactiveSession::fresh_defaults();
        let asked = format!(r#"{{"defaults":{fresh}}}"#);
        let spaced = format!(r#" {{ "defaults" : {fresh} }} "#);
        for options in ["{}", asked.as_str(), spaced.as_str()] {
            let opened = WebReactiveSession::open_options(source, options).unwrap();
            assert_eq!(opened.snapshot(), session.snapshot(), "{options}");
            assert_eq!(opened.save().unwrap(), session.save().unwrap(), "{options}");
            assert_eq!(opened.defaults(), session.defaults(), "{options}");
        }
        // A session asked for Caveat 1's says so, as one restored from its
        // save does.
        let first = WebReactiveSession::open_options(source, r#"{"defaults":1}"#).unwrap();
        assert_eq!(first.defaults(), 1);
        let restored = WebReactiveSession::restore(source, &first.save().unwrap()).unwrap();
        assert_eq!(restored.defaults(), 1);
        // A program that does not load fails as it does for `new`.
        assert_eq!(
            WebReactiveSession::open_options("not a program", "{}").err(),
            WebReactiveSession::new("not a program").err()
        );
    }

    #[test]
    fn open_options_open_under_no_later_defaults_than_fresh_ones() {
        let source = include_str!("../tests/fixtures/only-if-functions/v1.0.0-numeric.cav");
        let fresh = WebReactiveSession::fresh_defaults();
        assert_eq!(fresh, Defaults::FRESH.number());
        for (defaults, number) in [(Defaults::Caveat1, 1), (Defaults::Caveat2, 2)] {
            assert_eq!(defaults.number(), number);
            let opened =
                WebReactiveSession::open_options(source, &format!(r#"{{"defaults":{number}}}"#));
            assert_eq!(opened.is_ok(), number <= fresh, "{number}");
            if let Err(error) = opened {
                assert!(
                    error.starts_with("cannot open a session under Caveat 2's defaults"),
                    "{error}"
                );
            }
        }
    }

    #[test]
    fn options_restore_keeps_an_unaffected_save_and_snapshot() {
        let source = include_str!("../tests/fixtures/only-if-functions/v1.0.0-numeric.cav");
        let session = WebReactiveSession::new(source).unwrap();
        let saved = session.save().unwrap();
        for options in ["{}", r#"{"moduleBindings":"scoped"}"#] {
            let restored = WebReactiveSession::restore_options(source, &saved, options).unwrap();
            assert_eq!(restored.snapshot(), session.snapshot());
            assert_eq!(restored.save().unwrap(), saved);
        }
    }
}
