"""Pure archive membership reconstruction and historical report builder.

Byte-for-byte counterpart of ``kit/lib/archive.mjs``. The archive is supplied
by its host: these hashes check consistency, never authenticity.
"""

from __future__ import annotations

import hashlib
import re
from typing import Any, Callable, Dict, List, Optional, Sequence, Set, Tuple

from ._json import as_pos_safe_integer, is_finite_number, is_pos_safe_integer, js_json

JsonObject = Dict[str, Any]

TAG = "caveat-archive-provenance/0.1"
_HEX = re.compile(r"^[a-f0-9]{64}\Z", re.ASCII)
_RELATION_KINDS = frozenset({"supports", "opposes", "qualifies", "in_context", "retains", "reopens", "relies_on"})
_RECORD_NODE_KEYS = frozenset({"kind", "id", "source_id", "history", "operation", "record", "departed_at"})
_UNION_NODE_KEYS = frozenset({"kind", "id", "history", "operation", "parents"})
_ENTRY_KEYS = frozenset({
    "record",
    "history",
    "number",
    "retired_at",
    "departed_at",
    "relations",
    "qualifications",
    "reading",
    "journal_entry",
    "decision",
    "withdrawal",
    "reinstatement",
    "holders",
})
_REINSTATEMENT_KEYS = frozenset({"evidence", "occurrence", "because", "sequence", "event", "agent"})
_HOLDER_KINDS = frozenset({"state", "commitment", "series", "stream", "scheduled", "cue", "qualification"})
_PROVENANCE_KEYS = frozenset({"evidence", "caveats", "inherited", "kept", "departed"})
_JOURNAL_CHANGES = frozenset({"committed", "reopened", "held", "deferred", "released", "resolved"})
_DECISION_KEYS = frozenset({
    "revision",
    "basis",
    "grounds",
    "evidence_order",
    "permission",
    "retention_reasons",
    "reason",
    "open",
})
_REVISION_KEYS = frozenset({"id", "previous", "ordinal", "sequence", "event", "outcome"})
_BASIS_KEYS = frozenset({"value", "provenance", "thresholds"})
_PERMISSION_KEYS = frozenset({"grant", "scope", "caveats"})
_SCOPE_KEYS = frozenset({"granted", "required"})
_OUTCOME_KEYS = frozenset({"value", "because", "materialized", "sequence", "event", "lineage"})
_COMMIT_REASONS = frozenset({"enough", "budget", "deadline"})


def _is_object(value: object) -> bool:
    return isinstance(value, dict)


def _is_strings(value: object) -> bool:
    return isinstance(value, list) and all(isinstance(item, str) for item in value)


def _is_hex(value: object) -> bool:
    return isinstance(value, str) and bool(_HEX.match(value))


def archive_sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def archive_node_id(node: JsonObject) -> str:
    if node.get("operation") == "record":
        tuple_val: List[Any] = [
            TAG,
            "record",
            node.get("source_id"),
            node.get("history"),
            node.get("record"),
            node.get("departed_at"),
        ]
    else:
        tuple_val = [TAG, "union", node.get("history"), node.get("parents")]
    return archive_sha256(js_json(tuple_val))


def _canonical(value: object) -> str:
    return js_json(value, sort_keys=True)


def _js_number(text: str) -> Optional[int]:
    """Parse an integer ordinal the way JS ``Number(s)`` + ``Number.isSafeInteger`` does."""
    stripped = text.strip()
    if not stripped:
        return None
    try:
        parsed = float(stripped)
    except ValueError:
        return None
    if not is_pos_safe_integer(parsed):
        return None
    return int(parsed)


def _snapshot_sequence(snapshot: JsonObject) -> Optional[int]:
    seq = snapshot.get("sequence")
    if isinstance(seq, bool) or not isinstance(seq, (int, float)):
        return None
    return int(seq)


