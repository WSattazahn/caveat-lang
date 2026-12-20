"""Explanations, dependents and undo lists, read purely from a snapshot.

Byte-for-byte counterpart of ``kit/lib/explain.mjs``: reads a snapshot and the
events that produced it, and never runs a program.
"""

from __future__ import annotations

import re
from typing import Any, Callable, Dict, List, Optional, Sequence, Set, Tuple

from ._archive import archive_history, archive_resolver
from ._json import is_safe_integer, js_json, js_show

JsonObject = Dict[str, Any]

EXPLAIN_SCHEMA = "caveat-explain/0.1"
DEPENDENTS_SCHEMA = "caveat-dependents/0.1"
UNDO_SCHEMA = "caveat-undo/0.1"

_DIGITS = re.compile(r"^[0-9]+\Z", re.ASCII)


def _none_prov() -> JsonObject:
    return {"evidence": [], "caveats": []}


def _departure_markers(snapshot: JsonObject) -> List[Any]:
    pending: List[Any] = [snapshot]
    seen: Set[int] = set()
    markers: List[Any] = []
    while pending:
        value = pending.pop()
        if not isinstance(value, (dict, list)) or id(value) in seen:
            continue
        seen.add(id(value))
        if isinstance(value, dict):
            departed = value.get("departed")
            if isinstance(departed, list):
                markers.extend(departed)
            for key, child in value.items():
                if key != "departed" and isinstance(child, (dict, list)):
                    pending.append(child)
        else:
            for child in value:
                if isinstance(child, (dict, list)):
                    pending.append(child)
    return markers


def _held_records(snapshot: JsonObject) -> Dict[str, Set[int]]:
    held: Dict[str, Set[int]] = {}

    def add(history: str, item_id: str) -> None:
        prefix = f"{history}@"
        if item_id.startswith(prefix):
            suffix = item_id[len(prefix) :]
            try:
                number = float(suffix)
            except ValueError:
                return
            if is_safe_integer(number):
                held.setdefault(history, set()).add(int(number))

    for name, stream in (snapshot.get("reading_streams") or {}).items():
        held.setdefault(name, set())
        for occurrence in stream.get("occurrences") or []:
            add(name, occurrence["id"])
    for name, renewal in (snapshot.get("renewals") or {}).items():
        held.setdefault(name, set())
        for occurrence in renewal.get("occurrences") or []:
            add(name, occurrence)
    return held


def _departed_between(held: Dict[str, Set[int]], history: str, start: Any, through: Any) -> Optional[int]:
    records = held.get(history)
    if records is None:
        return None
    if not is_safe_integer(start) or not is_safe_integer(through):
        return None
    s_int = int(start)
    t_int = int(through)
    if s_int < 1 or t_int < s_int:
        return None
    count = t_int - s_int + 1
    for number in records:
        if s_int <= number <= t_int:
            count -= 1
    return count


def _marker_text(marker: JsonObject) -> str:
    history = marker["history"]
    read_count = marker["read"]
    start = marker["from"]
    through = marker["through"]
    at = marker["departed_at"]
    total = marker.get("departed_between")
    records = marker.get("records")
    status = marker.get("archive_status")
    if status == "complete" and records:
        label = "at" if len(records) == 1 else "the last at"
        return f"departed {', '.join(records)} ({label} #{js_show(at)}; archive membership reconstructed)"
    unavailable = " [marker summary; exact archive reconstruction unavailable]"
    if start == through:
        return f"departed {history}@{js_show(start)} (at #{js_show(at)}){unavailable}"
    amount = f"all {js_show(read_count)}" if total == read_count else f"at least {js_show(read_count)}"
    return (
        f"read {amount} of departed {history}@{js_show(start)} to @{js_show(through)}, "
        f"the last at #{js_show(at)}{unavailable}"
    )


def _annotate(
    provenance: Optional[JsonObject],
    held: Dict[str, Set[int]],
    named: Callable[[Any], Optional[List[str]]],
) -> JsonObject:
    if not provenance or not provenance.get("departed"):
        return provenance if provenance is not None else _none_prov()
    annotated_markers: List[JsonObject] = []
    for marker in provenance["departed"]:
        total = _departed_between(held, marker["history"], marker["from"], marker["through"])
        records = named(marker)
        plain = {k: v for k, v in marker.items() if k not in ("records", "archive_status")}
        entry: JsonObject = {
            **plain,
            "departed_between": total,
            "archive_status": "complete" if records is not None else "unavailable",
        }
        if records is not None:
            entry["records"] = records
        annotated_markers.append(entry)
    return {**provenance, "departed": annotated_markers}


def _caveats_by_evidence(snapshot: JsonObject) -> Dict[str, List[str]]:
    caveats: Dict[str, List[str]] = {}
    counted: Dict[str, Dict[str, int]] = {}
    for relation in snapshot.get("relations") or []:
        if relation.get("relation") == "qualifies":
            to_map = counted.setdefault(relation["to"], {})
            to_map[relation["from"]] = to_map.get(relation["from"], 0) + 1
    for record in snapshot.get("taken_back") or []:
        ev_map = counted.get(record["evidence"])
        if ev_map is not None and ev_map.get(record["caveat"]):
            ev_map[record["caveat"]] -= 1
    for ev, names in counted.items():
        live = sorted(name for name, count in names.items() if count > 0)
        if live:
            caveats[ev] = live
    return caveats


def _agent_of(record: Optional[JsonObject]) -> JsonObject:
    if isinstance(record, dict) and isinstance(record.get("agent"), str):
        return {"agent": record["agent"]}
    return {}


def _reinstated_predecessor(item: JsonObject) -> Optional[str]:
    """The withdrawn occurrence a reinstatement record stands behind again.

    ``E@k+1`` reinstates ``E@k``, and ``E@2`` reinstates ``E``
    (spec/caveat-reinstatement-0.1.md).
    """
    occ = item["occurrence"]
    at = occ.rfind("@")
    if at <= 0:
        return None
    tail = occ[at + 1 :]
    if not tail.isdigit():
        return None
    n = int(tail)
    if n < 2:
        return None
    return item["evidence"] if n == 2 else f"{item['evidence']}@{n - 1}"


def _by(item: Optional[JsonObject]) -> str:
    if isinstance(item, dict) and isinstance(item.get("agent"), str):
        return f" by {item['agent']}"
    return ""


def _take_backs_by_evidence(snapshot: JsonObject) -> Dict[str, List[JsonObject]]:
    records: Dict[str, List[JsonObject]] = {}
    for item in snapshot.get("taken_back") or []:
        records.setdefault(item["evidence"], []).append({
            "caveat": item["caveat"],
            "sequence": item["sequence"],
            "event": item["event"],
            **_agent_of(item),
        })
    return records


def _source_at(snapshot: JsonObject) -> Callable[[int], Optional[str]]:
    digest = snapshot.get("source_sha256")
    through = snapshot.get("source_unrecorded_through")
    through_int = int(through) if through is not None else 0

    def lookup(sequence: int) -> Optional[str]:
        return digest if digest is not None and sequence > through_int else None

    return lookup


