"""Tests for Python host (open_host, file_store, memory_store), handoff and Node interop."""

from __future__ import annotations

import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from typing import Any, Callable, Dict, List, Optional

import caveat_lang as caveat

REPO = pathlib.Path(__file__).resolve().parents[2]
KIT_STARTER = REPO / "kit" / "lib" / "starter.mjs"
KIT_STARTER_NODE = REPO / "kit" / "lib" / "starter-node.mjs"
KIT_NODE = REPO / "kit" / "lib" / "node.mjs"
KIT_CLI = REPO / "kit" / "bin" / "caveat.mjs"
DIST_REACTIVE = REPO / "dist" / "pkg-reactive" / "caveat_runtime_bg.wasm"

ASSESSMENT_PROGRAM = """
claim ready;
evidence probe from "soil probe";
evidence review from "operator review";
readings samples from probe window 2;
decisions approve limit 4;
agent sensor sends observe;
agent reviewer sends decide, retract, finish;
event observe score min 0 max 100;
event decide;
event retract;
event finish;
on observe sample samples = score supports ready;
on decide when has_sample(samples) and latest(samples) >= 50 commit approve because enough using latest(samples);
on retract reveal review opposes ready;
on retract reopen approve because review;
on finish when committed(approve) resolve approve = 1 because latest(samples);
bind hud.score = latest(samples) when has_sample(samples);
"""

SIMPLE_PROGRAM = """
claim warm;
evidence sensor from "thermometer";
readings temps from sensor window 2;
decisions heat limit 4;
event read value min -40 max 60;
event decide;
on read sample temps = value supports warm;
on decide when has_sample(temps) commit heat because enough using latest(temps);
bind hud.temp = latest(temps) when has_sample(temps);
"""


def _can_run_node_interop() -> bool:
    return (
        shutil.which("node") is not None
        and DIST_REACTIVE.is_file()
        and KIT_STARTER.is_file()
        and KIT_STARTER_NODE.is_file()
    )


class TestHandoff(unittest.TestCase):
    def test_scope_session_restricts_events_and_records_accepted(self) -> None:
        with caveat.open(ASSESSMENT_PROGRAM) as session:
            scoped = caveat.scope_session(session, ["observe"], agent="sensor")
            self.assertEqual(scoped.events, ("observe",))
            self.assertEqual(scoped.agent, "sensor")
            self.assertEqual(scoped.state, "open")

            # Outside event is refused as input/unknown_event and changes nothing.
            refused = scoped.dispatch("decide")
            self.assertIsInstance(refused, caveat.Rejected)
            assert isinstance(refused, caveat.Rejected)
            self.assertEqual((refused.origin, refused.code), ("input", "unknown_event"))
            self.assertEqual(scoped.accepted, [])

            # what_if outside scope also refuses without mutating.
            what_refused = scoped.what_if("decide")
            self.assertIsInstance(what_refused, caveat.Rejected)

            # Wrong agent raises ValueError.
            with self.assertRaises(ValueError):
                scoped.dispatch("observe", {"score": 80}, agent="reviewer")

            # Bad payload fails before scope refusal.
            with self.assertRaises(caveat.PayloadError):
                scoped.dispatch("decide", {"bad": float("nan")})

            # Permitted event succeeds, what_if works, and accepted keeps fresh copies.
            preview = scoped.what_if("observe", {"score": 80})
            self.assertIsInstance(preview, caveat.AcceptedView)
            self.assertEqual(scoped.snapshot()["sequence"], 0)

            accepted = scoped.dispatch("observe", {"score": 80})
            self.assertIsInstance(accepted, caveat.Accepted)
            self.assertEqual(scoped.accepted, [{"event": "observe", "payload": {"score": 80}, "agent": "sensor"}])

            # Mutating returned accepted list does not mutate internal record.
            copy = scoped.accepted
            copy[0]["payload"]["score"] = 0
            self.assertEqual(scoped.accepted[0]["payload"]["score"], 80)

    def test_replay_onto_replays_accepted_and_reports_conflicts(self) -> None:
        with caveat.open(ASSESSMENT_PROGRAM) as source_session:
            sensor = caveat.scope_session(source_session, ["observe"], agent="sensor")
            reviewer = caveat.scope_session(source_session, ["decide"], agent="reviewer")
            self.assertIsInstance(sensor.dispatch_view("observe", {"score": 75}), caveat.AcceptedView)
            self.assertIsInstance(reviewer.dispatch_view_delta("decide"), caveat.AcceptedDelta)
            recorded = [*sensor.accepted, *reviewer.accepted]

        # Replaying in order succeeds on a fresh session.
        with caveat.open(ASSESSMENT_PROGRAM) as target:
            result = caveat.replay_onto(target, recorded)
            self.assertEqual(len(result["accepted"]), 2)
            self.assertEqual(result["conflicts"], [])
            self.assertEqual(target.snapshot()["sequence"], 2)

        # Replaying a wrong-agent entry reports a conflict and continues with valid entries.
        with caveat.open(ASSESSMENT_PROGRAM) as target:
            mixed = [
                {"event": "observe", "payload": {"score": 75}, "agent": "reviewer"},
                {"event": "observe", "payload": {"score": 80}, "agent": "sensor"},
            ]
            result = caveat.replay_onto(target, mixed)
            self.assertEqual(len(result["conflicts"]), 1)
            self.assertEqual(result["conflicts"][0]["index"], 0)
            self.assertEqual(result["conflicts"][0]["outcome"]["code"], "wrong_agent")
            self.assertEqual(len(result["accepted"]), 1)
            self.assertEqual(target.snapshot()["sequence"], 1)