def archive_resolver(
    snapshot: JsonObject, archive: Optional[Sequence[Any]] = None
) -> Callable[[Any], Optional[List[str]]]:
    nodes: Dict[str, JsonObject] = {}
    records: Dict[str, JsonObject] = {}
    invalid: Set[str] = set()
    seen_records: Dict[str, JsonObject] = {}
    entries = list(archive) if isinstance(archive, (list, tuple)) else []
    for entry in entries:
        if not _is_object(entry):
            continue
        if entry.get("kind") == "provenance":
            entry_id = entry.get("id")
            if not isinstance(entry_id, str):
                continue
            previous = nodes.get(entry_id)
            if previous is not None:
                try:
                    if _canonical(previous) != _canonical(entry):
                        invalid.add(entry_id)
                except TypeError:
                    invalid.add(entry_id)
            nodes[entry_id] = entry
        elif isinstance(entry.get("record"), str):
            rec_name: str = entry["record"]
            previous = seen_records.get(rec_name)
            if previous is not None:
                try:
                    if _canonical(previous) != _canonical(entry):
                        invalid.add("record:" + rec_name)
                except TypeError:
                    invalid.add("record:" + rec_name)
            seen_records[rec_name] = entry
            history = entry.get("history")
            number = entry.get("number")
            departed_at = entry.get("departed_at")
            retired_at = entry.get("retired_at")
            if (
                isinstance(history, str)
                and is_pos_safe_integer(number)
                and rec_name == f"{history}@{int(number)}"
                and is_pos_safe_integer(departed_at)
                and is_pos_safe_integer(retired_at)
                and int(retired_at) <= int(departed_at)
            ):
                records[rec_name] = entry

    cache: Dict[str, Optional[List[JsonObject]]] = {}
    seq = _snapshot_sequence(snapshot)
    raw_retired = snapshot.get("retired")
    retired_map: Dict[str, Any] = raw_retired if isinstance(raw_retired, dict) else {}
    raw_streams = snapshot.get("reading_streams")
    reading_streams: Dict[str, Any] = raw_streams if isinstance(raw_streams, dict) else {}
    raw_renewals = snapshot.get("renewals")
    renewals: Dict[str, Any] = raw_renewals if isinstance(raw_renewals, dict) else {}
    raw_series = snapshot.get("decision_series")
    decision_series: Dict[str, Any] = raw_series if isinstance(raw_series, dict) else {}

    def expand(root: str, history: str) -> Optional[List[JsonObject]]:
        key = history + "\0" + root
        if key in cache:
            return cache[key]
        pending: List[Tuple[str, bool]] = [(root, False)]
        active: Set[str] = set()
        visited: Set[str] = set()
        found: Dict[int, JsonObject] = {}
        complete = True
        while pending and complete:
            node_id, leaving = pending.pop()
            if leaving:
                active.discard(node_id)
                visited.add(node_id)
                continue
            if node_id in visited:
                continue
            if node_id in active or node_id in invalid or not _is_hex(node_id):
                complete = False
                break
            node = nodes.get(node_id)
            if node is None or node.get("history") != history or node.get("operation") not in ("record", "union"):
                complete = False
                break
            allowed = _RECORD_NODE_KEYS if node["operation"] == "record" else _UNION_NODE_KEYS
            if any(k not in allowed for k in node):
                complete = False
                break
            if node["operation"] == "record":
                rec_key = node.get("record")
                record = records.get(rec_key) if isinstance(rec_key, str) else None
                if (
                    not isinstance(node.get("source_id"), str)
                    or node.get("source_id") != snapshot.get("source_id")
                    or record is None
                    or ("record:" + record["record"]) in invalid
                    or record.get("history") != history
                    or record.get("departed_at") != node.get("departed_at")
                    or seq is None
                    or int(record["departed_at"]) > seq
                    or archive_node_id(node) != node_id
                ):
                    complete = False
                    break
                stream_occ = (reading_streams.get(history) or {}).get("occurrences") or []
                renewal_occ = (renewals.get(history) or {}).get("occurrences") or []
                series_revs = (decision_series.get(history) or {}).get("revisions") or []
                if (
                    record["record"] in retired_map
                    or any(isinstance(item, dict) and item.get("id") == record["record"] for item in stream_occ)
                    or record["record"] in renewal_occ
                    or any(isinstance(item, dict) and item.get("id") == record["record"] for item in series_revs)
                ):
                    complete = False
                    break
                found[int(record["number"])] = record
                visited.add(node_id)
            else:
                parents = node.get("parents")
                if not isinstance(parents, list) or len(parents) < 2:
                    complete = False
                    break
                bad_parent = False
                for idx, parent in enumerate(parents):
                    if not _is_hex(parent) or (idx > 0 and parents[idx - 1] >= parent):
                        bad_parent = True
                        break
                if bad_parent or archive_node_id(node) != node_id:
                    complete = False
                    break
                active.add(node_id)
                pending.append((node_id, True))
                for parent in parents:
                    pending.append((parent, False))
        result = sorted(found.values(), key=lambda item: int(item["number"])) if complete else None
        cache[key] = result
        return result

    def resolve(marker: Any) -> Optional[List[str]]:
        if not _is_object(marker):
            return None
        history = marker.get("history")
        archive_ref = marker.get("archive_ref")
        start = marker.get("from")
        through = marker.get("through")
        read_count = marker.get("read")
        departed_at = marker.get("departed_at")
        if (
            not isinstance(history, str)
            or not _is_hex(archive_ref)
            or not is_pos_safe_integer(start)
            or not is_pos_safe_integer(through)
            or not is_pos_safe_integer(read_count)
            or not is_pos_safe_integer(departed_at)
            or seq is None
            or int(departed_at) > seq
        ):
            return None
        found = expand(archive_ref, history)
        if not found or len(found) < int(read_count):
            return None
        if int(found[0]["number"]) != int(start) or int(found[-1]["number"]) != int(through):
            return None
        latest_dep = max(int(item["departed_at"]) for item in found)
        if latest_dep != int(departed_at):
            return None
        return [str(item["record"]) for item in found]

    return resolve


