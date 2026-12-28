"""Optional evidence-backed review. No image recognition or inferred approval."""

import argparse
import json
from pathlib import Path


def template():
    weights = {
        "silhouette": 20,
        "layout": 15,
        "materials": 15,
        "lighting": 15,
        "palette": 10,
        "detail": 10,
        "motion": 5,
        "clay_color": 5,
        "mobile": 5,
    }
    return {
        "goal": 90,
        "blockers": None,
        "criteria": {
            key: {"weight": value, "rating": None, "evidence": [], "note": ""}
            for key, value in weights.items()
        },
    }


def score(path):
    data = json.loads(path.read_text())
    goal = data["goal"]
    if type(goal) not in (int, float) or not 0 <= goal <= 100:
        raise ValueError("Goal must be in [0,100]")
    blockers = data["blockers"]
    if blockers is not None and (
        not isinstance(blockers, list)
        or not all(isinstance(x, str) and x.strip() for x in blockers)
    ):
        raise ValueError("Use null for unchecked blockers, otherwise a list of defects")
    total = earned = 0
    pending = []
    for name, row in data["criteria"].items():
        weight = row["weight"]
        rating = row["rating"]
        if type(weight) not in (int, float) or not 0 < weight <= 100:
            raise ValueError("Invalid weight: " + name)
        if rating == "na":
            if not row.get("note", "").strip():
                raise ValueError("Explain omission: " + name)
            continue
        total += weight
        if rating is None:
            pending.append(name)
            continue
        if type(rating) not in (int, float) or not 0 <= rating <= 100:
            raise ValueError("Rating must be in [0,100]: " + name)
        evidence = row.get("evidence")
        if (
            not isinstance(evidence, list)
            or not evidence
            or not row.get("note", "").strip()
        ):
            raise ValueError("Supply evidence paths and finding: " + name)
        for f in evidence:
            p = path.parent / f
            if not p.is_file() or not p.stat().st_size:
                raise ValueError("Missing evidence: " + f)
        earned += weight * rating
    if total == 0:
        raise ValueError("No applicable criteria")
    value = None if pending else earned / total
    status = (
        "blocked"
        if blockers
        else "pending"
        if blockers is None or pending
        else "meets_goal"
        if value >= goal
        else "revise"
    )
    return {
        "status": status,
        "weighted_score": round(value, 2) if value is not None else None,
        "goal": goal,
        "pending": pending,
        "blockers": blockers,
        "user_acceptance": "unconfirmed",
    }


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("file", type=Path)
    p.add_argument("--init", action="store_true")
    args = p.parse_args()
    if args.init:
        with args.file.open("x") as f:
            json.dump(template(), f, indent=2)
    result = score(args.file)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    if result["status"] in ("blocked", "revise"):
        raise SystemExit(1)