def _observers(events: Sequence[JsonObject]) -> Optional[Dict[str, JsonObject]]:
    if not any(isinstance(entry.get("effects"), list) for entry in events):
        return None
    found: Dict[str, JsonObject] = {}
    for entry in events:
        outcome = entry.get("outcome")
        if (
            not isinstance(outcome, dict)
            or outcome.get("outcome") != "accepted"
            or not isinstance(entry.get("effects"), list)
            or not is_safe_integer(entry.get("sequence"))
        ):
            continue
        for effect in entry["effects"]:
            kind = effect.get("kind")
            item_id = (
                effect.get("evidence")
                if kind == "reveal"
                else effect.get("id")
                if kind == "sample"
                else effect.get("occurrence")
                if kind == "reinstate"
                else None
            )
            if isinstance(item_id, str) and item_id not in found:
                found[item_id] = {
                    "sequence": entry["sequence"],
                    "event": entry["event"],
                    **_agent_of(entry),
                    "payload": entry.get("payload") if entry.get("payload") is not None else {},
                }
    return found


_UNOBSERVED: JsonObject = {"sequence": None, "event": None, "payload": None}


def _qualified_since(
    grounds: JsonObject, recorded: Sequence[str], qualified_by: Dict[str, List[str]]
) -> List[JsonObject]:
    held = set(grounds["caveats"]) | set(recorded)
    out: List[JsonObject] = []
    for name in grounds["evidence"]:
        caveats = [c for c in qualified_by.get(name, ()) if c != "withdrawn" and c not in held]
        if caveats:
            out.append({"evidence": name, "caveats": caveats})
    return out


def _noted_lineage(revisions: List[JsonObject], lineage_notes: bool) -> List[JsonObject]:
    if not lineage_notes:
        return revisions
    out: List[JsonObject] = []
    for index, revision in enumerate(revisions):
        if index == 0:
            out.append({**revision, "lineage_from": []})
            continue
        previous = revisions[index - 1]
        also = [name for name in revision["lineage"]["evidence"] if name not in revision["grounds"]["evidence"]]
        lineage_from: List[JsonObject] = []
        for name in also:
            if name in previous["grounds"]["evidence"]:
                lineage_from.append({"evidence": name, "revision": previous["id"], "as": "grounds"})
            elif any(entry["change"] == "reopened" and name in entry["because"] for entry in previous["history"]):
                lineage_from.append({"evidence": name, "revision": previous["id"], "as": "reopening"})
            elif name in previous["lineage"]["evidence"]:
                lineage_from.append({"evidence": name, "revision": previous["id"], "as": "lineage"})
        out.append({**revision, "lineage_from": lineage_from})
    return out


