# Copyright (c) 2024 Isaac Adams
# Licensed under the MIT License. See LICENSE file in the project root for full license information.
"""Rules for every SQL query in docs/monitoring.yaml.

What each release gate and quiet alert measures is pinned in
test_release_decision_gates.py. These tests cover what holds for all of the
queries, dashboard widgets included.
"""

import copy
import importlib.util
import re
import subprocess
from pathlib import Path

import yaml
from django.test import SimpleTestCase

REPO_ROOT = Path(__file__).resolve().parents[2]
OPS = REPO_ROOT / "ops" / "openobserve"

_spec = importlib.util.spec_from_file_location("openobserve_sync_queries", OPS / "sync.py")
sync = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(sync)

_STREAMS = {stream["name"]: stream["fields"] for stream in sync.load_streams()}
BOOLEAN_FIELDS = frozenset(
    name
    for fields in _STREAMS.values()
    for name, kind in fields.items()
    if kind == "Boolean"
)
#: Every word a query may use that is neither a field, a stream nor an alias.
_SQL_WORDS = frozenset(
    "select from where group by order filter as and or not in is null nullif asc"
    " true false count sum min max avg last_value histogram approx_percentile_cont".split()
)

#: The twelve application alerts as OpenObserve is sent them: the comparison is
#: in ``HAVING``, so a row comes back only when the alert should fire.
GENERATED_ALERT_SQL = {
    "repeated-failure": ("count(*)", "status = 'failed' AND event_name NOT IN ('publication_sweep', 'preference_decision')", "> 3", 15),
    "no-recent-success": ("count(*)", "event_name = 'scheduled_run' AND status = 'succeeded'", "< 1", 360),
    "deadline-resource-pressure": ("count(*) FILTER (WHERE deadline_reached)", "event_name = 'matching_batch'", "> 1", 30),
    "cost-limit": ("sum(estimated_cost_usd)", "event_name = 'interactive_call'", "> 10", 1440),
    "rejection-spike": ("sum(items_failed)", "event_name = 'source_stage'", "> 20", 30),
    "matching-backlog": ("sum(users_failed)", "event_name = 'matching_batch'", "> 10", 30),
    "zero-enabled-sources": ("count(*)", "event_name = 'inventory_health' AND enabled_sources = 0", "> 1", 30),
    "zero-active-listings": ("count(*)", "event_name = 'inventory_health' AND active_listings = 0 AND enabled_sources > 0", "> 1", 30),
    "recurring-helpfulness-gaps": ("count(*)", "event_name = 'job_search_helpfulness_gap'", "> 3", 1440),
    "stale-inventory": ("count(*)", "event_name = 'inventory_health' AND stale_sources > 0", "> 1", 30),
    "repeated-failures": ("count(*)", "event_name = 'inventory_health' AND repeated_failure_sources > 0", "> 1", 30),
    "listing-collapse": ("count(*)", "event_name = 'inventory_health' AND collapsed_sources > 0", "> 1", 30),
}


def _document() -> dict:
    return yaml.safe_load((REPO_ROOT / "docs" / "monitoring.yaml").read_text(encoding="utf-8"))


def _queries(document: dict):
    """``(block, name, query, window)`` for every query in the file."""
    for block in ("widgets", "release_gates", "alerts", "server_alerts"):
        for entry in document[block]:
            for key in ("sql", "sample_sql"):
                if key in entry:
                    yield block, entry["name"], " ".join(entry[key].split()), entry["window"]


def _keys(value):
    if isinstance(value, dict):
        for key, item in value.items():
            yield key
            yield from _keys(item)
    elif isinstance(value, list):
        for item in value:
            yield from _keys(item)


def _arguments(query: str, function: str):
    """The text between the parentheses of every call of ``function``."""
    for match in re.finditer(rf"(?i)\b{function}\s*\(", query):
        depth = 1
        for index in range(match.end(), len(query)):
            depth += {"(": 1, ")": -1}.get(query[index], 0)
            if not depth:
                break
        yield query[match.end():index]


def boolean_sum_problems(document: dict) -> list:
    """OpenObserve refuses to add booleans up, so such a query never answers."""
    return [
        f"{name}: {function}({argument})"
        for _, name, query, _ in _queries(document)
        for function in ("sum", "avg")
        for argument in _arguments(query, function)
        if BOOLEAN_FIELDS & set(re.findall(r"\w+", argument.lower()))
    ]


def unknown_name_problems(document: dict) -> list:
    """A column the stream does not have makes the whole query fail."""
    problems = []
    for _, name, query, _ in _queries(document):
        bare = re.sub(r"'[^']*'", "''", query)
        stream = re.search(r"\bFROM (\w+)", bare).group(1)
        known = _SQL_WORDS | {"_timestamp", stream} | set(_STREAMS.get(stream, {}))
        aliases = {alias.lower() for alias in re.findall(r"\bAS (\w+)", bare)}
        # Naming a column's alias does not name the column, and an alias stands
        # for its column only from GROUP BY or ORDER BY on.
        unaliased = re.sub(r"\bAS \w+", "", bare)
        head, *tail = re.split(r"\b((?:GROUP|ORDER) BY)\b", unaliased, maxsplit=1)
        if stream not in _STREAMS:
            problems.append(f"{name}: stream {stream}")
        problems += [
            f"{name}: {word}"
            for text, allowed in ((head, known), ("".join(tail), known | aliases))
            for word in re.findall(r"\b[a-z_]\w*\b", text.lower())
            if word not in allowed
        ]
    return problems


