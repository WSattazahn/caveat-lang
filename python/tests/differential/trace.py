"""Replays scenario files through the Python package's native runtime.

Prints the same JSON document trace.mjs prints from the npm kit's WebAssembly
runtime; test_differential.py requires the two to be identical.

    python trace.py FILE.scenarios.json...
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any, Callable, Dict, List

from caveat_lang import (
    dependents,
    explain,
    format_dependents,
    format_explanation,
    format_undo_list,
    payload_text,
    undo_list,
)
from caveat_lang._json import js_json
from caveat_lang._runtime import NativeSession, RuntimeFailure, Trap

Result = Dict[str, Any]
WHAT_IF_FIELDS = json.dumps(["bindings", "commitments", "decision_series"])


def attempt(read: Callable[[], Any]) -> Result:
    """The runtime's text, or what it raised."""
    try:
        return {"text": read()}
    except (RuntimeFailure, Trap) as error:
        return {"error": str(error)}


def program(source: str) -> Result:
    return {
        "check": attempt(lambda: NativeSession.check(source)),
        "check_unused": attempt(lambda: NativeSession.check_with(source, True)),
        "check_records": attempt(
            lambda: NativeSession.check_options(source, json.dumps({"unused": False, "records": True}))),
        "interface": attempt(lambda: NativeSession.interface(source)),
    }


def subjects_of(snapshot: Result, archive: List[Any]) -> List[str]:
    names = set()
    for symbol in snapshot.get("symbols") or []:
        if symbol.get("kind") in ("evidence", "caveat"):
            names.add(symbol["name"])
    for name in (snapshot.get("reading_streams") or {}).keys():
        names.add(name)
    for entry in archive:
        if isinstance(entry, dict) and entry.get("kind") != "provenance" and isinstance(entry.get("record"), str):
            names.add(entry["record"])
    return sorted(names)


def ending(session: NativeSession, source: str, events: List[Result]) -> Result:
    end: Result = {
        "snapshot": attempt(session.snapshot),
        "view": attempt(session.view),
        "view_v2": attempt(session.view_v2),
        "save": attempt(session.save),
        "save_compact": attempt(session.save_compact),
        "save_positional": attempt(session.save_compact_positional),
        "undrained": attempt(lambda: str(session.undrained())),
        "archive": attempt(session.drain_archive),
    }
    for kind in ("save", "save_compact", "save_positional"):
        if "text" in end[kind]:
            saved = end[kind]["text"]
            end[f"{kind}_restored"] = attempt(lambda: NativeSession.restore(source, saved).snapshot())
    if "text" in end["snapshot"]:
        snapshot = json.loads(end["snapshot"]["text"])
        archive = json.loads(end["archive"]["text"]) if "text" in end["archive"] else []
        explained = explain(snapshot, events, archive=archive)
        explained_opts = explain(snapshot, events, archive=archive, later_caveats=True, lineage_notes=True, trusted=True)
        undo = undo_list(snapshot)
        end["explain"] = explained
        end["explain_text"] = format_explanation(explained, "program")
        end["explain_opts"] = explained_opts
        end["explain_opts_text"] = format_explanation(explained_opts, "program")
        end["undo"] = undo
        end["undo_text"] = format_undo_list(undo, "program", len(events))
        end["dependents"] = {}
        for subject in subjects_of(snapshot, archive):
            try:
                report = dependents(snapshot, subject, archive=archive)
                end["dependents"][subject] = {
                    "report": report,
                    "text": format_dependents(report, "program", len(events)),
                }
            except KeyError as error:
                end["dependents"][subject] = {"error": str(error.args[0] if error.args else error)}
    return end


def scenario(item: Result, source: str) -> Result:
    steps: List[Result] = []
    events: List[Result] = []
    session = NativeSession(source)
    checkpoint = None
    variant = 0
    what_if_variant = 0
    for step in item["steps"]:
        if "send" in step:
            text = payload_text(step.get("payload", {}))
            normalized_payload = json.loads(text)
            for _ in range(step.get("repeat", 1)):
                # Compare what-if (full view and selected fields) before sending.
                what_if_variant = (what_if_variant + 1) % 2
                if "agent" in step:
                    if what_if_variant == 0:
                        what_if = attempt(lambda: session.what_if_view_outcome_as(step["send"], text, step["agent"]))
                    else:
                        what_if = attempt(
                            lambda: session.what_if_view_fields_outcome_as(
                                step["send"], text, WHAT_IF_FIELDS, step["agent"]
                            )
                        )
                elif what_if_variant == 0:
                    what_if = attempt(lambda: session.what_if_view_outcome(step["send"], text))
                else:
                    what_if = attempt(lambda: session.what_if_view_fields_outcome(step["send"], text, WHAT_IF_FIELDS))
                # Turn through the three dispatch forms so each is compared.
                variant = (variant + 1) % 3
                if "agent" in step:
                    sent = (session.dispatch_outcome_as, session.dispatch_view_outcome_as,
                            session.dispatch_view_delta_outcome_as)[variant]
                    outcome = attempt(lambda: sent(step["send"], text, step["agent"]))
                else:
                    read = (session.dispatch_outcome, session.dispatch_view_outcome,
                            session.dispatch_view_delta_outcome)[variant]
                    outcome = attempt(lambda: read(step["send"], text))
                steps.append({"payload": text, "what_if": what_if, "outcome": outcome})
                if "error" in outcome:
                    return {"steps": steps, "fatal": True}
                parsed = json.loads(outcome["text"])
                agent_field: Result = {"agent": step["agent"]} if "agent" in step else {}
                if parsed.get("outcome") == "accepted":
                    entry: Result = {
                        "event": step["send"],
                        "payload": normalized_payload,
                        **agent_field,
                        "outcome": {"outcome": "accepted"},
                    }
                    if parsed.get("snapshot"):
                        entry["sequence"] = parsed["snapshot"]["sequence"]
                        entry["effects"] = parsed["snapshot"]["effects"]
                    events.append(entry)
                elif parsed.get("outcome") == "rejected":
                    events.append({
                        "event": step["send"],
                        "payload": normalized_payload,
                        **agent_field,
                        "outcome": {
                            "outcome": "rejected",
                            "origin": parsed["origin"],
                            "code": parsed["code"],
                            "message": parsed["message"],
                        },
                    })
        elif "checkpoint" in step:
            checkpoint = attempt(session.save)
            steps.append({"checkpoint": checkpoint})
        elif "resume" in step and checkpoint is not None and "text" in checkpoint:
            saved = checkpoint["text"]
            resumed = attempt(lambda: NativeSession.restore(source, saved))
            steps.append({"resume": resumed.get("error", "ok")})
            if "error" not in resumed:
                session = resumed["text"]
    return {"steps": steps, "end": ending(session, source, events)}


def main(files: List[str]) -> None:
    out = []
    for file in files:
        doc = json.loads(Path(file).read_bytes())

        def source_of(name: str) -> str:
            return (Path(file).parent / name).read_bytes().decode("utf-8")

        file_source = source_of(doc["source"])
        entry: Result = {"file": file, "program": program(file_source), "scenarios": []}
        for item in doc["scenarios"]:
            source = source_of(item["source"]) if "source" in item else file_source
            try:
                result = scenario(item, source)
            except (RuntimeFailure, Trap) as error:
                result = {"load": str(error)}
            entry["scenarios"].append({"id": item["id"], **result})
        out.append(entry)
    sys.stdout.buffer.write(js_json(out).encode("utf-8"))


if __name__ == "__main__":
    main(sys.argv[1:])