def explain(
    snapshot: JsonObject,
    events: Optional[Sequence[JsonObject]] = None,
    *,
    archive: Optional[Sequence[Any]] = None,
    later_caveats: bool = False,
    lineage_notes: bool = False,
    trusted: bool = False,
) -> JsonObject:
    """A structured explanation of ``snapshot``.

    ``events`` lists what led to it, in order, as ``{"event", "payload",
    "outcome"}`` (with optional ``"agent"``, ``"sequence"`` and ``"effects"``).
    Byte-for-byte identical to the npm kit's ``explain``.
    """
    event_list = list(events) if events is not None else []
    archive_list = list(archive) if archive is not None else []
    observed_by = _observers(event_list)
    qualified_by = _caveats_by_evidence(snapshot)
    taken_back_by = _take_backs_by_evidence(snapshot)
    held = _held_records(snapshot)
    archived_names = archive_resolver(snapshot, archive_list)

    withdrawals: Dict[str, JsonObject] = {
        item["evidence"]: {
            "because": item["because"],
            "sequence": item["sequence"],
            "event": item["event"],
            **_agent_of(item),
        }
        for item in (snapshot.get("withdrawals") or [])
    }
    reinstatements: Dict[str, JsonObject] = {}
    reinstated_as: Dict[str, str] = {}
    for item in snapshot.get("reinstatements") or []:
        occ = item["occurrence"]
        reinstatements[occ] = {
            "because": item["because"],
            "sequence": item["sequence"],
            "event": item["event"],
            **_agent_of(item),
        }
        prev = _reinstated_predecessor(item)
        if prev is not None:
            reinstated_as[prev] = occ
    retired: Dict[str, Any] = snapshot.get("retired") or {}
    readings: Dict[str, JsonObject] = {}
    for stream in (snapshot.get("reading_streams") or {}).values():
        for occ in stream.get("occurrences") or []:
            readings[occ["id"]] = occ

    stances = [
        relation
        for relation in (snapshot.get("relations") or [])
        if relation.get("relation") in ("supports", "opposes")
    ]
    observations = snapshot.get("observations") or []
    if observations:
        seen_ids: List[str] = []
        seen_set: Set[str] = set()
        for item_id in [*observations, *(item["from"] for item in stances)]:
            if item_id not in seen_set:
                seen_set.add(item_id)
                seen_ids.append(item_id)
        relations: List[JsonObject] = []
        for item_id in seen_ids:
            found = [item for item in stances if item["from"] == item_id]
            if found:
                relations.extend(found)
            else:
                relations.append({"from": item_id, "relation": None, "to": None})
    else:
        relations = stances

    evidence: List[JsonObject] = []
    for relation in relations:
        ev_id = relation["from"]
        reading = readings.get(ev_id)
        ev_item: JsonObject = {
            "id": ev_id,
            "relation": relation["relation"],
            "claim": relation["to"],
            "value": reading.get("value") if reading is not None else None,
            "sequence": reading.get("sequence") if reading is not None else None,
            "event": reading.get("event") if reading is not None else None,
            **_agent_of(reading),
            "caveats": qualified_by.get(ev_id, []),
        }
        if ev_id in taken_back_by:
            ev_item["taken_back"] = taken_back_by[ev_id]
        ev_item["withdrawn"] = withdrawals.get(ev_id)
        if ev_id in reinstatements:
            ev_item["reinstated"] = reinstatements[ev_id]
        if ev_id in reinstated_as:
            ev_item["reinstated_as"] = reinstated_as[ev_id]
        if ev_id in retired:
            ev_item["retired_at"] = retired[ev_id]
        evidence.append(ev_item)

    journal = snapshot.get("decision_journal") or []
    source = _source_at(snapshot)
    commitments: Dict[str, JsonObject] = {item["action"]: item for item in (snapshot.get("commitments") or [])}
    commitment_grounds_map = snapshot.get("commitment_grounds") or {}
    commitment_bases_map = snapshot.get("commitment_bases") or {}
    commitment_perms_map = snapshot.get("commitment_permissions") or {}
    retention_reasons_map = snapshot.get("retention_reasons") or {}

    def describe(rev_id: str, current: Optional[str], outcome: Optional[JsonObject] = None) -> JsonObject:
        history: List[JsonObject] = []
        for entry in journal:
            if entry.get("commitment") != rev_id:
                continue
            hist_item: JsonObject = {
                "change": entry["change"],
                "sequence": entry["sequence"],
                "event": entry["event"],
                **_agent_of(entry),
                "because": entry["because"],
                "caveats": entry["caveats"],
            }
            if "outcome" in entry and entry["outcome"] is not None:
                hist_item["outcome"] = entry["outcome"]
            if entry.get("materialized"):
                hist_item["materialized"] = entry["materialized"]
            hist_item["source_sha256"] = source(entry["sequence"])
            history.append(hist_item)

        record = commitments.get(rev_id)
        if record is not None:
            reopened = bool(record.get("open"))
        else:
            non_resolved = [entry for entry in history if entry["change"] != "resolved"]
            reopened = bool(non_resolved) and non_resolved[-1]["change"] == "reopened"

        grounds = _annotate(commitment_grounds_map.get(rev_id) or _none_prov(), held, archived_names)
        base = commitment_bases_map.get(rev_id) or {}
        lineage = _annotate(base.get("provenance") or _none_prov(), held, archived_names)
        retained = (
            record["retained"]
            if record is not None and record.get("retained") is not None
            else grounds["caveats"]
        )
        status = "superseded" if rev_id != current else ("reopened" if reopened else "in force")

        desc: JsonObject = {
            "id": rev_id,
            "value": base.get("value"),
            "status": status,
            "grounds": grounds,
            "lineage": lineage,
            "retained": retained,
            "permission": commitment_perms_map.get(rev_id),
        }
        if rev_id in retention_reasons_map and retention_reasons_map[rev_id] is not None:
            desc["retention_reasons"] = retention_reasons_map[rev_id]
        desc["withdrawn"] = [
            {"evidence": name, **withdrawals[name]} for name in grounds["evidence"] if name in withdrawals
        ]
        if later_caveats:
            desc["qualified_since"] = _qualified_since(grounds, retained, qualified_by)
        if observed_by is not None:
            desc["observed_by"] = [
                {"evidence": name, **(observed_by.get(name) or _UNOBSERVED)} for name in grounds["evidence"]
            ]
        if outcome is not None:
            desc["outcome"] = outcome
        if "thresholds" in base and base["thresholds"] is not None:
            desc["thresholds"] = base["thresholds"]
        desc["history"] = history
        if rev_id in retired:
            desc["retired_at"] = retired[rev_id]
        return desc

    irreversible: Dict[str, List[str]] = snapshot.get("irreversible") or {}
    reversible: Dict[str, List[str]] = snapshot.get("forecloses") or {}
    decision_series_map = snapshot.get("decision_series") or {}

    def in_force(series_name: str) -> Optional[JsonObject]:
        series_obj = decision_series_map.get(series_name)
        if not series_obj:
            return None
        curr = series_obj.get("current")
        revision = next((item for item in (series_obj.get("revisions") or []) if item["id"] == curr), None)
        if isinstance(revision, dict) and not (commitments.get(curr) or {}).get("open"):
            return revision
        return None

    def foreclosing(name: str) -> List[str]:
        found: List[Tuple[str, JsonObject]] = []
        for series_name, actions in irreversible.items():
            if name in actions:
                revs = (decision_series_map.get(series_name) or {}).get("revisions") or []
                if revs:
                    found.append((series_name, revs[0]))
        for series_name, actions in reversible.items():
            if name in actions:
                rev = in_force(series_name)
                if rev is not None:
                    found.append((series_name, rev))
        found.sort(key=lambda pair: (pair[1]["sequence"], pair[0]))
        return [rev["id"] for _, rev in found]

    def foreclosure(name: str) -> JsonObject:
        by_revs = foreclosing(name)
        forecloses = irreversible[name] if name in irreversible else reversible.get(name)
        info: JsonObject = {}
        if name in irreversible:
            info["irreversible"] = True
        if forecloses:
            info["forecloses"] = forecloses
        if by_revs:
            info["foreclosed_by"] = by_revs
        return info

    windows: Set[str] = set(snapshot.get("windows") or ())
    series_ids: Set[str] = set()
    decisions: List[JsonObject] = []
    for name, series in decision_series_map.items():
        revs: List[JsonObject] = []
        for revision in series.get("revisions") or []:
            series_ids.add(revision["id"])
            revs.append(describe(revision["id"], series.get("current"), revision.get("outcome")))
        series_item: JsonObject = {
            "name": name,
            "limit": series["limit"],
        }
        if name in windows:
            series_item["window"] = True
        series_item["current"] = series["current"]
        series_item["revisions"] = _noted_lineage(revs, lineage_notes)
        series_item.update(foreclosure(name))
        decisions.append(series_item)

    for commitment in commitments.values():
        action = commitment["action"]
        if action in series_ids:
            continue
        decisions.append({
            "name": action,
            "kind": "plain",
            "limit": 1,
            "current": action,
            "revisions": [describe(action, action)],
            **foreclosure(action),
        })

    binding_explanations = snapshot.get("binding_explanations") or {}
    binding_qualifications = snapshot.get("binding_qualifications") or {}
    displayed: List[JsonObject] = []
    for target, properties in (snapshot.get("bindings") or {}).items():
        for prop, value in properties.items():
            cites_raw = (binding_explanations.get(target) or {}).get(prop)
            qual_raw = (binding_qualifications.get(target) or {}).get(prop)
            disp: JsonObject = {
                "name": f"{target}.{prop}",
                "value": value,
                "cites": _annotate(cites_raw or _none_prov(), held, archived_names),
            }
            if qual_raw and qual_raw.get("departed"):
                disp["lineage"] = _annotate(qual_raw, held, archived_names)
            displayed.append(disp)

    historical = archive_history(snapshot, archive_list, _departure_markers(snapshot))
    out: JsonObject = {
        "schema": EXPLAIN_SCHEMA,
        "sequence": snapshot["sequence"],
        "elapsed": snapshot["elapsed"],
        "source": {
            "sha256": snapshot.get("source_sha256"),
            "unrecorded_through": snapshot.get("source_unrecorded_through")
            if snapshot.get("source_unrecorded_through") is not None
            else 0,
        },
        "events": [
            {k: v for k, v in entry.items() if k not in ("sequence", "effects")} for entry in event_list
        ],
        "decisions": decisions,
        "evidence": evidence,
        "displayed": displayed,
    }
    if historical is not None:
        out["archive"] = historical
    if trusted:
        out["trusted"] = _taken_on_trust(decisions, snapshot.get("symbols") or [], withdrawals, observed_by)
    return out