class TestHostAndStores(unittest.TestCase):
    def test_host_lifecycle_assessment_waiting_request_dependents_and_scope(self) -> None:
        store = caveat.memory_store()
        with caveat.open_host(ASSESSMENT_PROGRAM, store, log=True) as host:
            self.assertEqual(host.state, "open")
            self.assertEqual(host.sequence, 0)
            self.assertEqual(host.source_sha256, caveat.source_digest(ASSESSMENT_PROGRAM))
            self.assertEqual(host.assessment("approve")["status"], "none")
            self.assertFalse(host.permits("approve"))
            self.assertIsNone(host.waiting_request("approve"))

            # Unknown decision / dependent raises StarterError("unknown").
            with self.assertRaises(caveat.StarterError) as ctx:
                host.assessment("missing")
            self.assertEqual(ctx.exception.kind, "unknown")
            self.assertIsInstance(ctx.exception, caveat.CaveatError)
            with self.assertRaises(caveat.StarterError) as ctx2:
                host.dependents("missing")
            self.assertEqual(ctx2.exception.kind, "unknown")

            # Wrong agent is handled=True, accepted=False.
            bad = host.send("observe", {"score": 80}, agent="reviewer")
            self.assertTrue(bad["handled"])
            self.assertFalse(bad["accepted"])
            self.assertEqual(bad["rejection"]["code"], "wrong_agent")

            # PayloadError is handled=False, accepted=False.
            unhandled = host.send("observe", {"score": float("inf")}, agent="sensor")
            self.assertFalse(unhandled["handled"])
            self.assertFalse(unhandled["accepted"])
            self.assertEqual(unhandled["error"]["kind"], "payload")

            # Scoped host routes through the host's log, checkpoint and agent boundary.
            sensor_scope = host.scope(["observe"], agent="sensor")
            scope_refused = sensor_scope.send("decide")
            self.assertTrue(scope_refused["handled"])
            self.assertFalse(scope_refused["accepted"])
            self.assertEqual(scope_refused["rejection"]["code"], "unknown_event")

            s1 = sensor_scope.send("observe", {"score": 80})
            self.assertTrue(s1["handled"] and s1["accepted"] and s1["durable"] and s1["archived"])
            self.assertEqual(s1["sequence"], 1)

            reviewer_scope = host.scope(["decide", "retract", "finish"], agent="reviewer")
            s2 = reviewer_scope.send("decide")
            self.assertTrue(s2["accepted"])
            self.assertTrue(host.permits("approve"))
            self.assertEqual(host.waiting_request("approve"), "approve@1")
            self.assertEqual(host.assessment("approve")["status"], "in_force")
            self.assertEqual(host.assessment("approve")["revision"], "approve@1")
            self.assertEqual(len(host.history("approve")), 1)

            dep = host.dependents("samples")
            self.assertEqual(dep["decisions"][0]["id"], "approve@1")

            # Resolving clears waiting_request while permits stays True.
            s3 = reviewer_scope.send("finish")
            self.assertTrue(s3["accepted"])
            self.assertTrue(host.permits("approve"))
            self.assertIsNone(host.waiting_request("approve"))

            # Reopening clears permits and waiting_request.
            s4 = reviewer_scope.send("retract")
            self.assertTrue(s4["accepted"])
            self.assertFalse(host.permits("approve"))
            self.assertIsNone(host.waiting_request("approve"))
            self.assertEqual(host.assessment("approve")["status"], "reopened")

            # resync
            self.assertEqual(host.resync(4), {"resync": False, "sequence": 4})
            synced = host.resync(2)
            self.assertTrue(synced["resync"])
            self.assertEqual(synced["sequence"], 4)

        # Closed host refuses further operations.
        self.assertEqual(host.state, "closed")
        with self.assertRaises(caveat.StarterError) as closed_ctx:
            host.view()
        self.assertEqual(closed_ctx.exception.kind, "closed")

    def test_file_store_accepts_path_persists_archive_and_recovers_torn_lines(self) -> None:
        with tempfile.TemporaryDirectory(prefix="caveat-py-host-") as tmp:
            store_dir = pathlib.Path(tmp) / "ledger"
            # Opening directly with a Path (or str) creates a file_store.
            with caveat.open_host(SIMPLE_PROGRAM, store_dir) as host:
                for value in (10, 20, 30, 40):
                    res = host.send("read", {"value": value})
                    self.assertTrue(res["accepted"] and res["durable"] and res["archived"])
                host.send("decide")
                archived = host.archive()
                self.assertGreater(len(archived), 0)

            # Append a torn trailing line to archive.jsonl; reopening must truncate it cleanly.
            archive_path = store_dir / "archive.jsonl"
            with open(archive_path, "ab") as handle:
                handle.write(b'{"number":999,"truncated":true')

            with caveat.open_host(SIMPLE_PROGRAM, str(store_dir)) as reopened:
                self.assertEqual(reopened.sequence, 5)
                self.assertTrue(reopened.permits("heat"))
                self.assertEqual(reopened.archive(), archived)
                explained = caveat.explain(reopened.snapshot(), archive=reopened.archive())
                self.assertEqual(explained["schema"], caveat.EXPLAIN_SCHEMA)

            # Wrong source text is refused with StarterError("source").
            with self.assertRaises(caveat.StarterError) as src_ctx:
                caveat.open_host(ASSESSMENT_PROGRAM, store_dir)
            self.assertEqual(src_ctx.exception.kind, "source")

    def test_log_mode_refusals_durability_retry_and_torn_line_replay(self) -> None:
        # Store without log methods is refused for log=True.
        class MinimalStore:
            durable = False

            def read_checkpoint(self) -> Optional[str]:
                return None

            def write_checkpoint(self, text: str) -> None:
                pass

            def read_chunks(self) -> List[Dict[str, Any]]:
                return []

            def append_chunks(self, chunks: List[Dict[str, Any]]) -> None:
                pass

        with self.assertRaises(caveat.StarterError) as missing_ctx:
            caveat.open_host(SIMPLE_PROGRAM, MinimalStore(), log=True)
        self.assertEqual(missing_ctx.exception.kind, "store")

        # No-log host refuses log-backed checkpoint, and log host refuses no-log checkpoint.
        with tempfile.TemporaryDirectory(prefix="caveat-py-log-") as tmp:
            log_dir = pathlib.Path(tmp) / "with-log"
            with caveat.open_host(ASSESSMENT_PROGRAM, log_dir, log=True) as host:
                host.send("observe", {"score": 85}, agent="sensor")
                host.send("decide", agent="reviewer")

            with self.assertRaises(caveat.StarterError) as nolog_ctx:
                caveat.open_host(ASSESSMENT_PROGRAM, log_dir, log=False)
            self.assertEqual(nolog_ctx.exception.kind, "store")

            nolog_dir = pathlib.Path(tmp) / "without-log"
            with caveat.open_host(ASSESSMENT_PROGRAM, nolog_dir, log=False) as host:
                host.send("observe", {"score": 85}, agent="sensor")

            with self.assertRaises(caveat.StarterError) as mismatch_ctx:
                caveat.open_host(ASSESSMENT_PROGRAM, nolog_dir, log=True)
            self.assertEqual(mismatch_ctx.exception.kind, "store")

            # Tamper with events.jsonl digest -> refused on reopen.
            events_file = log_dir / "events.jsonl"
            original_events = events_file.read_bytes()
            events_file.write_bytes(original_events.replace(b"85", b"86"))
            with self.assertRaises(caveat.StarterError) as digest_ctx:
                caveat.open_host(ASSESSMENT_PROGRAM, log_dir, log=True)
            self.assertEqual(digest_ctx.exception.kind, "store")
            self.assertIn("digest", str(digest_ctx.exception))

            # Restore valid log, append a complete uncheckpointed line + a torn line.
            events_file.write_bytes(
                original_events
                + b'{"event":"retract","payload":{},"agent":"reviewer"}\n'
                + b'{"event":"finish","truncated":'
            )
            with caveat.open_host(ASSESSMENT_PROGRAM, log_dir, log=True) as recovered:
                self.assertEqual(recovered.sequence, 3)
                self.assertEqual(recovered.assessment("approve")["status"], "reopened")

        # Failing append_log that wrote before raising does not duplicate on retry;
        # failing write_checkpoint with log=True still reports durable=True and replays cleanly.
        backing = caveat.memory_store()
        fail_append_after_write = False
        fail_checkpoint = False

        class FlakyStore:
            durable = True

            def read_checkpoint(self) -> Optional[str]:
                return backing.read_checkpoint()

            def write_checkpoint(self, text: str) -> None:
                if fail_checkpoint:
                    raise OSError("checkpoint disk full")
                backing.write_checkpoint(text)

            def read_chunks(self) -> List[Dict[str, Any]]:
                return backing.read_chunks()

            def append_chunks(self, chunks: List[Dict[str, Any]]) -> None:
                backing.append_chunks(chunks)

            def read_log(self) -> List[str]:
                return backing.read_log()

            def append_log(self, line: str) -> None:
                backing.append_log(line)
                if fail_append_after_write:
                    raise OSError("fsync failed after append")

            def acquire_lock(self) -> Callable[[], None]:
                return backing.acquire_lock()

        with caveat.open_host(SIMPLE_PROGRAM, FlakyStore(), log=True) as host:
            fail_append_after_write = True
            r1 = host.send("read", {"value": 12})
            self.assertFalse(r1["durable"])
            self.assertIn("store_error", r1)

            fail_append_after_write = False
            flushed = host.flush()
            self.assertTrue(flushed["durable"] and flushed["archived"])
            self.assertEqual(len(backing.read_log()), 1, "retried append must not duplicate the line")

            fail_checkpoint = True
            r2 = host.send("read", {"value": 19})
            self.assertTrue(r2["durable"], "with log=True durability follows the event log")
            self.assertIn("store_error", r2)
            fail_checkpoint = False

        # Reopening from backing replays line 2 past the sequence-1 checkpoint.
        with caveat.open_host(SIMPLE_PROGRAM, backing, log=True) as reopened:
            self.assertEqual(reopened.sequence, 2)
            self.assertEqual(reopened.view()["bindings"]["hud"]["temp"], 19)

    def test_python_single_writer_lock_blocks_concurrent_process_and_recovers_after_kill(self) -> None:
        with tempfile.TemporaryDirectory(prefix="caveat-py-lock-") as tmp:
            store_dir = pathlib.Path(tmp) / "locked"
            holder_code = f"""
import sys, time, caveat_lang as caveat
source = {SIMPLE_PROGRAM!r}
host = caveat.open_host(source, {str(store_dir)!r}, log=True)
host.send("read", {{"value": 17}})
print("READY", flush=True)
time.sleep(60)
"""
            env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1"}
            with subprocess.Popen(
                [sys.executable, "-c", holder_code],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                env=env,
            ) as proc:
                try:
                    assert proc.stdout is not None
                    ready = proc.stdout.readline().strip()
                    self.assertEqual(ready, "READY")

                    # Second opener in another process is refused while holder is alive.
                    with self.assertRaises(caveat.StarterError) as lock_ctx:
                        caveat.open_host(SIMPLE_PROGRAM, store_dir, log=True)
                    self.assertEqual(lock_ctx.exception.kind, "store")
                    self.assertIn("held by another open host", str(lock_ctx.exception))

                    # Hard-kill holder; OS closes loopback socket and next opener reclaims lock.
                    proc.kill()
                    proc.wait(timeout=10)
                finally:
                    if proc.poll() is None:
                        proc.kill()
                        proc.wait(timeout=10)

            with caveat.open_host(SIMPLE_PROGRAM, store_dir, log=True) as reclaimed:
                self.assertEqual(reclaimed.sequence, 1)
                self.assertEqual(reclaimed.view()["bindings"]["hud"]["temp"], 17)
                res = reclaimed.send("read", {"value": 24})
                self.assertTrue(res["accepted"] and res["durable"])


