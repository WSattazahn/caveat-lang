"""Unit tests for explain, dependents and undo_list (runnable without Node).

    python -m unittest discover -s python/tests -p 'test_explain.py' -v
"""

from __future__ import annotations

import copy
import unittest
from pathlib import Path
from typing import Any, Dict, List

import caveat_lang as caveat

FIXTURES = Path(__file__).resolve().parent / "fixtures"
ASSESSMENT = (FIXTURES / "assessment.cav").read_bytes().decode("utf-8")
AGENTS = (FIXTURES / "agents.cav").read_bytes().decode("utf-8")

WINDOWED_PROGRAM = """
claim ok;
evidence sensor from "sensor";
readings samples from sensor window 2;
decisions verdict limit 8;
journal window 1;

event sample v min 0 max 100;
event decide;

on sample sample samples = v supports ok;
on decide when committed(verdict) reopen verdict because latest(samples);
on decide commit verdict because enough using history_count(samples);
"""

LATER_CAVEATS_PROGRAM = """
claim ok;
evidence reading from "sensor";
caveat stale consequence material;
caveat rough consequence low;
decisions plan limit 4;

event observe;
event commit_plan;
event mark_stale;
event clear_stale;
event reopen_and_recommit;

on observe reveal reading supports ok;
on commit_plan commit plan because enough using qualified(1, reading);
on mark_stale qualify reading with stale;
on clear_stale unqualify reading with stale;
on reopen_and_recommit reopen plan because reading;
on reopen_and_recommit qualify reading with rough;
on reopen_and_recommit commit plan because enough using qualified(2, reading) retaining rough;
"""

THRESHOLDS_PROGRAM = """
claim ready;
evidence check_in from "sensor";
readings scores from check_in limit 4;
decisions launch limit 2;
threshold floor = 70;

event measure v min 0 max 100;
event approve;

on measure sample scores = v supports ready;
on approve when latest(scores) >= floor commit launch because enough using latest(scores);
on approve when latest(scores) < floor reject "below floor";
"""