def _taken_on_trust(
    decisions: Sequence[JsonObject],
    symbols: Sequence[JsonObject],
    withdrawals: Dict[str, JsonObject],
    observed_by: Optional[Dict[str, JsonObject]],
) -> List[JsonObject]:
    """With ``trusted``: the evidence decisions in force rest on (grounds)
    or could have been influenced by (lineage), as the host supplied it.
    Same order and shape as the kit's ``takenOnTrust``."""
    sources: Dict[str, Any] = {}
    for symbol in symbols:
        sources.setdefault(symbol["name"], symbol.get("source"))

    def source_of(name: str) -> Any:
        found = sources.get(name)
        return found if found is not None else sources.get(name.split("@")[0])

    items: Dict[str, JsonObject] = {}

    def note(name: str, role: str, revision: JsonObject) -> None:
        item = items.get(name)
        if item is not None:
            if revision["id"] not in item["decisions"]:
                item["decisions"].append(revision["id"])
            if role == "grounds":
                item["as"] = "grounds"
            return
        observed = observed_by.get(name) if observed_by is not None else None
        items[name] = {
            "evidence": name,
            "source": source_of(name),
            "as": role,
            "decisions": [revision["id"]],
            "observed": {
                "sequence": observed["sequence"],
                "event": observed["event"],
                **_agent_of(observed),
                "payload": observed["payload"],
            }
            if observed is not None
            else None,
            "withdrawn": name in withdrawals,
        }

    in_force = [
        revision for series in decisions for revision in series["revisions"] if revision["status"] == "in force"
    ]
    for revision in in_force:
        for name in revision["grounds"]["evidence"]:
            note(name, "grounds", revision)
    for revision in in_force:
        for name in revision["lineage"]["evidence"]:
            if name not in revision["grounds"]["evidence"]:
                note(name, "lineage", revision)
    return list(items.values())


def _format_trusted(lines: List[str], trusted: Optional[Sequence[JsonObject]]) -> None:
    if trusted is None:
        return
    lines.extend(["", "Taken on trust"])
    if not trusted:
        lines.append("  no decision in force rests on evidence")
        return
    lines.append("  Supplied by the host. Caveat did not check that it is true or who sent it.")
    for item in trusted:
        source = "" if item["source"] is None else f' "{item["source"]}"'
        observed = item["observed"]
        when = ""
        if observed is not None:
            raw_payload = observed.get("payload")
            payload = f" {js_json(raw_payload)}" if _has_payload(raw_payload) else ""
            when = f", observed at #{js_show(observed['sequence'])} {observed['event']}{_by(observed)}{payload}"
        role = "rests on it" if item["as"] == "grounds" else "could have been influenced by it"
        if len(item["decisions"]) != 1:
            role = role.replace("rests", "rest")
        withdrawn = ", since withdrawn" if item["withdrawn"] else ""
        lines.append(f"  {item['evidence']}{source}{when}{withdrawn}: {_list_text(item['decisions'])} {role}")


def _list_text(values: Sequence[str]) -> str:
    return ", ".join(values) if values else "nothing"


def _withdrawn_note(item: JsonObject) -> str:
    return f"withdrawn at #{js_show(item['sequence'])} because {item['because']}"


def _reinstated_note(item: JsonObject) -> str:
    return f"reinstated at #{js_show(item['sequence'])} because {item['because']}"


def _retired_note(item: JsonObject) -> str:
    if "retired_at" not in item or item["retired_at"] is None:
        return ""
    return f"  retired at #{js_show(item['retired_at'])}"


def _with_caveats(prov: JsonObject) -> str:
    names = [*prov["evidence"], *(_marker_text(m) for m in (prov.get("departed") or []))]
    caveats = prov["caveats"]
    suffix = f" (caveats: {', '.join(caveats)})" if caveats else ""
    return f"{_list_text(names)}{suffix}"


def _carried_by(report: JsonObject, evidence_names: Sequence[str], caveat_names: Sequence[str]) -> List[str]:
    ev_set = set(evidence_names)
    qualifying: Set[str] = set()
    for item in report["evidence"]:
        if item["id"] in ev_set:
            qualifying.update(item.get("caveats") or ())
            for record in item.get("taken_back") or ():
                qualifying.add(record["caveat"])
    return [name for name in caveat_names if name in qualifying]


def _taken_back_note(record: JsonObject) -> str:
    return f"{record['caveat']} taken back at #{js_show(record['sequence'])} {record['event']}{_by(record)}"


def _format_archive(lines: List[str], archive: Optional[JsonObject]) -> None:
    if not archive:
        return
    lines.extend([
        "",
        "Archived history (provided records and their referenced closure; not authenticated or proven exhaustive)",
    ])
    for row in archive["records"]:
        if row["status"] != "complete":
            lines.append(f"  {row['record']}: archive reconstruction unavailable ({_list_text(row['unresolved'])})")
            continue
        entry = row["entry"]
        lines.append(
            f"  {row['record']}: retired at #{js_show(entry['retired_at'])}, "
            f"departed at #{js_show(entry['departed_at'])}; supplied referenced closure complete"
        )
        if entry.get("reading") is not None:
            r = entry["reading"]
            lines.append(f"    archived value {js_show(r['value'])} (#{js_show(r['sequence'])} {r['event']})")
        if entry.get("decision") is not None:
            d = entry["decision"]
            rev = d["revision"]
            basis = d["basis"]
            grounds = d["grounds"]
            val_part = "" if basis.get("value") is None else f" = {js_show(basis['value'])}"
            lines.append(
                f"    archived decision{val_part} (#{js_show(rev['sequence'])} {rev['event']}); "
                f"based on {_with_caveats(grounds)}"
            )
            perm = d.get("permission")
            if perm is not None:
                grant = perm["grant"]
                scope = perm.get("scope")
                caveats = perm.get("caveats") or []
                checked = f" for {js_show(scope['required'])}" if scope is not None else ""
                cav_part = f" (caveats: {', '.join(caveats)})" if caveats else ""
                lines.append(f"    permitted by {grant}{checked}{cav_part}")
            out_rec = rev.get("outcome")
            if out_rec is not None:
                mat = out_rec.get("materialized") or []
                mat_part = f"; materialized: {_list_text(mat)}" if mat else ""
                lines.append(
                    f"    outcome = {js_show(out_rec['value'])} because {_list_text(out_rec['because'])} "
                    f"(#{js_show(out_rec['sequence'])} {out_rec['event']}){mat_part}"
                )
        if entry.get("withdrawal") is not None:
            w = entry["withdrawal"]
            lines.append(f"    {_withdrawn_note(w)} during {w['event']}")
        if entry.get("reinstatement") is not None:
            r = entry["reinstatement"]
            lines.append(f"    {_reinstated_note(r)} during {r['event']}")
        if row["dependencies"]:
            lines.append(f"    references {_list_text(row['dependencies'])}")
    for name in archive["unresolved"]:
        lines.append(f"  {name}: archive reconstruction unavailable")
    for relation in archive["relations"]:
        lines.append(f"  archived relation: {relation['from']} {relation['relation']} {relation['to']}")


def _outcome_text(outcome: JsonObject) -> str:
    kind = outcome.get("outcome")
    if kind == "accepted":
        return "accepted"
    if kind == "fatal":
        return f"failed: {outcome.get('message')}"
    code_val = outcome.get("code")
    code = f"/{code_val}" if code_val and code_val != "reject" else ""
    return f"refused ({outcome.get('origin')}{code}): {outcome.get('message')}"


def _has_payload(value: object) -> bool:
    """Match JS ``Boolean(value && Object.keys(value).length)``."""
    return isinstance(value, (dict, list, tuple, str)) and len(value) > 0