# A payout that cannot be taken back, behind a gate that counts the customer's
# own email. Caveat 1's defaults accept it; Caveat 2's read its whole lineage
# and refuse it (spec/caveat-strict-irreversible-0.1.md), so the two read this
# program differently.
PAYOUT_PROGRAM = """claim refund_warranted;
evidence customer_email from "the customer's own email";
caveat self_reported consequence material;
self_reported qualifies customer_email;
decisions payout limit 1 irreversible;
state support = 0 min 0 max 10;
event read_email;
event pay;
on read_email reveal customer_email supports refund_warranted;
on read_email set support = support + qualified(3, customer_email);
on pay when support >= 3 commit payout because enough using 40;
"""


class TestHostDefaults(unittest.TestCase):
    """open_host's ``defaults`` and ``Host.defaults`` (spec/caveat-defaults-0.1.md, "Asking for the defaults")."""

    def test_a_new_stores_session_has_the_defaults_asked_for_and_keeps_them(self) -> None:
        for log in (False, True):
            store = caveat.memory_store()
            with caveat.open_host(PAYOUT_PROGRAM, store, log=log, defaults=1) as host:
                self.assertEqual(host.defaults, 1)
                self.assertTrue(host.send("read_email")["accepted"])
                self.assertTrue(host.send("pay")["accepted"])
            # Opened again and asked for nothing, or for anything: the session
            # comes from the checkpoint, and keeps the defaults its save names.
            for again in (None, 1, caveat.DEFAULTS):
                with caveat.open_host(PAYOUT_PROGRAM, store, log=log, defaults=again) as host:
                    self.assertEqual(host.defaults, 1)
                    self.assertEqual(host.sequence, 2)
                    self.assertTrue(host.permits("payout"))

    def test_a_new_stores_session_has_the_releases_own_when_not_asked(self) -> None:
        with caveat.open_host(PAYOUT_PROGRAM, caveat.memory_store()) as host:
            self.assertEqual(host.defaults, caveat.DEFAULTS)
            self.assertTrue(host.send("read_email")["accepted"])
            # 1.x accepts the payout; a release whose own defaults are Caveat
            # 2's refuses it for the caveat behind its gate.
            self.assertEqual(host.send("pay")["accepted"], caveat.DEFAULTS == 1)

    def test_the_choice_is_checked_before_the_store_is_touched(self) -> None:
        class Untouched:
            def __getattr__(self, name: str) -> Any:
                raise AssertionError(f"the store was reached for {name}")

        for bad in (True, 0, 3, "1"):
            with self.assertRaises(ValueError, msg=repr(bad)) as caught:
                caveat.open_host(PAYOUT_PROGRAM, Untouched(), defaults=bad)  # type: ignore[arg-type]
            self.assertEqual(str(caught.exception), "defaults must be 1 or 2")

    def test_later_defaults_than_the_releases_own_open_no_new_store(self) -> None:
        if caveat.DEFAULTS == 2:
            self.skipTest("this release opens a session under Caveat 2's defaults")
        store = caveat.memory_store()
        with self.assertRaises(caveat.LoadError):
            caveat.open_host(PAYOUT_PROGRAM, store, defaults=2)
        # Nothing was written: the store opens as a new one.
        self.assertIsNone(store.read_checkpoint())
        with caveat.open_host(PAYOUT_PROGRAM, store) as host:
            self.assertEqual(host.sequence, 0)

    def test_a_closed_host_does_not_answer(self) -> None:
        host = caveat.open_host(PAYOUT_PROGRAM, caveat.memory_store())
        host.close()
        with self.assertRaises(caveat.StarterError) as caught:
            _ = host.defaults
        self.assertEqual(caught.exception.kind, "closed")