class QueryRuleTests(SimpleTestCase):
    def test_no_entry_still_holds_the_old_query_language(self):
        keys = set(_keys(_document()))
        self.assertFalse({key for key in keys if "nr" + "ql" in key.lower()})
        self.assertIn("sql", keys)
        kinds = {gate["kind"] for gate in _document()["release_gates"]}
        self.assertEqual(kinds, {"sql", "alerts_quiet"})

    def test_the_counts_are_the_contract(self):
        document = _document()
        self.assertEqual(
            {
                block: len(document[block])
                for block in ("widgets", "metrics", "release_gates", "alerts", "server_alerts")
            },
            {"widgets": 19, "metrics": 7, "release_gates": 11, "alerts": 12, "server_alerts": 5},
        )

    def test_every_query_has_a_window_and_names_only_known_columns(self):
        document = _document()
        self.assertEqual(unknown_name_problems(document), [])
        for block, name, query, window in _queries(document):
            with self.subTest(block=block, name=name):
                self.assertRegex(query, r"^SELECT .+ FROM (crank_operation|crank_app|host_vitals)\b")
                self.assertGreater(sync.window_minutes(window), 0)

    def test_a_misspelt_column_or_stream_is_flagged(self):
        for old, new in (("items_failed", "item_failed"), ("FROM crank_operation", "FROM CrankOperation")):
            document = copy.deepcopy(_document())
            alert = next(a for a in document["alerts"] if a["name"] == "rejection-spike")
            alert["sql"] = alert["sql"].replace(old, new)
            with self.subTest(new=new):
                self.assertTrue(unknown_name_problems(document))

    def test_an_alias_does_not_make_its_column_known(self):
        for query, unknown in (
            ("SELECT item_failed AS item_failed FROM crank_operation", ["item_failed"]),
            ("SELECT sum(item_failed) AS item_failed FROM crank_operation ORDER BY item_failed", ["item_failed"]),
            ("SELECT count(*) AS total FROM crank_operation WHERE total > 1", ["total"]),
            ("SELECT stage AS phase, count(*) AS total FROM crank_operation GROUP BY phase ORDER BY total", []),
        ):
            document = copy.deepcopy(_document())
            document["widgets"][0]["sql"] = query
            name = document["widgets"][0]["name"]
            with self.subTest(query=query):
                self.assertEqual(
                    unknown_name_problems(document), [f"{name}: {word}" for word in unknown]
                )

    def test_no_query_sums_a_boolean(self):
        self.assertIn("deadline_reached", BOOLEAN_FIELDS)
        self.assertEqual(boolean_sum_problems(_document()), [])

    def test_a_summed_boolean_is_flagged(self):
        for expression in (
            "sum(deadline_reached)",
            "SUM( healthy )",
            "avg(cached)",
            "sum(CAST(deadline_reached AS INT))",
        ):
            for block, key in (("widgets", "sql"), ("release_gates", "sample_sql"), ("alerts", "sql")):
                document = copy.deepcopy(_document())
                document[block][0][key] = f"SELECT {expression} FROM crank_operation"
                with self.subTest(expression=expression, block=block):
                    self.assertTrue(boolean_sum_problems(document))


class ApplicationAlertTests(SimpleTestCase):
    def test_sync_sends_the_twelve_alerts_with_the_comparison_in_having(self):
        bodies = {body["name"]: body for body in sync.load_alerts()}
        server = {alert["name"] for alert in _document()["server_alerts"]}
        self.assertEqual(len(bodies), 17)
        self.assertEqual(set(bodies) - server, set(GENERATED_ALERT_SQL))
        for name, (value, where, comparison, period) in GENERATED_ALERT_SQL.items():
            body = bodies[name]
            with self.subTest(alert=name):
                self.assertEqual(
                    body["query_condition"]["sql"],
                    f"SELECT {value} AS value FROM crank_operation WHERE {where}"
                    f" HAVING {value} {comparison}",
                )
                self.assertEqual(body["stream_name"], "crank_operation")
                self.assertEqual(body["trigger_condition"]["period"], period)
                self.assertEqual(body["destinations"], ["owner"])

    def test_a_healthy_alert_leaves_no_gap_as_long_as_its_window(self):
        # The quiet rule in docs/monitoring.md allows no longer gap than that.
        for alert in _document()["alerts"]:
            with self.subTest(alert=alert["name"]):
                self.assertGreater(sync.window_minutes(alert["window"]), sync.FREQUENCY_MINUTES)

    def test_only_the_success_alert_starts_switched_off(self):
        self.assertEqual(
            [body["name"] for body in sync.load_alerts() if not body["enabled"]],
            ["no-recent-success"],
        )


class VendorNameTests(SimpleTestCase):
    """Telemetry no longer goes to the old vendor, and no text says it does."""

    def test_only_the_two_guard_tests_keep_the_name(self):
        pattern = re.compile("new[ _-]?relic|nr" + "ql", re.IGNORECASE)
        tracked = subprocess.run(
            ["git", "ls-files", "-z", "docs", "crank", "k8s", "ops"],
            cwd=REPO_ROOT, capture_output=True, check=True,
        ).stdout.decode().split("\0")
        named = {
            path
            for path in tracked
            if path and (REPO_ROOT / path).is_file()
            and pattern.search((REPO_ROOT / path).read_text(encoding="utf-8", errors="ignore"))
        }
        # This file is listed because it names the first of them.
        self.assertEqual(
            named - {"crank/tests/test_openobserve_queries.py"},
            {"crank/tests/test_newrelic_removed.py", "crank/tests/test_telemetry_secrets.py"},
        )