def format_explanation(report: JsonObject, title: str = "the program") -> str:
    """The explanation as text for a person. ``title`` names the program."""
    events = report["events"]
    count = len(events)
    elapsed = report.get("elapsed")
    elapsed_part = f", elapsed {js_show(elapsed)}" if elapsed else ""
    lines = [
        f"{title} after {count} event{'' if count == 1 else 's'} (sequence {js_show(report['sequence'])}{elapsed_part})"
    ]
    if count:
        lines.extend(["", "Events"])
        accepted_total = sum(1 for entry in events if entry["outcome"]["outcome"] == "accepted")
        sequence = int(report["sequence"]) - accepted_total
        for index, entry in enumerate(events):
            raw_payload = entry.get("payload")
            payload = f" {js_json(raw_payload)}" if _has_payload(raw_payload) else ""
            accepted = entry["outcome"]["outcome"] == "accepted"
            if accepted:
                sequence += 1
            as_seq = f" as #{sequence}" if accepted and sequence != index + 1 else ""
            lines.append(
                f"  {str(index + 1).rjust(3)}  {entry['event']}{_by(entry)}{payload}  "
                f"{_outcome_text(entry['outcome'])}{as_seq}"
            )

    lines.extend(["", "Decisions"])
    source = report.get("source") or {"sha256": None, "unrecorded_through": 0}
    changed = any(bool(rev["history"]) for series in report["decisions"] for rev in series["revisions"])
    if changed and source.get("sha256"):
        lines.append(f"  made under source sha256:{source['sha256']}")
        if (source.get("unrecorded_through") or 0) > 0:
            lines.append(f"  source not recorded for events through #{js_show(source['unrecorded_through'])}")
    if not report["decisions"]:
        lines.append("  none declared")

    described: Set[str] = set()
    for series in report["decisions"]:
        head = (
            f"  {series['name']}: plain commitment"
            if series.get("kind") == "plain"
            else (
                f"  {series['name']}: {len(series['revisions'])} held (window {js_show(series['limit'])})"
                if series.get("window")
                else f"  {series['name']}: {len(series['revisions'])} of at most {js_show(series['limit'])}"
            )
        )
        if series.get("irreversible"):
            head += ", irreversible"
        if series.get("forecloses"):
            head += f", forecloses {', '.join(series['forecloses'])}"
        if series.get("foreclosed_by"):
            head += f", foreclosed by {', '.join(series['foreclosed_by'])}"
        lines.append(head)

        for revision in series["revisions"]:
            lines.append(
                f"    {revision['id']} = {js_show(revision['value'])}  {revision['status']}{_retired_note(revision)}"
            )
            retained = revision["retained"] if revision.get("retained") is not None else revision["grounds"]["caveats"]
            carried = _carried_by(report, revision["grounds"]["evidence"], revision["grounds"]["caveats"])
            lines.append(f"      based on {_with_caveats({**revision['grounds'], 'caveats': carried})}")
            if "thresholds" in revision and revision["thresholds"] is not None:
                thresholds_text = ", ".join(f"{k} = {js_show(v)}" for k, v in revision["thresholds"].items())
                lines.append(f"      thresholds: {thresholds_text}")
            for item in revision.get("observed_by") or ():
                if item["evidence"] in described:
                    continue
                described.add(item["evidence"])
                if item["sequence"] is None:
                    lines.append(f"      {item['evidence']}: observed before these events")
                    continue
                raw_payload = item.get("payload")
                payload = f" {js_json(raw_payload)}" if _has_payload(raw_payload) else ""
                lines.append(
                    f"      {item['evidence']}: observed at #{js_show(item['sequence'])} "
                    f"{item['event']}{_by(item)}{payload}"
                )
            reasons = revision.get("retention_reasons") or {}
            authored = [name for name in revision["grounds"]["caveats"] if name not in carried or reasons.get(name)]
            if authored:
                authored_text = _list_text([
                    f"{name} because {reasons[name]}" if reasons.get(name) else name for name in authored
                ])
                lines.append(f"      retaining: {authored_text}")
            inherited = [name for name in retained if name not in revision["grounds"]["caveats"]]
            if inherited:
                lines.append(f"      also carrying, through its lineage: {_list_text(inherited)}")
            for item in revision.get("withdrawn") or ():
                lines.append(f"      {item['evidence']} has since been {_withdrawn_note(item)}")
            for item in revision.get("qualified_since") or ():
                lines.append(
                    f"      {item['evidence']} now carries {_list_text(item['caveats'])}, absent from this record"
                )
            if revision.get("permission") is not None:
                perm = revision["permission"]
                grant = perm["grant"]
                scope = perm.get("scope")
                caveats = perm.get("caveats") or []
                checked = f" for {js_show(scope['required'])}" if scope is not None else ""
                cav_part = f" (caveats: {', '.join(caveats)})" if caveats else ""
                lines.append(f"      permitted by {grant}{checked}{cav_part}")
                ev_match = next((item for item in report["evidence"] if item["id"] == grant), None)
                revoked = ev_match.get("withdrawn") if ev_match is not None else None
                if revoked is not None:
                    lines.append(f"      {grant} has since been {_withdrawn_note(revoked)}")

            also = [name for name in revision["lineage"]["evidence"] if name not in revision["grounds"]["evidence"]]

            def marker_identity(marker: JsonObject) -> str:
                return js_json([
                    marker.get("history"),
                    marker.get("read"),
                    marker.get("from"),
                    marker.get("through"),
                    marker.get("departed_at"),
                    marker.get("archive_ref"),
                    marker.get("records"),
                ])

            in_grounds = {marker_identity(m) for m in (revision["grounds"].get("departed") or ())}
            also_departed = [
                m for m in (revision["lineage"].get("departed") or ()) if marker_identity(m) not in in_grounds
            ]
            if also or also_departed:
                noted = {item["evidence"]: item for item in (revision.get("lineage_from") or ())}
                named: List[str] = []
                for name in also:
                    origin = noted.get(name)
                    if origin is None:
                        named.append(name)
                    elif origin["as"] == "grounds":
                        named.append(f"{name} ({origin['revision']} rested on it)")
                    elif origin["as"] == "reopening":
                        named.append(f"{name} (it reopened {origin['revision']})")
                    else:
                        named.append(f"{name} (it could have influenced {origin['revision']})")
                influenced = _list_text([*named, *(_marker_text(m) for m in also_departed)])
                lines.append(f"      could also have been influenced by {influenced}")

            for entry in revision["history"]:
                committed = entry["change"] == "committed"
                caveats = _carried_by(report, entry["because"], entry["caveats"]) if committed else entry["caveats"]
                kept = [name for name in entry["caveats"] if name not in caveats] if committed else []
                retaining = f"; retaining: {_list_text(kept)}" if kept else ""
                unrecorded = (
                    "  (source not recorded)"
                    if ("source_sha256" in entry and entry["source_sha256"] is None)
                    else ""
                )
                resolved = (
                    f" = {js_show(entry['outcome'])}"
                    if "outcome" in entry and entry["outcome"] is not None
                    else ""
                )
                materialized = (
                    f"; materialized: {_list_text(entry['materialized'])}"
                    if entry.get("materialized")
                    else ""
                )
                because_text = _with_caveats({"evidence": entry["because"], "caveats": caveats})
                lines.append(
                    f"      #{js_show(entry['sequence'])} {entry['event']}{_by(entry)}: "
                    f"{entry['change']}{resolved} because {because_text}{retaining}{materialized}{unrecorded}"
                )

    lines.extend(["", "Evidence"])
    if not report["evidence"]:
        lines.append("  none observed")
    for item in report["evidence"]:
        val_part = "" if item["value"] is None else f" = {js_show(item['value'])}"
        when_part = "" if item["sequence"] is None else f"  (#{js_show(item['sequence'])} {item['event']}{_by(item)})"
        withdrawn_part = f"  {_withdrawn_note(item['withdrawn'])}" if item.get("withdrawn") is not None else ""
        reinstated_part = f"  {_reinstated_note(item['reinstated'])}" if item.get("reinstated") is not None else ""
        stance = "observed (no stance)" if item["relation"] is None else f"{item['relation']} {item['claim']}"
        cav_part = f"  caveats: {', '.join(item['caveats'])}" if item["caveats"] else ""
        lines.append(
            f"  {item['id']}{val_part} {stance}{when_part}{cav_part}{reinstated_part}{withdrawn_part}{_retired_note(item)}"
        )
        for record in item.get("taken_back") or ():
            lines.append(f"    {_taken_back_note(record)}")

    lines.extend(["", "Displayed"])
    if not report["displayed"]:
        lines.append("  nothing bound")
    for item in report["displayed"]:
        cites = item["cites"]
        cited = bool(cites["evidence"] or cites["caveats"] or cites.get("departed"))
        suffix = f"  because {_with_caveats(cites)}" if cited else ""
        lines.append(f"  {item['name']} = {js_show(item['value'])}{suffix}")
        if item.get("lineage") and js_json(item["lineage"]) != js_json(cites):
            lines.append(f"    could have been influenced by {_with_caveats(item['lineage'])}")

    _format_archive(lines, report.get("archive"))
    _format_trusted(lines, report.get("trusted"))
    return "\n".join(lines)


