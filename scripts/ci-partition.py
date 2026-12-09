#!/usr/bin/env -S uv run --quiet --with ortools --python 3.12
"""Propose a CI job partition from measured entry durations with CP-SAT.

Each CI group is a bin-packing problem: an entry has a measured duration, a job
runs at most `slots` entries at a time on one runner, and every job should
finish inside the budget. For each job count from the budget's lower bound to
`maxJobs`, the solver finds the assignment with the lowest makespan, so the
trade-off between runners and job time is visible. `scripts/ci-tests.mjs`
then runs the entries of each job in listed order, longest first, so the script
also simulates that list schedule and flags the jobs it predicts over budget.

Usage, from the repository root:

    uv run --quiet --with ortools --python 3.12 scripts/ci-partition.py
    uv run --quiet --with ortools --python 3.12 scripts/ci-partition.py --group collections --jobs 7

The measurements live in `scripts/ci-partition.json`:

    {
      "<group>": {
        "slots": 4,            // entries that run at once in one job
        "overhead": 150,       // seconds of setup and build per job
        "budget": 540,         // seconds a job may take, overhead included
        "maxJobs": 8,          // the most jobs to solve for
        "entries": [
          { "name": "pkg(query)", "seconds": 467, "typecheck": "query" },
          { "name": "pkg(powersync, batchDecode)", "seconds": 1302,
            "parts": { "fixed": 320, "random": 330, "other": 650 } }
        ]
      }
    }

`seconds` is the entry's time on CI beside its neighbours. `heavy` marks an
entry that slows its neighbours (the native PowerSync processes), and the
group's `maxHeavyPerJob` caps how many share a job. `typecheck` names
the package whose Vitest typecheck the entry runs: two such entries of one
package cannot share a job. `parts` gives the measured or estimated seconds of
the entry's fixed, random and other parts; the solver may run the whole entry
or all three parts, never both. `--no-split` forbids the parts.

A job's time is approximated as `max(sum / slots, longest entry)`. The solver
minimises the largest of these, then balances the other jobs' loads. The exact
`slots`-machine schedule can be longer, so the list simulation below is the
number to compare with CI.
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path

from ortools.sat.python import cp_model


def expand(entries: list[dict], split: bool) -> list[dict]:
    """Rows the solver assigns: whole entries, plus the parts of split-able ones."""
    rows = []
    for index, entry in enumerate(entries):
        rows.append({**entry, "group": index, "part": None})
        if split and entry.get("parts"):
            for part, seconds in entry["parts"].items():
                rows.append(
                    {
                        "name": f"{entry['name']} {part}",
                        "seconds": seconds,
                        "heavy": entry.get("heavy", False),
                        "group": index,
                        "part": part,
                    }
                )
    return rows


def solve(
    group: str, spec: dict, split: bool, jobs_count: int, time_limit: float
) -> list[list[dict]]:
    """The lowest-makespan assignment of the group's entries to `jobs_count` jobs."""
    rows = expand(spec["entries"], split)
    slots = spec["slots"]
    max_jobs = jobs_count
    model = cp_model.CpModel()
    used = [model.NewBoolVar(f"used{k}") for k in range(max_jobs)]
    assign = [
        [model.NewBoolVar(f"x{r}_{k}") for k in range(max_jobs)] for r in range(len(rows))
    ]
    # A whole entry runs once, or each of its parts runs once.
    by_group: dict[int, list[int]] = {}
    for r, row in enumerate(rows):
        by_group.setdefault(row["group"], []).append(r)
    for members in by_group.values():
        whole = [r for r in members if rows[r]["part"] is None]
        parts = [r for r in members if rows[r]["part"] is not None]
        runs_whole = model.NewBoolVar(f"whole{whole[0]}")
        model.Add(sum(assign[whole[0]]) == runs_whole)
        for r in parts:
            model.Add(sum(assign[r]) == 1 - runs_whole)
        if not parts:
            model.Add(runs_whole == 1)
    horizon = sum(int(row["seconds"]) for row in rows)
    # The makespan bounds every job's load per slot and its longest entry.
    # One long entry can fix it, so the balance variable then spreads the
    # remaining load evenly across the other jobs.
    makespan = model.NewIntVar(0, horizon, "makespan")
    balance = model.NewIntVar(0, horizon, "balance")
    for k in range(max_jobs):
        load = sum(int(row["seconds"]) * assign[r][k] for r, row in enumerate(rows))
        model.Add(load <= makespan * slots)
        model.Add(load <= balance * slots)
        for r, row in enumerate(rows):
            model.Add(assign[r][k] <= used[k])
            model.Add(int(row["seconds"]) * assign[r][k] <= makespan)
        # Heavy entries slow each other down when packed together: the native
        # PowerSync processes ran up to twice as long in a job of four of
        # them. A group may cap how many share a job.
        if "maxHeavyPerJob" in spec:
            model.Add(
                sum(assign[r][k] for r, row in enumerate(rows) if row.get("heavy"))
                <= spec["maxHeavyPerJob"]
            )
        # Concurrent typecheck processes of one package overwrite one tsconfig.
        owners = {row["typecheck"] for row in rows if row.get("typecheck")}
        for owner in owners:
            model.Add(
                sum(assign[r][k] for r, row in enumerate(rows) if row.get("typecheck") == owner)
                <= 1
            )
        if k > 0:
            model.Add(used[k] <= used[k - 1])
    model.Add(sum(used) == jobs_count)
    model.Minimize(makespan * 1000 + balance)
    solver = cp_model.CpSolver()
    solver.parameters.max_time_in_seconds = time_limit
    solver.parameters.num_workers = 8
    status = solver.Solve(model)
    if status not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        sys.exit(f"{group}: no assignment to {jobs_count} jobs found")
    jobs = []
    for k in range(max_jobs):
        if solver.Value(used[k]):
            jobs.append([rows[r] for r in range(len(rows)) if solver.Value(assign[r][k])])
    print(
        f"\n{group} with {jobs_count} jobs: {solver.StatusName(status)}, "
        f"makespan {solver.Value(makespan)}s of tests "
        f"({(solver.Value(makespan) + spec['overhead']) / 60:.1f} min with overhead), "
        f"other jobs balanced to {solver.Value(balance)}s"
    )
    return jobs


