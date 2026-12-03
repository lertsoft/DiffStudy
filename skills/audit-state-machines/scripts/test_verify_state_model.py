import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import verify_state_model as checker


class CheckerTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.spec = self.root / "Sample.tla"
        self.cfg = self.root / "configs" / "Sample.cfg"
        self.cfg.parent.mkdir()
        self.spec.touch()
        self.cfg.touch()

    def model(self, source):
        path = self.root / "model.py"
        path.write_text(source, encoding="utf-8")
        return path

    def cli(self, *args):
        return subprocess.run(
            [sys.executable, "-B", checker.__file__, *map(str, args)],
            env={**os.environ, "PATH": str(self.root)},
            text=True,
            capture_output=True,
        )

    def test_distinct_types_enter_the_queue_and_appear_in_trace(self):
        path = self.model(
            'def init_states(): return [{"x": 0}]\n'
            'def actions(s): return [("change", (("x", 0),))] if type(s) is dict else []\n'
            'def invariants(): return {"MustBeDict": lambda s: type(s) is dict}\n'
            'def is_terminal(s): return type(s) is tuple\n'
        )
        result = checker.run_python_bfs(path, 2)
        self.assertEqual(result["status"], "FAIL")
        self.assertEqual(result["distinct_states"], 2)
        trace = result["violations"][0]["trace"]
        self.assertEqual([step["action"] for step in trace], ["Init", "change"])
        self.assertEqual(trace[-1]["state"]["$type"], "tuple")

    def test_nested_keys_are_type_sensitive_and_unordered_containers_deduplicate(self):
        for left, right in [
            ([True], [1]),
            ([1], (1,)),
            ([1], [1.0]),
            ({1}, frozenset({1})),
            (0.0, -0.0),
        ]:
            with self.subTest(left=left, right=right):
                self.assertNotEqual(checker.state_key(left), checker.state_key(right))
        self.assertEqual(checker.state_key({"x": 1, "y": 2}), checker.state_key({"y": 2, "x": 1}))
        self.assertEqual(checker.encode_state({"b", "a"}), {"$type": "set", "items": ["a", "b"]})

    def test_null_successor_keeps_its_trace(self):
        path = self.model(
            'def init_states(): return [0]\n'
            'def actions(s): return [("clear", None)] if s is not None else []\n'
            'def invariants(): return {"Present": lambda s: s is not None}\n'
            'def is_terminal(s): return s is None\n'
        )
        result = checker.run_python_bfs(path, 2)
        self.assertEqual(
            result["violations"][0]["trace"],
            [{"action": "Init", "state": 0}, {"action": "clear", "state": None}],
        )

    def test_limit_does_not_overshoot_or_skip_admitted_states(self):
        path = self.model(
            'def init_states(): return [0]\n'
            'def actions(s): return [("a", 1), ("b", 2)] if s == 0 else []\n'
            'def invariants(): return {"NotOne": lambda s: s != 1}\n'
            'def is_terminal(s): return s != 0\n'
        )
        result = checker.run_python_bfs(path, 2)
        self.assertEqual(result["initial_states"], 1)
        self.assertEqual(result["distinct_states"], 2)
        self.assertTrue(result["truncated"])
        self.assertEqual(result["status"], "FAIL")
        self.assertEqual(result["violations"][0]["trace"][-1]["state"], 1)

    def test_incomplete_exit_and_unavailable_tlc_fallback(self):
        cases = [
            ("[]", "[]", "ERROR"),
            ("[0]", '[("next", s + 1)]', "BOUND_REACHED"),
            ("[0, 0]", "[]", "PASS"),
        ]
        for initial, transitions, status in cases:
            with self.subTest(status=status):
                model = self.model(
                    f"def init_states(): return {initial}\n"
                    f"def actions(s): return {transitions}\n"
                    "def invariants(): return {}\n"
                    "def is_terminal(s): return True\n"
                )
                result = self.cli("--py-model", model, "--max-states", 1)
                self.assertEqual(result.returncode, 0 if status == "PASS" else 2)
                self.assertEqual(json.loads(result.stdout)["python_bfs"]["status"], status)
        tlc_args = ("--tlc", self.spec, "--cfg", self.cfg, "--tla-jar", self.root / "missing.jar")
        self.assertEqual(self.cli(*tlc_args).returncode, 2)
        fallback = self.cli(*tlc_args, "--py-model", model, "--max-states", 1)
        self.assertEqual(fallback.returncode, 0)
        self.assertEqual(json.loads(fallback.stdout)["tlc"]["status"], "UNAVAILABLE")

    def test_tlc_cli_uses_full_config_path_and_does_not_override_deadlocks(self):
        process = subprocess.CompletedProcess([], 11, "Deadlock reached.", "")
        with patch.object(checker.shutil, "which", return_value="/toolchain/bin/tlc"):
            with patch.object(checker.subprocess, "run", return_value=process) as run:
                result = checker.run_tlc(self.spec, self.cfg, None)
        run.assert_called_once_with(
            ["/toolchain/bin/tlc", "-config", str(self.cfg), self.spec.name],
            cwd=str(self.spec.parent),
            capture_output=True,
            text=True,
        )
        self.assertEqual(result["status"], "FAIL")

    def test_tlc_requires_nonempty_initial_states_for_pass(self):
        for text, expected_status, expected_count in [
            ("0 distinct states generated", "ERROR", 0),
            ("1 distinct state generated", "PASS", 1),
            ("12 states generated, with 3 of them distinct", "PASS", 3),
        ]:
            with self.subTest(text=text):
                output = f"Finished computing initial states: {text}.\n"
                process = subprocess.CompletedProcess([], 0, output, "")
                with patch.object(checker.shutil, "which", return_value="/toolchain/bin/tlc"):
                    with patch.object(checker.subprocess, "run", return_value=process):
                        result = checker.run_tlc(self.spec, self.cfg, None)
                self.assertEqual(result["status"], expected_status)
                self.assertEqual(result["initial_states"], expected_count)


if __name__ == "__main__":
    unittest.main()