def _resolve_subject(snapshot: JsonObject, subject: str) -> Optional[Dict[str, Any]]:
    kinds: Dict[str, str] = {sym["name"]: sym["kind"] for sym in (snapshot.get("symbols") or [])}
    if kinds.get(subject) == "caveat":
        return {"kind": "caveat", "ids": {subject}, "histories": None}
    streams = snapshot.get("reading_streams") or {}
    known = (
        kinds.get(subject) == "evidence"
        or subject in streams
        or any(stream.get("template") == subject for stream in streams.values())
    )
    if not known:
        return None
    ids: Set[str] = set()
    prefix = f"{subject}@"
    for name, kind in kinds.items():
        suffix = name[len(prefix) :] if name.startswith(prefix) else None
        if kind == "evidence" and (name == subject or (suffix is not None and bool(_DIGITS.match(suffix)))):
            ids.add(name)
    for name, stream in streams.items():
        if name == subject or stream.get("template") == subject:
            for reading in stream.get("occurrences") or []:
                ids.add(reading["id"])
    histories: Set[str] = {
        name for name, stream in streams.items() if name == subject or stream.get("template") == subject
    }
    if subject in (snapshot.get("renewals") or {}):
        histories.add(subject)
    return {"kind": "evidence", "ids": ids, "histories": histories}


def _departed_subject(snapshot: JsonObject, subject: str) -> Optional[Dict[str, Any]]:
    at = subject.rfind("@")
    if at < 1:
        return None
    history = subject[:at]
    ordinal = subject[at + 1 :]
    if not _DIGITS.match(ordinal):
        return None
    number = int(ordinal)
    if not is_safe_integer(number) or number < 1 or ordinal != str(number):
        return None
    windows = set(snapshot.get("windows") or ())
    if history not in windows:
        return None
    records = _held_records(snapshot).get(history)
    if records is None or number in records or subject in (snapshot.get("retired") or {}):
        return None
    if number == 1 and history in (snapshot.get("renewals") or {}):
        return None
    newest = max(records, default=0)
    return {"history": history, "number": number} if number < newest else None


