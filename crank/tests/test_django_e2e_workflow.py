# Copyright (c) 2024 Isaac Adams
# Licensed under the MIT License. See LICENSE file in the project root for full license information.
"""CI gate integrity for the Django-backed Playwright workflow (issue #491).

The ``django-e2e`` job is a merge gate for the surfaces its journeys exercise,
so its ``push`` and ``pull_request`` triggers must stay in exact path parity,
and both must cover the system under test (the application files the journeys
render), not only the harness. A drift in either direction silently ungates
PRs: a workflow that only lists harness paths never starts for UI-only
regressions, and divergent trigger filters gate pushes but not PRs (or vice
versa).
"""

import subprocess
from pathlib import Path

import yaml

from django.test import TestCase

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = ROOT / ".github" / "workflows" / "playwright-django.yml"

#: The tier's own files (config, specs, seeder, outage hook, workflow).
HARNESS_PATHS = {
    ".github/workflows/playwright-django.yml",
    "crank/agents/job_search/demo.py",
    "crank/management/commands/seed_e2e.py",
    "e2e/django/**",
    "playwright.django.config.ts",
}

#: The application surfaces the journeys render and assert against.
APPLICATION_PATHS = {
    "crank/views/**",
    "package-lock.json",
    "static/css/**",
    "static/js/**",
    "templates/**",
    "webpack.config.js",
    "webpack.e2e.config.js",
}


def _trigger_paths() -> dict:
    document = yaml.safe_load(WORKFLOW.read_text())
    # YAML 1.1 parses the bare `on:` key as the boolean True.
    triggers = document.get(True) or document.get("on")
    assert triggers is not None, "playwright-django.yml has no trigger map"
    return triggers


class DjangoE2EWorkflowPathTests(TestCase):
    """Trigger path parity and system-under-test coverage."""

    def test_push_and_pull_request_paths_are_in_exact_parity(self):
        triggers = _trigger_paths()
        self.assertIn("push", triggers)
        self.assertIn("pull_request", triggers)
        push_paths = triggers["push"].get("paths")
        pr_paths = triggers["pull_request"].get("paths")
        self.assertIsNotNone(push_paths, "push trigger must filter paths")
        self.assertIsNotNone(pr_paths, "pull_request trigger must filter paths")
        # A trigger whose filter lists harness-only paths gates merges on the
        # application; a divergent filter gates one event but not the other.
        self.assertEqual(set(push_paths), set(pr_paths))
        self.assertEqual(len(push_paths), len(pr_paths), "duplicate path entries")

    def test_triggers_cover_the_harness_files(self):
        paths = set(_trigger_paths()["push"]["paths"])
        missing = HARNESS_PATHS - paths
        self.assertEqual(missing, set(), f"harness paths missing from the filter: {missing}")

    def test_triggers_cover_the_system_under_test(self):
        paths = set(_trigger_paths()["push"]["paths"])
        missing = APPLICATION_PATHS - paths
        self.assertEqual(missing, set(), f"application paths missing from the filter: {missing}")


def _jobs() -> dict:
    return yaml.safe_load(WORKFLOW.read_text())["jobs"]


def _steps(name: str) -> list:
    return [s for s in _jobs()["django-e2e-shard"]["steps"] if s.get("name") == name]


class DjangoE2EWorkflowShardTests(TestCase):
    """Two shards behind one aggregate ``django-e2e`` check (issue #641)."""

    def test_shards_split_the_normal_pass_in_two(self):
        shard = _jobs()["django-e2e-shard"]
        self.assertEqual(shard["strategy"]["matrix"], {"shard": [1, 2]})
        self.assertFalse(shard["strategy"]["fail-fast"])
        self.assertEqual(shard["timeout-minutes"], 45)
        (normal,) = _steps("Run Django-backed suite (normal pass)")
        self.assertIn("--grep-invert '@outage' --shard=${{ matrix.shard }}/2", normal["run"])
        self.assertNotIn("if", normal)

    def test_outage_pass_and_captures_run_once(self):
        (outage,) = _steps("Run provider-outage pass")
        (captures,) = _steps("Sanitized evidence captures")
        (upload,) = _steps("Upload sanitized captures")
        self.assertEqual(outage["if"], "matrix.shard == 1")
        self.assertNotIn("--shard", outage["run"])
        self.assertEqual(captures["if"], "always() && matrix.shard == 1")
        self.assertNotIn("--shard", captures["run"])
        self.assertEqual(upload["if"], "always() && matrix.shard == 1")

    def test_captures_pass_does_not_overwrite_a_failure_report(self):
        (captures,) = _steps("Sanitized evidence captures")
        self.assertIn("--reporter=list", captures["run"])

    def test_each_shard_uploads_its_report_under_its_own_name(self):
        (report,) = _steps("Upload Playwright report")
        self.assertEqual(report["if"], "failure()")
        self.assertEqual(report["with"]["name"], "playwright-report-shard-${{ matrix.shard }}")

    def test_aggregate_check_is_named_django_e2e_and_always_runs(self):
        jobs = _jobs()
        aggregate = jobs["django-e2e"]
        self.assertNotIn("name", aggregate)
        self.assertEqual(aggregate["needs"], "django-e2e-shard")
        self.assertEqual(aggregate["if"], "always()")
        self.assertNotEqual(jobs["django-e2e-shard"]["name"], "django-e2e")

    def test_aggregate_check_passes_only_when_the_shards_succeed(self):
        (step,) = _jobs()["django-e2e"]["steps"]
        self.assertEqual(step["env"], {"SHARDS_RESULT": "${{ needs.django-e2e-shard.result }}"})
        for result, passes in (("success", True), ("failure", False), ("cancelled", False), ("skipped", False)):
            with self.subTest(result=result):
                # The shell GitHub uses for a `run` step on Linux.
                done = subprocess.run(
                    ["bash", "-e", "-c", step["run"]],
                    env={"SHARDS_RESULT": result},
                    capture_output=True,
                    check=False,
                )
                self.assertEqual(done.returncode == 0, passes)


class DjangoE2EPortTests(TestCase):
    """The main server's port comes from the environment (issue #641)."""

    def test_port_is_read_from_the_environment_with_4174_as_default(self):
        server_env = (ROOT / "e2e" / "django" / "server-env.ts").read_text()
        self.assertIn("portFrom(process.env.CRANK_E2E_PORT, 4174)", server_env)

    def test_config_and_specs_do_not_hardcode_the_port(self):
        for name in ("playwright.django.config.ts", "e2e/django/support.ts"):
            with self.subTest(file=name):
                code = [
                    line for line in (ROOT / name).read_text().splitlines()
                    if not line.lstrip().startswith(("//", "*", "/*"))
                ]
                self.assertNotIn("4174", "\n".join(code))
