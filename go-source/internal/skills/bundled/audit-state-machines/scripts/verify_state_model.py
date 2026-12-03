#!/usr/bin/env python3
"""
verify_state_model.py — Exhaustive finite-state model checker & TLC runner.

Supports two verification backends:
1. TLA+ / TLC (`--tlc <Spec.tla> --cfg <Spec.cfg>`): Runs `tlc` or `java -jar tla2tools.jar`
   when a Java runtime and TLC are available on the host.
2. Pure-Python Explicit-State BFS Checker (`--py-model <model.py>`): Zero-dependency
    breadth-first state-space explorer that checks invariants, deadlocks, and action
    coverage, and records shortest counterexample traces. It does not check temporal
    properties or fairness.

Python model contract (`model.py`):
 - `init_states() -> Iterable[State]` returning finitely many initial states
 - `actions(state) -> list[tuple[str, Any]]` returning `(action_name, next_state)` transitions
 - `invariants() -> dict[str, Callable[[Any], bool]]` mapping invariant name -> predicate
 - Optional `is_terminal(state) -> bool` returning True for valid end states (suppresses deadlock)
 - Optional `ALL_ACTION_NAMES: list[str]` to detect dead/unreachable transition branches

States are acyclic values built from None, bool, int, finite float, str, dict,
list, tuple (including NamedTuple), set, or frozenset. Model functions must be
deterministic and must not mutate any state once yielded to the checker.
Only load trusted models: importing a Python module runs its top-level code.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import math
import os
import re
import shutil
import subprocess
import sys
from collections import deque
from pathlib import Path
from typing import Any


def is_named_tuple(value: Any) -> bool:
    return isinstance(value, tuple) and isinstance(getattr(type(value), "_fields", None), tuple)


def state_key(value: Any) -> Any:
    """Deduplicate by value and type, including nested values."""
    kind = type(value)
    if value is None or kind in (bool, int, str):
        return kind, value
    if kind is float and math.isfinite(value):
        return kind, value.hex()
    if kind is dict:
        return kind, frozenset((state_key(k), state_key(v)) for k, v in value.items())
    if kind in (set, frozenset):
        return kind, frozenset(map(state_key, value))
    if kind in (list, tuple) or is_named_tuple(value):
        return kind, tuple(map(state_key, value))
    raise TypeError(f"Unsupported state value: {kind.__name__} (floats must be finite)")


def encode_state(value: Any) -> Any:
    """Preserve state structure in JSON, tagging values with no native representation."""
    kind = type(value)
    if kind is dict:
        if "$type" not in value and all(type(k) is str for k in value):
            return {k: encode_state(value[k]) for k in sorted(value)}
        items = [[encode_state(k), encode_state(v)] for k, v in value.items()]
        return {"$type": "dict", "items": sorted(items, key=json.dumps)}
    if kind in (set, frozenset):
        return {"$type": kind.__name__, "items": sorted(map(encode_state, value), key=json.dumps)}
    if is_named_tuple(value):
        return {
            "$type": "namedtuple",
            "name": kind.__qualname__,
            "fields": {name: encode_state(item) for name, item in zip(value._fields, value)},
        }
    if kind is tuple:
        return {"$type": "tuple", "items": list(map(encode_state, value))}
    if kind is list:
        return list(map(encode_state, value))
    return value


def reconstruct_trace(
    parents: dict[Any, tuple[Any, str] | None], target_key: Any, raw_states: dict[Any, Any]
) -> list[dict[str, Any]]:
    steps: list[dict[str, Any]] = []
    cur = target_key
    while True:
        parent = parents[cur]
        action = "Init" if parent is None else parent[1]
        steps.append({"action": action, "state": encode_state(raw_states[cur])})
        if parent is None:
            break
        cur = parent[0]
    steps.reverse()
    return steps


def run_python_bfs(model_path: Path, max_states: int) -> dict[str, Any]:
    spec = importlib.util.spec_from_file_location("state_model", model_path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Could not load Python model from {model_path}")
    mod = importlib.util.module_from_spec(spec)
    sys.modules["state_model"] = mod
    spec.loader.exec_module(mod)

    invs: dict[str, Any] = dict(mod.invariants())
    is_terminal = getattr(mod, "is_terminal", lambda _s: False)
    declared_actions = set(getattr(mod, "ALL_ACTION_NAMES", []))

    raw_states: dict[Any, Any] = {}
    parents: dict[Any, tuple[Any, str] | None] = {}
    queue: deque[Any] = deque()

    fired_actions: set[str] = set()
    transition_count = 0
    violations: list[dict[str, Any]] = []
    deadlocks: list[dict[str, Any]] = []
    recorded_invs: set[str] = set()

    def admit(state: Any, parent: tuple[Any, str] | None) -> bool:
        key = state_key(state)
        if key in parents:
            return True
        if len(parents) == max_states:
            return False
        raw_states[key] = state
        parents[key] = parent
        queue.append(key)
        return True

    initial_states_truncated = False
    for state in mod.init_states():
        if not admit(state, None):
            initial_states_truncated = True
            break
    initial_states = len(parents)
    if initial_states == 0:
        return {
            "backend": "python-bfs",
            "model": str(model_path),
            "status": "ERROR",
            "reason": "init_states() returned no states.",
            "initial_states": 0,
        }

    truncated = initial_states_truncated
    while queue:
        cur_key = queue.popleft()
        cur_state = raw_states[cur_key]

        for inv_name, pred in invs.items():
            if inv_name in recorded_invs:
                continue
            ok = bool(pred(cur_state))
            if not ok:
                recorded_invs.add(inv_name)
                violations.append(
                    {
                        "type": "invariant_violation",
                        "invariant": inv_name,
                        "trace": reconstruct_trace(parents, cur_key, raw_states),
                    }
                )

        next_transitions = list(mod.actions(cur_state))
        if not next_transitions and not is_terminal(cur_state) and not deadlocks:
            deadlocks.append(
                {
                    "type": "deadlock",
                    "trace": reconstruct_trace(parents, cur_key, raw_states),
                }
            )

        for act_name, nxt_state in next_transitions:
            transition_count += 1
            fired_actions.add(act_name)
            if not admit(nxt_state, (cur_key, act_name)):
                truncated = True

    unfired = sorted(declared_actions - fired_actions) if declared_actions else []
    status = "PASS" if (not violations and not deadlocks and not truncated) else "FAIL"
    if truncated and not violations and not deadlocks:
        status = "BOUND_REACHED"

    return {
        "backend": "python-bfs",
        "model": str(model_path),
        "status": status,
        "initial_states": initial_states,
        "initial_states_truncated": initial_states_truncated,
        "distinct_states": len(parents),
        "transitions_explored": transition_count,
        "invariants_checked": list(invs.keys()),
        "fired_actions": sorted(fired_actions),
        "unfired_declared_actions": unfired,
        "violations": violations,
        "deadlocks": deadlocks,
        "max_states_bound": max_states,
        "truncated": truncated,
    }


def run_tlc(tla_path: Path, cfg_path: Path, jar_path: Path | None) -> dict[str, Any]:
    for path in (tla_path, cfg_path):
        if not path.is_file():
            raise FileNotFoundError(f"Model or configuration file not found: {path}")
    tlc_bin = shutil.which("tlc")
    if tlc_bin:
        cmd = [tlc_bin]
    else:
        java = shutil.which("java")
        if not (
            jar_path and jar_path.is_file() and java
            and subprocess.run([java, "-version"], capture_output=True).returncode == 0
        ):
            return {
                "backend": "tlc",
                "status": "UNAVAILABLE",
                "reason": "Neither `tlc` nor a working Java runtime with `tla2tools.jar` was found.",
            }
        cmd = [java, "-XX:+UseParallelGC", "-jar", str(jar_path.resolve())]
    cmd += ["-config", str(cfg_path), tla_path.name]

    proc = subprocess.run(
        cmd,
        cwd=str(tla_path.parent),
        capture_output=True,
        text=True,
    )
    # TLC's ExitStatus class reserves 10–14 for model violations.
    if proc.returncode == 0:
        status = "PASS"
    elif proc.returncode in range(10, 15):
        status = "FAIL"
    else:
        status = "ERROR"
    result = {
        "backend": "tlc",
        "command": cmd,
        "cwd": str(tla_path.parent),
        "returncode": proc.returncode,
        "status": status,
        "stdout": proc.stdout,
        "stderr": proc.stderr,
    }
    count = re.search(
        r"^Finished computing initial states: ([\d,]+) "
        r"(?:distinct states? generated|states? generated, with ([\d,]+) of them distinct)",
        proc.stdout,
        re.MULTILINE,
    )
    if count:
        result["initial_states"] = int((count[2] or count[1]).replace(",", ""))
    if status == "PASS" and not result.get("initial_states"):
        result["status"] = "ERROR"
        result["reason"] = (
            "TLC found no initial states." if count
            else "TLC exited successfully without reporting a distinct initial-state count."
        )
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description="Verify finite-state models via TLC or Python BFS.")
    parser.add_argument("--py-model", type=Path, help="Path to Python explicit-state model file")
    parser.add_argument("--max-states", type=int, default=100_000, help="State bound for Python BFS")
    parser.add_argument("--tlc", type=Path, help="Path to .tla module")
    parser.add_argument("--cfg", type=Path, help="Path to .cfg TLC configuration")
    parser.add_argument(
        "--tla-jar",
        type=Path,
        default=Path(os.environ.get("TLA2TOOLS_JAR", "tla2tools.jar")),
        help="Path to tla2tools.jar if `tlc` binary is not on PATH",
    )
    parser.add_argument("--json-out", type=Path, help="Optional path to save JSON result")
    args = parser.parse_args()
    if args.max_states < 1:
        parser.error("--max-states must be positive.")
    if args.cfg and not args.tlc:
        parser.error("--cfg requires --tlc.")

    results: dict[str, Any] = {}
    if args.tlc:
        cfg = args.cfg or args.tlc.with_suffix(".cfg")
        try:
            results["tlc"] = run_tlc(args.tlc.resolve(), cfg.resolve(), args.tla_jar)
        except OSError as exc:
            results["tlc"] = {"backend": "tlc", "status": "ERROR", "reason": str(exc)}
    if args.py_model:
        try:
            results["python_bfs"] = run_python_bfs(args.py_model.resolve(), args.max_states)
        except Exception as exc:
            results["python_bfs"] = {
                "backend": "python-bfs",
                "model": str(args.py_model.resolve()),
                "status": "ERROR",
                "reason": f"{type(exc).__name__}: {exc}",
            }

    if not results:
        parser.error("Provide at least one of `--py-model` or `--tlc`.")

    payload = json.dumps(results, indent=2, allow_nan=False)
    if args.json_out:
        args.json_out.parent.mkdir(parents=True, exist_ok=True)
        args.json_out.write_text(payload + "\n", encoding="utf-8")
    print(payload)

    statuses = {res["status"] for res in results.values()}
    if "FAIL" in statuses:
        return 1
    if statuses == {"PASS"} or statuses == {"PASS", "UNAVAILABLE"}:
        return 0
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