def _record_order_key(entry: JsonObject) -> Tuple[str, int, str]:
    hist = entry.get("history")
    hist_str = hist if isinstance(hist, str) else ""
    num = as_pos_safe_integer(entry.get("number"))
    num_val = num if num is not None else 0
    return (hist_str, num_val, str(entry.get("record", "")))


def archive_history(
    snapshot: JsonObject,
    archive: Optional[Sequence[Any]] = None,
    required: Optional[Sequence[Any]] = None,
    query: Optional[Dict[str, Any]] = None,
) -> Optional[JsonObject]:
    entries: Dict[str, JsonObject] = {}
    conflicts: Set[str] = set()
    for item in archive if isinstance(archive, (list, tuple)) else []:
        if not _is_object(item) or item.get("kind") == "provenance" or not isinstance(item.get("record"), str):
            continue
        rec_name: str = item["record"]
        if rec_name in entries:
            try:
                if _canonical(entries[rec_name]) != _canonical(item):
                    conflicts.add(rec_name)
            except TypeError:
                conflicts.add(rec_name)
        entries[rec_name] = item

    resolve = archive_resolver(snapshot, archive)
    held: Set[str] = set()
    for sym in snapshot.get("symbols") or []:
        if isinstance(sym, dict) and isinstance(sym.get("name"), str):
            held.add(sym["name"])
    for name in snapshot.get("observations") or []:
        if isinstance(name, str):
            held.add(name)
    for name in (snapshot.get("retired") or {}).keys():
        held.add(name)
    reading_streams = snapshot.get("reading_streams") or {}
    renewals = snapshot.get("renewals") or {}
    decision_series = snapshot.get("decision_series") or {}
    for stream in reading_streams.values():
        for occ in stream.get("occurrences") or []:
            held.add(occ["id"])
    for renewal in renewals.values():
        for name in renewal.get("occurrences") or []:
            held.add(name)
    for item in snapshot.get("commitments") or []:
        held.add(item["action"])
    for name in decision_series.keys():
        held.add(name)

    windows: Set[str] = set(snapshot.get("windows") or [])
    newest: Dict[str, int] = {}

    def allocated(history: str, name: str) -> None:
        if name.startswith(history + "@"):
            ordinal = _js_number(name[len(history) + 1 :])
            if ordinal is not None:
                newest[history] = max(newest.get(history, 0), ordinal)

    for history, stream in reading_streams.items():
        for occ in stream.get("occurrences") or []:
            allocated(history, occ["id"])
    for history, renewal in renewals.items():
        for name in renewal.get("occurrences") or []:
            allocated(history, name)
    for history, series in decision_series.items():
        for rev in series.get("revisions") or []:
            allocated(history, rev["id"])

    created: Dict[str, int] = {}
    revisions: Dict[str, JsonObject] = {}

    def record_creation(name: object, sequence: object) -> None:
        seq_int = as_pos_safe_integer(sequence)
        if isinstance(name, str) and seq_int is not None:
            created[name] = max(created.get(name, 0), seq_int)

    for stream in reading_streams.values():
        for reading in stream.get("occurrences") or []:
            record_creation(reading.get("id"), reading.get("sequence"))
    for decision, series in decision_series.items():
        for revision in series.get("revisions") or []:
            record_creation(revision.get("id"), revision.get("sequence"))
            revisions[revision["id"]] = {**revision, "decision": decision}
    for entry in entries.values():
        reading = entry.get("reading")
        if isinstance(reading, dict) and reading.get("id") == entry.get("record"):
            record_creation(entry["record"], reading.get("sequence"))
        dec = entry.get("decision")
        dec_rev = dec.get("revision") if isinstance(dec, dict) else None
        if isinstance(dec_rev, dict) and dec_rev.get("id") == entry.get("record"):
            record_creation(entry["record"], dec_rev.get("sequence"))
            if entry["record"] not in revisions:
                revisions[entry["record"]] = {**dec_rev, "decision": entry.get("history")}

    def is_future(name: str, sequence: object) -> bool:
        seq_int = as_pos_safe_integer(sequence)
        return seq_int is not None and name in created and created[name] > seq_int

    rows: Dict[str, Dict[str, Any]] = {}
    relations: Dict[str, Dict[str, Any]] = {}

    def marker_missing(marker: Any) -> str:
        if isinstance(marker, dict):
            ref = marker.get("archive_ref")
            if isinstance(ref, str):
                return "archive_ref:" + ref
        hist = marker.get("history") if isinstance(marker, dict) and isinstance(marker.get("history"), str) else "?"
        start_int = as_pos_safe_integer(marker.get("from")) if isinstance(marker, dict) else None
        start = str(start_int) if start_int is not None else "?"
        return f"archive_ref:{hist}@{start}"

    required_names: Set[str] = set()
    required_missing: Set[str] = set()
    for item in required or []:
        if isinstance(item, str):
            required_names.add(item)
        else:
            found_names = resolve(item)
            if found_names is not None:
                required_names.update(found_names)
            else:
                required_missing.add(marker_missing(item))

    for entry in entries.values():
        rec_name = entry["record"]
        row: Dict[str, Any] = {"record": rec_name, "entry": entry, "dependencies": set(), "unresolved": set()}
        rows[rec_name] = row

        def need(name: object, sequence: object = None, _row: Dict[str, Any] = row, _entry: JsonObject = entry) -> None:
            seq_val = _entry.get("departed_at") if sequence is None else sequence
            if not isinstance(name, str) or not name:
                _row["unresolved"].add(_entry["record"])
                return
            if name != _entry["record"]:
                _row["dependencies"].add(name)
            if is_future(name, seq_val):
                _row["unresolved"].add(name)

        def check_names(
            value: object, sequence: object = None, _row: Dict[str, Any] = row, _entry: JsonObject = entry
        ) -> None:
            if not _is_strings(value):
                _row["unresolved"].add(_entry["record"])
                return
            for name in value:  # type: ignore[attr-defined]
                need(name, sequence, _row, _entry)

        def check_provenance(
            value: object, sequence: object = None, _row: Dict[str, Any] = row, _entry: JsonObject = entry
        ) -> None:
            if not isinstance(value, dict) or any(k not in _PROVENANCE_KEYS for k in value):
                _row["unresolved"].add(_entry["record"])
                return
            prov: JsonObject = value
            check_names(prov.get("evidence"), sequence, _row, _entry)
            check_names(prov.get("caveats"), sequence, _row, _entry)
            if "inherited" in prov and prov["inherited"] is not None:
                check_names(prov["inherited"], sequence, _row, _entry)
            if "kept" in prov and prov["kept"] is not None:
                check_names(prov["kept"], sequence, _row, _entry)
            if "departed" in prov and prov["departed"] is not None:
                departed = prov["departed"]
                if not isinstance(departed, list):
                    _row["unresolved"].add(_entry["record"])
                    return
                for marker in departed:
                    members = resolve(marker)
                    if members is not None:
                        for name in members:
                            need(name, sequence, _row, _entry)
                    else:
                        _row["unresolved"].add(marker_missing(marker))

        leaf: JsonObject = {
            "operation": "record",
            "source_id": snapshot.get("source_id"),
            "history": entry.get("history"),
            "record": rec_name,
            "departed_at": entry.get("departed_at"),
        }
        marker = (
            {
                "history": entry["history"],
                "from": entry["number"],
                "through": entry["number"],
                "read": 1,
                "departed_at": entry["departed_at"],
                "archive_ref": archive_node_id(leaf),
            }
            if isinstance(entry.get("history"), str)
            and is_pos_safe_integer(entry.get("number"))
            and is_pos_safe_integer(entry.get("departed_at"))
            else None
        )
        hist = entry.get("history")
        num_int = as_pos_safe_integer(entry.get("number"))
        non_journal_or_named = (
            hist != "journal"
            or ("journal" in reading_streams)
            or ("journal" in renewals)
            or ("journal" in decision_series)
        )
        if (
            rec_name in conflicts
            or rec_name in held
            or hist not in windows
            or (
                non_journal_or_named
                and (
                    hist not in newest
                    or num_int is None
                    or num_int >= newest[hist]
                    or (num_int == 1 and hist in renewals)
                )
            )
            or any(k not in _ENTRY_KEYS for k in entry)
            or resolve(marker) is None
        ):
            row["unresolved"].add(rec_name)

        holders = entry.get("holders")
        if not isinstance(holders, list) or any(
            not _is_object(h)
            or h.get("kind") not in _HOLDER_KINDS
            or not isinstance(h.get("name"), str)
            or not isinstance(h.get("in"), str)
            for h in holders
        ):
            row["unresolved"].add(rec_name)

        if "relations" in entry and entry["relations"] is not None:
            entry_rels = entry["relations"]
            if not isinstance(entry_rels, list):
                row["unresolved"].add(rec_name)
            else:
                for relation in entry_rels:
                    if (
                        not _is_strings(relation)
                        or len(relation) != 3
                        or relation[1] not in _RELATION_KINDS
                        or (relation[0] != rec_name and relation[2] != rec_name)
                    ):
                        row["unresolved"].add(rec_name)
                        continue
                    need(relation[0])
                    need(relation[2])
                    rel_key = js_json(relation)
                    if rel_key not in relations:
                        relations[rel_key] = {
                            "from": relation[0],
                            "relation": relation[1],
                            "to": relation[2],
                            "owners": set(),
                        }
                    relations[rel_key]["owners"].add(rec_name)

        if "qualifications" in entry and entry["qualifications"] is not None:
            quals = entry["qualifications"]
            if not _is_object(quals):
                row["unresolved"].add(rec_name)
            else:
                for val in quals.values():
                    check_provenance(val)

        if "reading" in entry and entry["reading"] is not None:
            reading = entry["reading"]
            has_rel = "relation" in reading and reading["relation"] is not None if _is_object(reading) else False
            has_claim = "claim" in reading and reading["claim"] is not None if _is_object(reading) else False
            if (
                not _is_object(reading)
                or reading.get("id") != rec_name
                or reading.get("ordinal") != entry.get("number")
                or not is_pos_safe_integer(reading.get("sequence"))
                or not is_pos_safe_integer(entry.get("retired_at"))
                or int(reading["sequence"]) > int(entry["retired_at"])
                or not isinstance(reading.get("event"), str)
                or not is_finite_number(reading.get("value"))
                or (has_rel != has_claim)
                or (
                    has_rel
                    and (not isinstance(reading.get("relation"), str) or not isinstance(reading.get("claim"), str))
                )
            ):
                row["unresolved"].add(rec_name)
            else:
                check_provenance(reading.get("provenance"), reading["sequence"])
                if reading.get("claim"):
                    need(reading["claim"], reading["sequence"])

        if "withdrawal" in entry and entry["withdrawal"] is not None:
            withdrawal = entry["withdrawal"]
            if (
                not _is_object(withdrawal)
                or withdrawal.get("evidence") != rec_name
                or not is_pos_safe_integer(withdrawal.get("sequence"))
                or not is_pos_safe_integer(entry.get("departed_at"))
                or int(withdrawal["sequence"]) > int(entry["departed_at"])
                or not isinstance(withdrawal.get("event"), str)
            ):
                row["unresolved"].add(rec_name)
            else:
                need(withdrawal.get("evidence"), withdrawal["sequence"])
                need(withdrawal.get("because"), withdrawal["sequence"])

        if "reinstatement" in entry and entry["reinstatement"] is not None:
            reinstatement = entry["reinstatement"]
            if (
                not _is_object(reinstatement)
                or any(k not in _REINSTATEMENT_KEYS for k in reinstatement)
                or not isinstance(reinstatement.get("evidence"), str)
                or reinstatement.get("occurrence") != rec_name
                or not isinstance(reinstatement.get("because"), str)
                or not is_pos_safe_integer(reinstatement.get("sequence"))
                or not is_pos_safe_integer(entry.get("retired_at"))
                or int(reinstatement["sequence"]) > int(entry["retired_at"])
                or not isinstance(reinstatement.get("event"), str)
                or (
                    "agent" in reinstatement
                    and reinstatement["agent"] is not None
                    and not isinstance(reinstatement["agent"], str)
                )
            ):
                row["unresolved"].add(rec_name)
            else:
                need(reinstatement.get("occurrence"), reinstatement["sequence"])
                need(reinstatement.get("because"), reinstatement["sequence"])

        if "journal_entry" in entry and entry["journal_entry"] is not None:
            journal = entry["journal_entry"]
            if (
                not _is_object(journal)
                or not is_pos_safe_integer(journal.get("sequence"))
                or not is_pos_safe_integer(entry.get("retired_at"))
                or int(journal["sequence"]) > int(entry["retired_at"])
                or journal.get("change") not in _JOURNAL_CHANGES
                or not isinstance(journal.get("event"), str)
            ):
                row["unresolved"].add(rec_name)
            else:
                need(journal.get("decision"), journal["sequence"])
                need(journal.get("commitment"), journal["sequence"])
                check_names(journal.get("because"), journal["sequence"])
                check_names(journal.get("caveats"), journal["sequence"])
                if "permitted_by" in journal and journal["permitted_by"] is not None:
                    need(journal["permitted_by"], journal["sequence"])
                commitment = journal.get("commitment")
                revision = revisions.get(commitment) if isinstance(commitment, str) else None
                if revision is not None and (
                    revision.get("decision") != journal.get("decision")
                    or (
                        journal.get("change") == "committed"
                        and (
                            revision.get("sequence") != journal.get("sequence")
                            or revision.get("event") != journal.get("event")
                        )
                    )
                ):
                    row["unresolved"].add(journal["commitment"])

        if "decision" in entry and entry["decision"] is not None:
            decision = entry["decision"]
            dec_rev = decision.get("revision") if _is_object(decision) else None
            basis = decision.get("basis") if _is_object(decision) else None
            expected_prev = None if num_int == 1 else (f"{hist}@{num_int - 1}" if isinstance(hist, str) and num_int is not None else None)
            basis_val = basis.get("value") if _is_object(basis) else None
            basis_thresholds = basis.get("thresholds") if _is_object(basis) else None
            if (
                not _is_object(decision)
                or not isinstance(hist, str)
                or hist not in decision_series
                or not isinstance(holders, list)
                or len(holders) > 0
                or any(k not in _DECISION_KEYS for k in decision)
                or not _is_object(dec_rev)
                or any(k not in _REVISION_KEYS for k in dec_rev)
                or dec_rev.get("id") != rec_name
                or dec_rev.get("ordinal") != entry.get("number")
                or dec_rev.get("previous") != expected_prev
                or not is_pos_safe_integer(dec_rev.get("sequence"))
                or not is_pos_safe_integer(entry.get("retired_at"))
                or int(dec_rev["sequence"]) > int(entry["retired_at"])
                or not isinstance(dec_rev.get("event"), str)
                or not _is_object(basis)
                or any(k not in _BASIS_KEYS for k in basis)
                or (basis_val is not None and not is_finite_number(basis_val))
                or (
                    "thresholds" in basis
                    and basis_thresholds is not None
                    and (
                        not _is_object(basis_thresholds)
                        or any(not is_finite_number(v) for v in basis_thresholds.values())
                    )
                )
                or decision.get("reason") not in _COMMIT_REASONS
                or not isinstance(decision.get("open"), bool)
            ):
                row["unresolved"].add(rec_name)
            else:
                rev_seq = dec_rev["sequence"]
                check_provenance(basis.get("provenance"), rev_seq)
                check_provenance(decision.get("grounds"), rev_seq)
                if "evidence_order" in decision and decision["evidence_order"] is not None:
                    check_names(decision["evidence_order"], rev_seq)
                if "permission" in decision and decision["permission"] is not None:
                    perm = decision["permission"]
                    scope = perm.get("scope") if _is_object(perm) else None
                    if (
                        not _is_object(perm)
                        or any(k not in _PERMISSION_KEYS for k in perm)
                        or not isinstance(perm.get("grant"), str)
                        or (
                            "scope" in perm
                            and scope is not None
                            and (
                                not _is_object(scope)
                                or any(k not in _SCOPE_KEYS for k in scope)
                                or not is_finite_number(scope.get("granted"))
                                or not is_finite_number(scope.get("required"))
                            )
                        )
                        or ("caveats" in perm and perm["caveats"] is not None and not _is_strings(perm["caveats"]))
                    ):
                        row["unresolved"].add(rec_name)
                    else:
                        need(perm["grant"], rev_seq)
                        if "caveats" in perm and perm["caveats"] is not None:
                            check_names(perm["caveats"], rev_seq)
                if "retention_reasons" in decision and decision["retention_reasons"] is not None:
                    ret_reasons = decision["retention_reasons"]
                    if not _is_object(ret_reasons):
                        row["unresolved"].add(rec_name)
                    else:
                        for cav, rsn in ret_reasons.items():
                            need(cav, rev_seq)
                            need(rsn, rev_seq)
                if "outcome" in dec_rev and dec_rev["outcome"] is not None:
                    outcome = dec_rev["outcome"]
                    if (
                        not _is_object(outcome)
                        or any(k not in _OUTCOME_KEYS for k in outcome)
                        or not is_finite_number(outcome.get("value"))
                        or not is_pos_safe_integer(outcome.get("sequence"))
                        or int(outcome["sequence"]) < int(rev_seq)
                        or int(outcome["sequence"]) > int(entry["retired_at"])
                        or not isinstance(outcome.get("event"), str)
                        or (
                            "materialized" in outcome
                            and outcome["materialized"] is not None
                            and not _is_strings(outcome["materialized"])
                        )
                    ):
                        row["unresolved"].add(rec_name)
                    else:
                        out_seq = outcome["sequence"]
                        check_names(outcome.get("because"), out_seq)
                        if "materialized" in outcome and outcome["materialized"] is not None:
                            check_names(outcome["materialized"], out_seq)
                        check_provenance(outcome.get("lineage"), out_seq)

    for relation in relations.values():
        for name, other in ((relation["from"], relation["to"]), (relation["to"], relation["from"])):
            row_opt = rows.get(name)
            if row_opt is None:
                continue
            if other != name:
                row_opt["dependencies"].add(other)
            for owner in relation["owners"]:
                if owner != name:
                    row_opt["dependencies"].add(owner)

    reverse: Dict[str, Set[str]] = {}
    pending_bad: List[str] = []
    for row in rows.values():
        for name in row["dependencies"]:
            if is_future(name, row["entry"].get("departed_at")):
                row["unresolved"].add(name)
            if name in rows:
                reverse.setdefault(name, set()).add(row["record"])
            elif name not in held:
                row["unresolved"].add(name)
        if row["unresolved"]:
            pending_bad.append(row["record"])

    bad: Set[str] = set(pending_bad)
    index = 0
    while index < len(pending_bad):
        curr = pending_bad[index]
        index += 1
        for name in reverse.get(curr, ()):
            rows[name]["unresolved"].add(curr)
            if name not in bad:
                bad.add(name)
                pending_bad.append(name)

    selected: Set[str] = set(required_names)
    q_names: Set[str] = query["names"] if query is not None else set()
    q_histories: Set[str] = (query.get("histories") or set()) if query is not None else set()
    q_kind: Optional[str] = query.get("kind") if query is not None else None

    def selects(name: object) -> bool:
        if not isinstance(name, str):
            return False
        if name in q_names:
            return True
        ent = entries.get(name)
        return ent is not None and ent.get("history") in q_histories

    selected_evidence: Set[str] = set()
    if q_kind == "caveat":
        for rel in [*(snapshot.get("relations") or []), *relations.values()]:
            if rel.get("relation") == "qualifies" and rel.get("from") in q_names:
                selected_evidence.add(rel["to"])

    def matches(name: object) -> bool:
        if q_kind == "caveat":
            return isinstance(name, str) and name in selected_evidence
        return selects(name)

    for row in rows.values():
        w = row["entry"].get("withdrawal")
        w_because = w.get("because") if isinstance(w, dict) else None
        r = row["entry"].get("reinstatement")
        r_because = r.get("because") if isinstance(r, dict) else None
        if query is None or matches(row["record"]) or matches(w_because) or matches(r_because):
            selected.add(row["record"])

    queue = list(selected)
    q_idx = 0
    while q_idx < len(queue):
        name = queue[q_idx]
        q_idx += 1
        row_opt = rows.get(name)
        if row_opt is None:
            if name not in held:
                required_missing.add(name)
            continue
        for dep in row_opt["dependencies"]:
            if dep in rows and dep not in selected:
                selected.add(dep)
                queue.append(dep)

    result = sorted((rows[name] for name in selected if name in rows), key=lambda r: _record_order_key(r["entry"]))
    if not result and not required_missing:
        return None

    complete = {row["record"] for row in result if row["record"] not in bad}
    withdrawals = sorted(
        (
            row["entry"]["withdrawal"]
            for row in result
            if row["record"] in complete
            and row["entry"].get("withdrawal") is not None
            and (query is None or matches(row["record"]))
        ),
        key=lambda item: (item["sequence"], item["evidence"]),
    )
    reason_for_withdrawals: Optional[List[JsonObject]] = None
    if query is not None:
        reason_for_withdrawals = sorted(
            (
                row["entry"]["withdrawal"]
                for row in result
                if row["record"] in complete
                and row["entry"].get("withdrawal") is not None
                and matches(row["entry"]["withdrawal"].get("because"))
            ),
            key=lambda item: (item["sequence"], item["evidence"]),
        )

    out_records: List[JsonObject] = []
    for row in result:
        is_bad = row["record"] in bad
        rec_obj: JsonObject = {
            "record": row["record"],
            "status": "unavailable" if is_bad else "complete",
            "dependencies": sorted(row["dependencies"]),
            "unresolved": sorted(row["unresolved"]),
        }
        if not is_bad:
            rec_obj["entry"] = row["entry"]
        out_records.append(rec_obj)

    out_relations = sorted(
        (
            {"from": item["from"], "relation": item["relation"], "to": item["to"]}
            for item in relations.values()
            if any(owner in complete for owner in item["owners"])
            and (
                query is None
                or (item["from"] in q_names if q_kind == "caveat" else (matches(item["from"]) or matches(item["to"])))
            )
        ),
        key=lambda item: (item["from"], item["relation"], item["to"]),
    )

    out: JsonObject = {
        "scope": "provided records and their referenced closure",
        "authenticated": False,
        "records": out_records,
        "unresolved": sorted(required_missing),
        "withdrawals": withdrawals,
    }
    if reason_for_withdrawals is not None:
        out["reasonForWithdrawals"] = reason_for_withdrawals
    out["relations"] = out_relations
    return out