def dependents(
    snapshot: JsonObject,
    subject: str,
    *,
    archive: Optional[Sequence[Any]] = None,
) -> JsonObject:
    """Everything in ``snapshot`` that rests on ``subject`` (evidence, stream or caveat).

    Raises ``KeyError`` when the program declares no such name. Byte-for-byte
    identical to the npm kit's ``dependents``.
    """
    archive_list = list(archive) if archive is not None else []
    departed_record = _departed_subject(snapshot, subject)
    resolved = (
        {"kind": "evidence", "ids": set(), "histories": None}
        if departed_record
        else _resolve_subject(snapshot, subject)
    )
    if resolved is None:
        raise KeyError(f"{subject} is not evidence, a reading stream or a caveat in this program")

    reconstruct = archive_resolver(snapshot, archive_list)
    res_kind: str = resolved["kind"]
    res_ids: Set[str] = resolved["ids"]
    res_histories: Optional[Set[str]] = resolved["histories"]

    def covering(provenance: Optional[JsonObject]) -> List[JsonObject]:
        if not provenance or not provenance.get("departed"):
            return []
        out: List[JsonObject] = []
        for marker in provenance["departed"]:
            if departed_record is not None:
                if (
                    marker["history"] == departed_record["history"]
                    and marker["from"] <= departed_record["number"] <= marker["through"]
                ):
                    out.append(marker)
            elif res_histories is not None and marker["history"] in res_histories:
                out.append(marker)
        return out

    def via(provenance: Optional[JsonObject]) -> List[str]:
        if not provenance:
            return []
        names = provenance.get("caveats") if res_kind == "caveat" else provenance.get("evidence")
        exact = [name for name in (names or ()) if name in res_ids]
        for marker in covering(provenance):
            records = reconstruct(marker)
            if departed_record is not None:
                if records is not None and subject in records:
                    exact.append(subject)
            elif records is not None:
                exact.extend(records)
        deduped: List[str] = []
        seen: Set[str] = set()
        for name in exact:
            if name not in seen:
                seen.add(name)
                deduped.append(name)
        return deduped

    def basis(primary: Optional[JsonObject], primary_label: str, lineage: Optional[JsonObject]) -> Optional[JsonObject]:
        direct = via(primary)
        if direct:
            return {"basis": primary_label, "via": direct}
        possible = via(lineage)
        if possible:
            return {"basis": "lineage", "via": possible}
        if any(reconstruct(marker) is None for marker in [*covering(primary), *covering(lineage)]):
            return {"basis": "may rest on", "via": [subject]}
        return None

    if res_kind == "caveat":
        withdrawal_ids = {ev for ev, names in _caveats_by_evidence(snapshot).items() if subject in names}
    else:
        withdrawal_ids = res_ids

    withdrawals: List[JsonObject] = [
        {
            "evidence": item["evidence"],
            "because": item["because"],
            "sequence": item["sequence"],
            "event": item["event"],
            **_agent_of(item),
        }
        for item in (snapshot.get("withdrawals") or [])
        if item["evidence"] in withdrawal_ids
    ]
    reason_ids = withdrawal_ids if res_kind == "caveat" else res_ids
    reason_for_withdrawals: List[JsonObject] = [
        {
            "evidence": item["evidence"],
            "because": item["because"],
            "sequence": item["sequence"],
            "event": item["event"],
            **_agent_of(item),
        }
        for item in (snapshot.get("withdrawals") or [])
        if item["because"] in reason_ids
    ]
    claims: List[JsonObject] = [
        {"evidence": item["from"], "relation": item["relation"], "claim": item["to"]}
        for item in (snapshot.get("relations") or [])
        if item["from"] in reason_ids and item["relation"] in ("supports", "opposes")
    ]
    taken_back: List[JsonObject] = [
        {
            "evidence": item["evidence"],
            "caveat": item["caveat"],
            "sequence": item["sequence"],
            "event": item["event"],
            **_agent_of(item),
        }
        for item in (snapshot.get("taken_back") or [])
        if (item["caveat"] == subject if res_kind == "caveat" else item["evidence"] in res_ids)
    ]
    reinstatements: List[JsonObject] = [
        {
            "evidence": item["evidence"],
            "occurrence": item["occurrence"],
            "because": item["because"],
            "sequence": item["sequence"],
            "event": item["event"],
            **_agent_of(item),
        }
        for item in (snapshot.get("reinstatements") or [])
        if item["occurrence"] in withdrawal_ids
    ]
    reason_for_reinstatements: List[JsonObject] = [
        {
            "evidence": item["evidence"],
            "occurrence": item["occurrence"],
            "because": item["because"],
            "sequence": item["sequence"],
            "event": item["event"],
            **_agent_of(item),
        }
        for item in (snapshot.get("reinstatements") or [])
        if item["because"] in reason_ids
    ]

    def withdrawn_via(found: JsonObject, provenance: Optional[JsonObject]) -> List[JsonObject]:
        ids = set((provenance or {}).get("evidence") or ()) if res_kind == "caveat" else set(found["via"])
        return [item for item in withdrawals if item["evidence"] in ids]

    decisions: List[JsonObject] = []
    for series in explain(snapshot)["decisions"]:
        for revision in series["revisions"]:
            perm = revision.get("permission")
            grant = perm["grant"] if perm is not None else None
            permitted = (
                res_kind == "evidence"
                and grant is not None
                and grant in res_ids
                and not via(revision["grounds"])
            )
            retained = res_kind == "caveat" and subject in (revision.get("retained") or ())
            kept = retained and subject not in (revision["grounds"].get("caveats") or ())
            if kept:
                found: Optional[JsonObject] = {"basis": "kept", "via": [subject]}
            elif retained:
                found = {"basis": "retained", "via": [subject]}
            elif permitted and grant is not None:
                found = {"basis": "permission", "via": [grant]}
            else:
                found = basis(revision["grounds"], "grounds", revision["lineage"])
            if found is not None:
                prov = revision["grounds"] if found["basis"] == "grounds" else revision["lineage"]
                decisions.append({
                    "id": revision["id"],
                    "value": revision["value"],
                    "status": revision["status"],
                    **found,
                    "withdrawn": withdrawn_via(found, prov),
                })

    source = _source_at(snapshot)
    changes: List[JsonObject] = []
    for entry in snapshot.get("decision_journal") or []:
        names = entry.get("caveats") if res_kind == "caveat" else entry.get("because")
        found_names = [name for name in (names or ()) if name in res_ids]
        if found_names:
            changes.append({
                "sequence": entry["sequence"],
                "event": entry["event"],
                **_agent_of(entry),
                "commitment": entry["commitment"],
                "change": entry["change"],
                "via": found_names,
                "withdrawn": withdrawn_via({"via": found_names}, {"evidence": entry["because"]}),
                "source_sha256": source(entry["sequence"]),
            })

    value_grounds = snapshot.get("value_grounds") or {}
    values: List[JsonObject] = []
    for name, val_obj in (snapshot.get("qualified_values") or {}).items():
        found = basis(value_grounds.get(name), "grounds", val_obj.get("provenance"))
        if found is not None:
            prov = value_grounds.get(name) if found["basis"] == "grounds" else val_obj.get("provenance")
            values.append({
                "name": name,
                "value": val_obj["value"],
                **found,
                "withdrawn": withdrawn_via(found, prov),
            })

    binding_explanations = snapshot.get("binding_explanations") or {}
    binding_qualifications = snapshot.get("binding_qualifications") or {}
    displayed: List[JsonObject] = []
    for target, properties in (snapshot.get("bindings") or {}).items():
        for prop, val in properties.items():
            cites_raw = (binding_explanations.get(target) or {}).get(prop)
            qual_raw = (binding_qualifications.get(target) or {}).get(prop)
            found = basis(cites_raw, "cites", qual_raw)
            if found is not None:
                prov = cites_raw if found["basis"] == "cites" else qual_raw
                displayed.append({
                    "name": f"{target}.{prop}",
                    "value": val,
                    **found,
                    "withdrawn": withdrawn_via(found, prov),
                })

    retired = [
        {"record": rec, "sequence": seq}
        for rec, seq in (snapshot.get("retired") or {}).items()
        if rec in res_ids
    ]
    required: List[Any] = [
        marker
        for marker in _departure_markers(snapshot)
        if (
            marker["history"] == departed_record["history"]
            and marker["from"] <= departed_record["number"] <= marker["through"]
            if departed_record is not None
            else (res_histories is not None and marker["history"] in res_histories)
        )
    ]
    if departed_record is not None:
        required.append(subject)
    query_names = set(res_ids)
    if departed_record is not None:
        query_names.add(subject)
    historical = archive_history(
        snapshot,
        archive_list,
        required,
        {"kind": res_kind, "names": query_names, "histories": res_histories},
    )

    out: JsonObject = {
        "schema": DEPENDENTS_SCHEMA,
        "subject": subject,
        "kind": res_kind,
        "sequence": snapshot["sequence"],
    }
    if departed_record is not None:
        out["departed"] = True
    if retired:
        out["retired"] = retired
    out["withdrawals"] = withdrawals
    out["reasonForWithdrawals"] = reason_for_withdrawals
    out["claims"] = claims
    if taken_back:
        out["taken_back"] = taken_back
    if reinstatements:
        out["reinstatements"] = reinstatements
    if reason_for_reinstatements:
        out["reasonForReinstatements"] = reason_for_reinstatements
    out["decisions"] = decisions
    out["changes"] = changes
    out["values"] = values
    out["displayed"] = displayed
    if historical is not None:
        out["archive"] = historical
    return out