def list_schedule(entries: list[dict], slots: int) -> int:
    """Seconds of ci-tests.mjs's list schedule: longest first, `slots` at a time."""
    free = [0] * slots
    for entry in sorted(entries, key=lambda e: -e["seconds"]):
        slot = min(range(slots), key=lambda s: free[s])
        free[slot] += entry["seconds"]
    return max(free)


def report(group: str, spec: dict, jobs: list[list[dict]]) -> None:
    for index, entries in enumerate(sorted(jobs, key=lambda j: -sum(e["seconds"] for e in j)), 1):
        tests = list_schedule(entries, spec["slots"])
        total = tests + spec["overhead"]
        flag = "" if total <= spec["budget"] else "  OVER BUDGET"
        print(f"\n  {group}-{index}: predicted {total / 60:.1f} min ({tests}s tests + {spec['overhead']}s overhead){flag}")
        for entry in sorted(entries, key=lambda e: -e["seconds"]):
            print(f"    {entry['seconds']:5d}  {entry['name']}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("measurements", nargs="?", default=Path(__file__).with_suffix(".json"), type=Path)
    parser.add_argument("--group", help="solve one group only")
    parser.add_argument("--no-split", action="store_true", help="run every entry whole")
    parser.add_argument("--jobs", type=int, help="solve for this many jobs only")
    parser.add_argument("--time-limit", type=float, default=60, help="solver seconds per group")
    args = parser.parse_args()
    data = json.loads(args.measurements.read_text())
    for group, spec in data.items():
        if args.group and group != args.group:
            continue
        total = sum(e["seconds"] for e in spec["entries"])
        bound = math.ceil(total / spec["slots"] / (spec["budget"] - spec["overhead"]))
        print(
            f"\n== {group}: {len(spec['entries'])} entries, {total}s of tests, "
            f"{spec['slots']} at a time, budget {spec['budget']}s, "
            f"at least {bound} jobs"
        )
        counts = [args.jobs] if args.jobs else range(bound, spec["maxJobs"] + 1)
        for count in counts:
            jobs = solve(group, spec, not args.no_split, count, args.time_limit)
            report(group, spec, jobs)


if __name__ == "__main__":
    main()