class ExplainTests(unittest.TestCase):
    def test_explain_and_format_with_events_and_observed_by(self) -> None:
        events: List[Dict[str, Any]] = []
        with caveat.open(ASSESSMENT) as session:
            for name, payload in (
                ("assess", {}),
                ("observe", {"confidence": 85}),
                ("assess", {}),
                ("retract", {}),
            ):
                outcome = session.dispatch(name, payload)
                if isinstance(outcome, caveat.Accepted):
                    events.append({
                        "event": name,
                        "payload": payload,
                        "outcome": {"outcome": "accepted"},
                        "sequence": outcome.snapshot["sequence"],
                        "effects": outcome.snapshot["effects"],
                    })
                else:
                    events.append({
                        "event": name,
                        "payload": payload,
                        "outcome": {
                            "outcome": "rejected",
                            "origin": outcome.origin,
                            "code": outcome.code,
                            "message": outcome.message,
                        },
                    })
            snapshot = session.snapshot()

        report = caveat.explain(snapshot, events)
        self.assertEqual(report["schema"], caveat.EXPLAIN_SCHEMA)
        self.assertEqual(report["sequence"], 3)
        self.assertEqual(len(report["events"]), 4)
        self.assertNotIn("effects", report["events"][1])
        self.assertEqual(report["decisions"][0]["name"], "assessment")
        revision = report["decisions"][0]["revisions"][0]
        self.assertEqual(revision["id"], "assessment@1")
        self.assertEqual(revision["status"], "reopened")
        self.assertEqual(revision["observed_by"], [
            {"evidence": "observations@1", "sequence": 1, "event": "observe", "payload": {"confidence": 85}},
        ])
        self.assertEqual(len(revision["withdrawn"]), 1)
        self.assertEqual(revision["withdrawn"][0]["evidence"], "observations@1")

        text = caveat.format_explanation(report, "assessment")
        self.assertIn("assessment after 4 events (sequence 3)", text)
        self.assertIn("refused (policy): No observation to assess.", text)
        self.assertIn("observations@1: observed at #1 observe {\"confidence\":85}", text)
        self.assertIn("observations@1 has since been withdrawn at #3 because recheck", text)

    def test_explain_reports_agent_attribution(self) -> None:
        events: List[Dict[str, Any]] = []
        with caveat.open(AGENTS) as session:
            for name, payload, agent in (
                ("delegate", {}, "main"),
                ("sub_report", {"n": 3}, "sub"),
                ("note", {}, "reviewer"),
                ("main_return", {}, "main"),
            ):
                outcome = session.dispatch(name, payload, agent=agent)
                assert isinstance(outcome, caveat.Accepted)
                events.append({
                    "event": name,
                    "payload": payload,
                    "agent": agent,
                    "outcome": {"outcome": "accepted"},
                    "sequence": outcome.snapshot["sequence"],
                    "effects": outcome.snapshot["effects"],
                })
            snapshot = session.snapshot()

        report = caveat.explain(snapshot, events)
        text = caveat.format_explanation(report, "agents")
        self.assertIn("delegate by main", text)
        self.assertIn("sub_report by sub", text)
        self.assertIn("note by reviewer", text)

    def test_later_caveats_take_back_and_lineage_notes(self) -> None:
        with caveat.open(LATER_CAVEATS_PROGRAM) as session:
            session.dispatch("observe")
            session.dispatch("commit_plan")
            session.dispatch("mark_stale")
            snap_stale = session.snapshot()

            without_opts = caveat.explain(snap_stale)
            self.assertNotIn("qualified_since", without_opts["decisions"][0]["revisions"][0])
            self.assertNotIn("lineage_from", without_opts["decisions"][0]["revisions"][0])

            with_later = caveat.explain(snap_stale, later_caveats=True, lineage_notes=True)
            rev1 = with_later["decisions"][0]["revisions"][0]
            self.assertEqual(rev1["qualified_since"], [{"evidence": "reading", "caveats": ["stale"]}])
            self.assertEqual(rev1["lineage_from"], [])
            self.assertIn("reading now carries stale, absent from this record", caveat.format_explanation(with_later))

            session.dispatch("clear_stale")
            snap_cleared = session.snapshot()
            cleared_report = caveat.explain(snap_cleared, later_caveats=True)
            self.assertEqual(cleared_report["decisions"][0]["revisions"][0]["qualified_since"], [])
            self.assertIn("stale taken back at #4 clear_stale", caveat.format_explanation(cleared_report))

            dep_stale = caveat.dependents(snap_cleared, "stale")
            self.assertEqual(len(dep_stale.get("taken_back") or []), 1)
            self.assertIn("Taken back", caveat.format_dependents(dep_stale, "plan", 4))

            session.dispatch("reopen_and_recommit")
            snap_recommitted = session.snapshot()
            lineage_report = caveat.explain(snap_recommitted, lineage_notes=True)
            self.assertEqual(len(lineage_report["decisions"][0]["revisions"]), 2)

    def test_thresholds_appear_in_explanation(self) -> None:
        with caveat.open(THRESHOLDS_PROGRAM) as session:
            session.dispatch("measure", {"v": 85})
            session.dispatch("approve")
            snapshot = session.snapshot()
        report = caveat.explain(snapshot)
        rev = report["decisions"][0]["revisions"][0]
        self.assertEqual(rev["thresholds"], {"floor": 70.0})
        text = caveat.format_explanation(report, "launch")
        self.assertIn("thresholds: floor = 70", text)

    def test_archive_reconstruction_and_conflict_refusal(self) -> None:
        archive: List[Dict[str, Any]] = []
        with caveat.open(WINDOWED_PROGRAM) as session:
            for name, payload in (
                ("sample", {"v": 10}),
                ("decide", {}),
                ("sample", {"v": 20}),
                ("sample", {"v": 30}),
                ("decide", {}),
            ):
                session.dispatch(name, payload)
                archive.extend(session.drain_archive())
            snapshot = session.snapshot()

        without_archive = caveat.explain(snapshot)
        rev_without = without_archive["decisions"][0]["revisions"][0]
        self.assertEqual(rev_without["grounds"]["departed"][0]["archive_status"], "unavailable")

        with_archive = caveat.explain(snapshot, archive=archive)
        rev_with = with_archive["decisions"][0]["revisions"][0]
        self.assertEqual(rev_with["grounds"]["departed"][0]["archive_status"], "complete")
        self.assertEqual(rev_with["grounds"]["departed"][0]["records"], ["samples@1"])
        self.assertIn("archive membership reconstructed", caveat.format_explanation(with_archive))

        dep_with = caveat.dependents(snapshot, "samples@1", archive=archive)
        self.assertEqual(dep_with["schema"], caveat.DEPENDENTS_SCHEMA)
        self.assertTrue(dep_with.get("departed"))
        self.assertEqual(dep_with["decisions"][0]["basis"], "grounds")
        self.assertEqual(dep_with["decisions"][0]["via"], ["samples@1"])

        dep_without = caveat.dependents(snapshot, "samples@1")
        self.assertEqual(dep_without["decisions"][0]["basis"], "may rest on")

        tampered = copy.deepcopy(archive)
        for item in tampered:
            if item.get("record") == "samples@1":
                item["departed_at"] = 999
                break
        with_tampered = caveat.explain(snapshot, archive=tampered)
        self.assertEqual(with_tampered["decisions"][0]["revisions"][0]["grounds"]["departed"][0]["archive_status"],
                         "unavailable")

    def test_decision_series_windows_explain_and_archive(self) -> None:
        source = """
claim ok;
caveat late consequence low;
evidence ticket from "ticket";
evidence manager from "manager";
evidence provider from "provider";
readings tickets from ticket window 2;
readings approvals from manager window 2;
readings receipts from provider window 2;
decisions refund window 2;
decisions fixed limit 4;
journal window 4;
event step n min 1 max 100;
on step sample tickets = n * 10 supports ok;
on step sample approvals = n supports ok;
on step when committed(refund) and not reopened(refund) reopen refund because latest(tickets);
on step commit refund because enough using latest(tickets) permitted by latest(approvals) for n retaining late;
on step sample receipts = n;
on step resolve refund = n because latest(receipts) materialized late;
"""
        iface = caveat.interface(source)
        self.assertEqual(iface["decisions"], [
            {"name": "fixed", "limit": 4},
            {"name": "refund", "limit": 2, "window": True},
        ])

        held_source = source.replace("journal window 4;\n", "")
        with caveat.open(held_source) as held_session:
            for n in (1, 2, 3):
                held_session.dispatch("step", {"n": n})
            held_report = caveat.explain(held_session.snapshot())
        refund_held = next(item for item in held_report["decisions"] if item["name"] == "refund")
        self.assertTrue(refund_held["window"])
        self.assertEqual(refund_held["revisions"][0]["retired_at"], 3)
        self.assertNotIn("retired_at", refund_held["revisions"][1])
        fixed_held = next(item for item in held_report["decisions"] if item["name"] == "fixed")
        self.assertNotIn("window", fixed_held)
        held_text = caveat.format_explanation(held_report, "refund")
        self.assertIn("refund: 3 held (window 2)", held_text)
        self.assertIn("refund@1 = 10  superseded  retired at #3", held_text)

        archive: List[Dict[str, Any]] = []
        with caveat.open(source) as session:
            for n in (1, 2, 3, 4, 5):
                session.dispatch("step", {"n": n})
                archive.extend(session.drain_archive())
            snapshot = session.snapshot()

        report = caveat.explain(snapshot, archive=archive)
        row = next(item for item in report["archive"]["records"] if item["record"] == "refund@1")
        self.assertEqual(row["status"], "complete")
        self.assertEqual(row["entry"]["decision"]["basis"]["value"], 10)
        text = caveat.format_explanation(report, "refund")
        self.assertIn("archived decision = 10 (#1 step); based on tickets@1", text)
        self.assertIn("permitted by approvals@1 for 1", text)
        self.assertIn("outcome = 1 because receipts@1 (#1 step); materialized: late", text)

        dep = caveat.dependents(snapshot, "tickets@1", archive=archive)
        self.assertTrue(dep.get("departed"))
        dep_row = next(item for item in dep["archive"]["records"] if item["record"] == "refund@1")
        self.assertEqual(dep_row["status"], "complete")

        tampered = copy.deepcopy(archive)
        for item in tampered:
            if item.get("record") == "refund@1" and item.get("kind") != "provenance":
                item["decision"]["reason"] = "forged"
                break
        bad = caveat.explain(snapshot, archive=tampered)
        bad_row = next(item for item in bad["archive"]["records"] if item["record"] == "refund@1")
        self.assertEqual(bad_row["status"], "unavailable")
        self.assertNotIn("entry", bad_row)

    def test_reinstatement_explain_dependents_and_archive(self) -> None:
        source = """
claim harm;
caveat concern consequence material;
evidence p14 from "P14 cohort: liver injury HR 1.9";
evidence corvane_finding from "the journal: Corvane data not to be relied on";
evidence corvane_audit from "audit: the 2019-2021 Corvane extract is sound";
decisions liver_signal limit 8;
event read;
event finding;
event worry;
event audit;
event decide;
on read reveal p14 supports harm;
on finding reveal corvane_finding;
on finding withdraw p14 because corvane_finding;
on worry qualify p14 with concern;
on audit reveal corvane_audit;
on audit reinstate p14 because corvane_audit;
on audit when committed(liver_signal) and not reopened(liver_signal)
    and in_basis(liver_signal, occurrence(p14, 1))
    reopen liver_signal because corvane_audit;
on decide commit liver_signal because enough
    using if(withdrawn(p14), qualified(0, p14), qualified(1, p14));
"""
        events: List[Dict[str, Any]] = []
        with caveat.open(source) as session:
            for name in ("read", "worry", "finding", "decide", "audit", "decide"):
                outcome = session.dispatch(name)
                self.assertIsInstance(outcome, caveat.Accepted)
                events.append({
                    "event": name,
                    "payload": {},
                    "outcome": {"outcome": "accepted"},
                    "sequence": outcome.snapshot["sequence"],
                    "effects": outcome.snapshot["effects"],
                })
            snapshot = session.snapshot()

        report = caveat.explain(snapshot, events)
        p14 = next(item for item in report["evidence"] if item["id"] == "p14")
        p14_2 = next(item for item in report["evidence"] if item["id"] == "p14@2")
        self.assertEqual(p14["reinstated_as"], "p14@2")
        self.assertNotIn("reinstated", p14)
        self.assertEqual(p14_2["reinstated"], {"because": "corvane_audit", "sequence": 5, "event": "audit"})
        self.assertNotIn("reinstated_as", p14_2)

        text = caveat.format_explanation(report, "p14")
        self.assertIn("  p14 supports harm  caveats: concern, withdrawn  withdrawn at #3 because corvane_finding", text)
        self.assertIn("  p14@2 supports harm  caveats: concern  reinstated at #5 because corvane_audit", text)

        dep_p14 = caveat.dependents(snapshot, "p14")
        self.assertEqual(len(dep_p14["reinstatements"]), 1)
        self.assertNotIn("reasonForReinstatements", dep_p14)
        self.assertIn("p14@2 reinstated at #5 during audit because corvane_audit", caveat.format_dependents(dep_p14, "p14", 6))

        dep_audit = caveat.dependents(snapshot, "corvane_audit")
        self.assertEqual(len(dep_audit["reasonForReinstatements"]), 1)
        self.assertIn("Reinstatements resting on this reason", caveat.format_dependents(dep_audit, "p14", 6))

        # Windowed reinstatement departure + archive tampering check.
        win_source = """
claim ok;
evidence p from "p";
renewable p window 2;
evidence w from "w";
evidence a from "a";
state v = 0;
event init;
event cycle;
event clear;
on init reveal p supports ok;
on init reveal w;
on init reveal a;
on cycle withdraw p because w;
on cycle reinstate p because a;
on cycle set v = qualified(1, p);
on clear set v = 0;
"""
        archive: List[Dict[str, Any]] = []
        with caveat.open(win_source) as win_session:
            win_session.dispatch("init")
            for _ in range(4):
                win_session.dispatch("cycle")
                archive.extend(win_session.drain_archive())
            win_session.dispatch("clear")
            archive.extend(win_session.drain_archive())
            win_snap = win_session.snapshot()

        win_rep = caveat.explain(win_snap, archive=archive)
        row = next(item for item in win_rep["archive"]["records"] if item["record"] == "p@2")
        self.assertEqual(row["status"], "complete")
        self.assertIn("reinstated at #2 because a during cycle", caveat.format_explanation(win_rep, "win"))

        tampered_win = copy.deepcopy(archive)
        for item in tampered_win:
            if item.get("record") == "p@2" and item.get("kind") != "provenance":
                item["reinstatement"]["occurrence"] = "p@99"
                break
        bad_win = caveat.explain(win_snap, archive=tampered_win)
        bad_win_row = next(item for item in bad_win["archive"]["records"] if item["record"] == "p@2")
        self.assertEqual(bad_win_row["status"], "unavailable")
        self.assertNotIn("entry", bad_win_row)


