#!/usr/bin/env python3
"""Process one independent photo-finish heat per line of JSON."""

from __future__ import annotations

import json
import sys
from dataclasses import dataclass


@dataclass
class Reading:
    winner: str
    tag: str
    live: bool = True


class Heat:
    def __init__(self) -> None:
        self.readings: dict[str, Reading] = {}
        self.published: Reading | None = None
        self.revision = 0

    def apply(self, event: str) -> str:
        if event in ("clock_jade", "clock_ember", "photo_jade", "photo_ember"):
            source, winner = event.split("_")
            if source in self.readings:
                return "duplicate"
            self.readings[source] = Reading(winner, source)

        elif event in ("void_clock", "void_photo"):
            reading = self.readings.get(event[5:])
            if reading is None or not reading.live:
                return "not_live"
            reading.live = False

        elif event == "restore_photo":
            photo = self.readings.get("photo")
            if photo is None or photo.live:
                return "not_withdrawn"
            if photo.tag != "photo":
                return "audit_used"
            # The published result still refers to the withdrawn original.
            self.readings["photo"] = Reading(photo.winner, "photo@2")

        elif event == "publish":
            if self.published and self.published.live:
                return "already_official"
            for source in ("photo", "clock"):
                reading = self.readings.get(source)
                if reading and reading.live:
                    self.published = reading
                    self.revision += 1
                    break
            else:
                return "no_evidence"

        else:
            raise ValueError(f"Unknown event {event}")

        return "ok"

    def view(self, result: str) -> dict:
        basis = self.published
        status = "pending"
        grounds = []
        if basis:
            status = "official" if basis.live else "review"
            if basis.tag == "photo@2":
                grounds.append("audit")
            grounds.append(basis.tag)
        return {
            "result": result,
            "status": status,
            "winner": basis.winner if basis else None,
            "revision": self.revision,
            "points": 10 if status == "official" else 0,
            "grounds": grounds,
        }


def run(events: list[str]) -> list[dict]:
    heat = Heat()
    views = [heat.view("start")]
    for event in events:
        result = heat.apply(event)
        views.append(heat.view(result))
    return views


if __name__ == "__main__":
    sys.stdin.reconfigure(encoding="utf-8", newline=None)
    sys.stdout.reconfigure(encoding="utf-8", newline="\n")
    for line in sys.stdin:
        if line.strip():
            # Each step is an object such as {"event": "publish"}.
            steps = json.loads(line)["events"]
            views = run([step["event"] for step in steps])
            print(json.dumps(views, separators=(",", ":")), flush=True)