class TestNodePythonInterop(unittest.TestCase):
    """Cross-process store and single-writer lock interoperability between Python and Node."""

    def setUp(self) -> None:
        if not _can_run_node_interop():
            if os.environ.get("CAVEAT_DIFFERENTIAL") == "1":
                self.fail("CAVEAT_DIFFERENTIAL=1 requires Node and dist/pkg-reactive for Node/Python interop tests")
            self.skipTest("Node or dist/pkg-reactive not available")

    def _run_node(self, script: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["node", "--input-type=module", "-e", script],
            cwd=str(REPO),
            capture_output=True,
            text=True,
            check=False,
        )

    def test_store_roundtrip_between_python_and_node_with_log_and_archive(self) -> None:
        with tempfile.TemporaryDirectory(prefix="caveat-interop-store-") as tmp:
            store_dir = pathlib.Path(tmp) / "shared"
            # 1. Python creates store with log=True, sends 3 observations (departing samples@1 into archive) + decide.
            with caveat.open_host(ASSESSMENT_PROGRAM, store_dir, log=True) as py_host:
                py_host.send("observe", {"score": 40}, agent="sensor")
                py_host.send("observe", {"score": 60}, agent="sensor")
                py_host.send("observe", {"score": 85}, agent="sensor")
                py_host.send("decide", agent="reviewer")
                self.assertEqual(py_host.sequence, 4)
                self.assertEqual(py_host.waiting_request("approve"), "approve@1")
                self.assertGreater(len(py_host.archive()), 0)

            # 2. Node opens the Python-written store, verifies state & archive, appends more events + archive.
            node_script = f"""
import assert from 'node:assert/strict';
import {{ loadRuntimeFromDirectory }} from {json.dumps(KIT_NODE.as_uri())};
import {{ openHost }} from {json.dumps(KIT_STARTER.as_uri())};
import {{ fileStore }} from {json.dumps(KIT_STARTER_NODE.as_uri())};

const runtime = await loadRuntimeFromDirectory();
const source = {json.dumps(ASSESSMENT_PROGRAM)};
const host = await openHost({{ runtime, source, store: await fileStore({json.dumps(str(store_dir))}), log: true }});
try {{
  assert.equal(host.sequence, 4);
  assert.equal(host.permits('approve'), true);
  assert.equal(host.waitingRequest('approve'), 'approve@1');
  assert.equal(host.assessment('approve').revision, 'approve@1');
  assert.ok((await host.archive()).length > 0);
  const r1 = await host.send('observe', {{ score: 92 }}, {{ agent: 'sensor' }});
  assert.equal(r1.accepted, true);
  assert.equal(r1.durable, true);
  const r2 = await host.send('finish', {{}}, {{ agent: 'reviewer' }});
  assert.equal(r2.accepted, true);
  assert.equal(host.waitingRequest('approve'), null);
  assert.equal(host.permits('approve'), true);
}} finally {{
  await host.close();
}}
"""
            node_res = self._run_node(node_script)
            self.assertEqual(node_res.returncode, 0, node_res.stderr)

            # 3. Python reopens the Node-updated store and verifies full state, archive, and CLI explain.
            with caveat.open_host(ASSESSMENT_PROGRAM, store_dir, log=True) as py_again:
                self.assertEqual(py_again.sequence, 6)
                self.assertTrue(py_again.permits("approve"))
                self.assertIsNone(py_again.waiting_request("approve"))
                self.assertEqual(py_again.view()["bindings"]["hud"]["score"], 92)
                archive = py_again.archive()
                self.assertGreaterEqual(len(archive), 2)
                dep = py_again.dependents("samples", archive=archive)
                self.assertEqual(dep["decisions"][0]["id"], "approve@1")

            program_file = pathlib.Path(tmp) / "assessment.cav"
            program_file.write_text(ASSESSMENT_PROGRAM, encoding="utf-8")
            cli = subprocess.run(
                ["node", str(KIT_CLI), "explain", "--json", str(program_file), str(store_dir / "events.jsonl")],
                cwd=str(REPO),
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(cli.returncode, 0, cli.stderr)
            explained = json.loads(cli.stdout)
            self.assertEqual(len(explained["events"]), 6)
            self.assertEqual(explained["events"][0]["agent"], "sensor")
            self.assertEqual(explained["events"][5]["agent"], "reviewer")

    def test_nolog_store_roundtrip_between_node_and_python(self) -> None:
        with tempfile.TemporaryDirectory(prefix="caveat-interop-nolog-") as tmp:
            store_dir = pathlib.Path(tmp) / "nolog"
            # Node writes a non-log store (caveat-starter-checkpoint/0.1).
            node_write = self._run_node(f"""
import {{ loadRuntimeFromDirectory }} from {json.dumps(KIT_NODE.as_uri())};
import {{ openHost }} from {json.dumps(KIT_STARTER.as_uri())};
import {{ fileStore }} from {json.dumps(KIT_STARTER_NODE.as_uri())};

const runtime = await loadRuntimeFromDirectory();
const source = {json.dumps(SIMPLE_PROGRAM)};
const host = await openHost({{ runtime, source, store: await fileStore({json.dumps(str(store_dir))}) }});
try {{
  await host.send('read', {{ value: 11 }});
  await host.send('read', {{ value: 22 }});
  await host.send('read', {{ value: 33 }});
  await host.send('decide');
}} finally {{
  await host.close();
}}
""")
            self.assertEqual(node_write.returncode, 0, node_write.stderr)

            # Python opens the Node store without log, adds an event, and closes.
            with caveat.open_host(SIMPLE_PROGRAM, store_dir) as py_host:
                self.assertEqual(py_host.sequence, 4)
                self.assertTrue(py_host.permits("heat"))
                self.assertGreater(len(py_host.archive()), 0)
                res = py_host.send("read", {"value": 44})
                self.assertTrue(res["accepted"] and res["durable"] and res["archived"])

            # Node reopens and sees Python's event and archive.
            node_read = self._run_node(f"""
import assert from 'node:assert/strict';
import {{ loadRuntimeFromDirectory }} from {json.dumps(KIT_NODE.as_uri())};
import {{ openHost }} from {json.dumps(KIT_STARTER.as_uri())};
import {{ fileStore }} from {json.dumps(KIT_STARTER_NODE.as_uri())};

const runtime = await loadRuntimeFromDirectory();
const source = {json.dumps(SIMPLE_PROGRAM)};
const host = await openHost({{ runtime, source, store: await fileStore({json.dumps(str(store_dir))}) }});
try {{
  assert.equal(host.sequence, 5);
  assert.equal(host.view().bindings.hud.temp, 44);
  assert.ok((await host.archive()).length >= 2);
}} finally {{
  await host.close();
}}
""")
            self.assertEqual(node_read.returncode, 0, node_read.stderr)

    def test_python_and_node_each_refuse_a_store_the_other_holds(self) -> None:
        with tempfile.TemporaryDirectory(prefix="caveat-interop-lock-") as tmp:
            store_dir = pathlib.Path(tmp) / "contended"

            # A. Python holds the store -> Node refuses to open it.
            with caveat.open_host(SIMPLE_PROGRAM, store_dir, log=True) as py_host:
                py_host.send("read", {"value": 15})
                node_try = self._run_node(f"""
import {{ loadRuntimeFromDirectory }} from {json.dumps(KIT_NODE.as_uri())};
import {{ openHost }} from {json.dumps(KIT_STARTER.as_uri())};
import {{ fileStore }} from {json.dumps(KIT_STARTER_NODE.as_uri())};

const runtime = await loadRuntimeFromDirectory();
const source = {json.dumps(SIMPLE_PROGRAM)};
try {{
  const h = await openHost({{ runtime, source, store: await fileStore({json.dumps(str(store_dir))}), log: true }});
  await h.close();
  console.error('UNEXPECTED_OPEN');
  process.exit(1);
}} catch (error) {{
  console.log(error.kind + ':' + error.message);
}}
""")
                self.assertEqual(node_try.returncode, 0, node_try.stderr)
                self.assertIn("store:", node_try.stdout)
                self.assertIn("held by another open host", node_try.stdout)

            # B. Node holds the store -> Python refuses to open it; once Node is killed, Python reclaims it.
            node_holder_script = f"""
import {{ loadRuntimeFromDirectory }} from {json.dumps(KIT_NODE.as_uri())};
import {{ openHost }} from {json.dumps(KIT_STARTER.as_uri())};
import {{ fileStore }} from {json.dumps(KIT_STARTER_NODE.as_uri())};

const runtime = await loadRuntimeFromDirectory();
const source = {json.dumps(SIMPLE_PROGRAM)};
const host = await openHost({{ runtime, source, store: await fileStore({json.dumps(str(store_dir))}), log: true }});
await host.send('read', {{ value: 28 }});
console.log('NODE_READY');
await new Promise(resolve => setTimeout(resolve, 60000));
"""
            with subprocess.Popen(
                ["node", "--input-type=module", "-e", node_holder_script],
                cwd=str(REPO),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            ) as proc:
                try:
                    assert proc.stdout is not None
                    line = proc.stdout.readline().strip()
                    self.assertEqual(line, "NODE_READY")

                    with self.assertRaises(caveat.StarterError) as py_refused:
                        caveat.open_host(SIMPLE_PROGRAM, store_dir, log=True)
                    self.assertEqual(py_refused.exception.kind, "store")
                    self.assertIn("held by another open host", str(py_refused.exception))

                    # Kill Node abruptly; Python detects dead lock, reclaims it, and reads Node's event.
                    proc.kill()
                    proc.wait(timeout=10)
                finally:
                    if proc.poll() is None:
                        proc.kill()
                        proc.wait(timeout=10)

            with caveat.open_host(SIMPLE_PROGRAM, store_dir, log=True) as py_after:
                self.assertEqual(py_after.sequence, 2)
                self.assertEqual(py_after.view()["bindings"]["hud"]["temp"], 28)


if __name__ == "__main__":
    unittest.main()