class DependentsAndUndoTests(unittest.TestCase):
    def test_dependents_and_undo_list_on_withdrawal(self) -> None:
        with caveat.open(ASSESSMENT) as session:
            session.dispatch("observe", {"confidence": 85})
            session.dispatch("assess")
            session.dispatch("retract")
            snapshot = session.snapshot()

        dep = caveat.dependents(snapshot, "observations")
        self.assertEqual(dep["schema"], caveat.DEPENDENTS_SCHEMA)
        self.assertEqual(dep["subject"], "observations")
        self.assertEqual(dep["kind"], "evidence")
        self.assertEqual(len(dep["withdrawals"]), 1)
        self.assertEqual(dep["decisions"][0]["id"], "assessment@1")
        self.assertEqual(dep["decisions"][0]["basis"], "grounds")
        text = caveat.format_dependents(dep, "assessment", 3)
        self.assertIn("What rests on observations in assessment after 3 events (sequence 3)", text)
        self.assertIn("observations@1 withdrawn at #3 during retract because recheck", text)

        dep_reason = caveat.dependents(snapshot, "recheck")
        self.assertEqual(len(dep_reason["reasonForWithdrawals"]), 1)
        self.assertIn("Withdrawals resting on this reason", caveat.format_dependents(dep_reason, "assessment", 3))

        with self.assertRaises(KeyError):
            caveat.dependents(snapshot, "no_such_symbol")

        undo = caveat.undo_list(snapshot)
        self.assertEqual(undo["schema"], caveat.UNDO_SCHEMA)
        self.assertEqual(len(undo["withdrawals"]), 1)
        self.assertEqual(len(undo["decisions"]), 1)
        self.assertEqual(undo["decisions"][0]["id"], "assessment@1")
        self.assertEqual(undo["decisions"][0]["status"], "reopened")
        undo_text = caveat.format_undo_list(undo, "assessment", 3)
        self.assertIn("What rests on withdrawn evidence in assessment after 3 events (sequence 3)", undo_text)
        self.assertIn("Reopened", undo_text)
        self.assertIn("rests on observations@1 withdrawn at #3 during retract because recheck", undo_text)

    def test_undo_list_names_a_reinstatement(self) -> None:
        """A withdrawal later cleared stays listed and names its reinstatement (Reinstatement 0.1)."""
        museum = """claim fit;
caveat low_light consequence material;
evidence inspection from "condition report";
evidence mismatch from "possible case number mismatch";
evidence audit from "archive confirms the case number";
evidence audit_error from "the archive checked the wrong shelf";
decisions display limit 4;
event inspect; event question; event confirm; event reapprove; event doubt_audit;
on inspect reveal inspection supports fit;
on inspect qualify inspection with low_light;
on inspect commit display because enough using qualified(1, inspection);
on question reveal mismatch;
on question withdraw inspection because mismatch;
on question reopen display because mismatch;
on confirm reveal audit;
on confirm reinstate inspection because audit;
on reapprove when reinstated(inspection)
    commit display because enough using qualified(1, inspection);
on doubt_audit reveal audit_error;
on doubt_audit withdraw audit because audit_error;
"""
        cleared = {"occurrence": "inspection@2", "because": "audit", "sequence": 3, "event": "confirm"}
        withdrawal = {"evidence": "inspection", "because": "mismatch", "sequence": 2, "event": "question"}
        with caveat.open(museum) as session:
            for name in ("inspect", "question"):
                session.dispatch(name)
            self.assertEqual(caveat.undo_list(session.snapshot())["withdrawals"], [withdrawal])
            for name in ("confirm", "reapprove"):
                session.dispatch(name)
            undo = caveat.undo_list(session.snapshot())
            session.dispatch("doubt_audit")
            doubted = caveat.undo_list(session.snapshot())

        self.assertEqual(undo["withdrawals"], [{**withdrawal, "reinstated": cleared}])
        self.assertEqual([(item["id"], item["status"]) for item in undo["decisions"]], [("display@1", "superseded")])
        self.assertEqual(undo["decisions"][0]["withdrawn"][0]["reinstated"], cleared)
        line = (
            "inspection withdrawn at #2 during question because mismatch; "
            "reinstated as inspection@2 at #3 during confirm because audit"
        )
        text = caveat.format_undo_list(undo, "display.cav", 4)
        self.assertIn(f"\n  {line}\n", text)
        self.assertTrue(text.endswith(f"\n    rests on {line}"), text)

        self.assertEqual([item["evidence"] for item in doubted["withdrawals"]], ["inspection", "audit"])
        self.assertEqual(doubted["withdrawals"][0]["reinstated"], cleared)
        self.assertNotIn("reinstated", doubted["withdrawals"][1])
        self.assertEqual(
            [(item["id"], item["status"]) for item in doubted["decisions"]],
            [("display@1", "superseded"), ("display@2", "in force")],
        )
        self.assertIn(
            "reinstated as inspection@2 at #3 during confirm because audit (audit withdrawn at #5)",
            caveat.format_undo_list(doubted),
        )


if __name__ == "__main__":
    unittest.main()