def format_dependents(report: JsonObject, title: str = "the program", events: int = 0) -> str:
    """The dependents report as text for a person. ``title`` names the program."""

    def through(names: Sequence[str]) -> str:
        return f"caveat {_list_text(names)}" if report["kind"] == "caveat" else _list_text(names)

    label = {
        "retained": "retaining:",
        "kept": "carrying through its lineage:",
        "grounds": "based on",
        "cites": "cites",
        "permission": "permitted by",
        "lineage": "could have been influenced by",
        "may rest on": "may rest on",
    }
    lines = [
        f"What rests on {report['subject']} in {title} after {js_show(events)} "
        f"event{'' if events == 1 else 's'} (sequence {js_show(report['sequence'])})"
    ]

    def withdrawal_text(item: JsonObject) -> str:
        return (
            f"{item['evidence']} withdrawn at #{js_show(item['sequence'])} "
            f"during {item['event']}{_by(item)} because {item['because']}"
        )

    def section(heading: str, items: Sequence[JsonObject], render_line: Callable[[JsonObject], str]) -> None:
        lines.extend(["", heading])
        if not items:
            lines.append("  nothing")
        for item in items:
            lines.append(f"  {render_line(item)}")
            for withdrawal in item.get("withdrawn") or ():
                lines.append(f"    {withdrawal_text(withdrawal)}")

    if report.get("departed"):
        lines.extend([
            "",
            f"{report['subject']} has departed: complete archive provenance identifies exact membership; "
            "incomplete provenance is reported as may rest on. Archive consistency does not authenticate history.",
        ])
    if report.get("retired"):
        section("Retired", report["retired"], lambda item: f"{item['record']} retired at #{js_show(item['sequence'])}")
    if report.get("withdrawals"):
        section("Withdrawals", report["withdrawals"], withdrawal_text)
    if report.get("reasonForWithdrawals"):
        section("Withdrawals resting on this reason", report["reasonForWithdrawals"], withdrawal_text)
    if report.get("claims"):
        section("Claims", report["claims"], lambda item: f"{item['evidence']} {item['relation']} {item['claim']}")
    if report.get("taken_back"):
        section(
            "Taken back",
            report["taken_back"],
            lambda item: (
                f"{item['caveat']} from {item['evidence']} at "
                f"#{js_show(item['sequence'])} {item['event']}{_by(item)}"
            ),
        )

    def reinstatement_text(item: JsonObject) -> str:
        return (
            f"{item['occurrence']} reinstated at #{js_show(item['sequence'])} "
            f"during {item['event']}{_by(item)} because {item['because']}"
        )

    if report.get("reinstatements"):
        section("Reinstatements", report["reinstatements"], reinstatement_text)
    if report.get("reasonForReinstatements"):
        section("Reinstatements resting on this reason", report["reasonForReinstatements"], reinstatement_text)
    section(
        "Decisions",
        report["decisions"],
        lambda item: (
            f"{item['id']} = {js_show(item['value'])}  {item['status']}  {label[item['basis']]} "
            f"{_list_text(item['via']) if item['basis'] in ('retained', 'kept') else through(item['via'])}"
        ),
    )
    section(
        "Decision changes",
        report["changes"],
        lambda item: (
            f"#{js_show(item['sequence'])} {item['event']}{_by(item)}: {item['commitment']} {item['change']} "
            f"{'retaining:' if report['kind'] == 'caveat' and item['change'] == 'committed' else 'because'} "
            f"{through(item['via'])}"
            f"{'  (source not recorded)' if ('source_sha256' in item and item['source_sha256'] is None) else ''}"
        ),
    )
    section(
        "Values",
        report["values"],
        lambda item: f"{item['name']} = {js_show(item['value'])}  {label[item['basis']]} {through(item['via'])}",
    )
    section(
        "Displayed",
        report["displayed"],
        lambda item: f"{item['name']} = {js_show(item['value'])}  {label[item['basis']]} {through(item['via'])}",
    )
    _format_archive(lines, report.get("archive"))
    return "\n".join(lines)


def undo_list(snapshot: JsonObject) -> JsonObject:
    """Every decision revision in ``snapshot`` whose frozen grounds hold withdrawn evidence."""
    # A withdrawal whose occurrence was since reinstated says so
    # (spec/caveat-reinstatement-0.1.md): the record stays, and a host can tell
    # "still withdrawn" from "stood behind again".
    reinstated: Dict[str, JsonObject] = {}
    for item in snapshot.get("reinstatements") or []:
        prev = _reinstated_predecessor(item)
        if prev is not None:
            reinstated[prev] = {
                "occurrence": item["occurrence"],
                "because": item["because"],
                "sequence": item["sequence"],
                "event": item["event"],
            }
    withdrawals = [
        {
            "evidence": item["evidence"],
            "because": item["because"],
            "sequence": item["sequence"],
            "event": item["event"],
            **({"reinstated": reinstated[item["evidence"]]} if item["evidence"] in reinstated else {}),
        }
        for item in (snapshot.get("withdrawals") or [])
    ]
    decisions: List[JsonObject] = []
    for series in explain(snapshot)["decisions"]:
        for revision in series["revisions"]:
            if not revision["withdrawn"]:
                continue
            ev_set = {item["evidence"] for item in revision["withdrawn"]}
            entry: JsonObject = {
                "series": series["name"],
                "id": revision["id"],
                "value": revision["value"],
                "status": revision["status"],
            }
            if series.get("irreversible"):
                entry["irreversible"] = True
            if revision.get("outcome") is not None:
                entry["outcome"] = revision["outcome"]
            entry["withdrawn"] = [item for item in withdrawals if item["evidence"] in ev_set]
            decisions.append(entry)
    return {
        "schema": UNDO_SCHEMA,
        "sequence": snapshot["sequence"],
        "withdrawals": withdrawals,
        "decisions": decisions,
    }


def format_undo_list(report: JsonObject, title: str = "the program", events: int = 0) -> str:
    """The undo list as text for a person: in force first, then reopened, then superseded."""
    lines = [
        f"What rests on withdrawn evidence in {title} after {js_show(events)} "
        f"event{'' if events == 1 else 's'} (sequence {js_show(report['sequence'])})"
    ]

    # A reinstatement's reason can itself be withdrawn later; the text says so,
    # so "reinstated" is never read as "stands" when it no longer does.
    def reinstated_text(item: JsonObject) -> str:
        record = item.get("reinstated")
        if not record:
            return ""
        reason = next((entry for entry in report["withdrawals"] if entry["evidence"] == record["because"]), None)
        reason_part = f" ({record['because']} withdrawn at #{js_show(reason['sequence'])})" if reason else ""
        return (
            f"; reinstated as {record['occurrence']} at #{js_show(record['sequence'])} "
            f"during {record['event']} because {record['because']}{reason_part}"
        )

    def withdrawal_text(item: JsonObject) -> str:
        return (
            f"{item['evidence']} withdrawn at #{js_show(item['sequence'])} "
            f"during {item['event']} because {item['because']}{reinstated_text(item)}"
        )

    lines.extend(["", "Withdrawals"])
    if not report["withdrawals"]:
        lines.append("  nothing")
    for item in report["withdrawals"]:
        lines.append(f"  {withdrawal_text(item)}")

    for status, heading in (
        ("in force", "In force, not reopened"),
        ("reopened", "Reopened"),
        ("superseded", "Superseded"),
    ):
        items = [item for item in report["decisions"] if item["status"] == status]
        lines.extend(["", heading])
        if not items:
            lines.append("  nothing")
        for item in items:
            irrev = "  irreversible" if item.get("irreversible") else ""
            out = item.get("outcome")
            out_part = f"  outcome {js_show(out['value'])} at #{js_show(out['sequence'])}" if out is not None else ""
            lines.append(f"  {item['id']} = {js_show(item['value'])}{irrev}{out_part}")
            for withdrawal in item["withdrawn"]:
                lines.append(f"    rests on {withdrawal_text(withdrawal)}")
    return "\n".join(lines)
