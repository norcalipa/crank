# Copyright (c) 2024 Isaac Adams
# Licensed under the MIT License. See LICENSE file in the project root for full license information.
"""Tests for bounded periodic job ingestion and matching."""

from io import StringIO
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from crank.agents.jobs.base import JobSourceQuery

import yaml
from django.contrib.auth.models import User
from django.core.management import call_command
from django.core.management.base import CommandError
from django.test import TestCase, override_settings
from django.utils import timezone

from crank.agents.jobs.ingest import JobIngestResult
from crank.models import (
    AgentRun,
    JobListing,
    JobSourceCatalog,
    Organization,
    PublicationEvent,
    UserPreference,
)
from crank.services import agent_runs, job_pipeline, match_recompute, source_freshness
from crank.services.account_deletion import delete_account
from crank.services.job_ingest import SKIP_OVERLAP, JobSourceIngestion
from crank.services import publication
from crank.services.job_pipeline import (
    JobPipelineError,
    _adapter_for,
    _has_active_preferences,
    _is_meaningful,
    _resolve_source_listings,
    _run_user,
    _setting,
    _source_query,
    run_job_pipeline,
)


def _outcome(status, *, generation=1, persisted=0, lag=None):
    return match_recompute.RecomputeOutcome(
        status=status,
        generation=generation,
        persisted=persisted,
        publication_lag_seconds=lag,
    )


def ingestion(result=None, *, skipped=False, reason=""):
    """Build a boundary outcome for tests."""
    return JobSourceIngestion(result=result, skipped=skipped, reason=reason)


class JobPipelineServiceTests(TestCase):
    def test_helper_options_and_adapter_selection(self):
        query = JobSourceQuery(max_listings=2)
        source = SimpleNamespace(pk=7)
        adapter = object()
        self.assertIs(_source_query({"query": query}, 500), query)
        self.assertEqual(_source_query({}, 2).max_listings, 2)
        self.assertIs(_adapter_for(source, {"adapter": {7: adapter}}), adapter)
        self.assertIs(_adapter_for(source, {"adapter": lambda value: value}), source)
        self.assertEqual(
            _setting({"deadline_seconds": 4}, "JOB_PIPELINE_DEADLINE_SECONDS", 9),
            4,
        )
        self.assertEqual(
            _setting({"job_pipeline_deadline_seconds": 5}, "JOB_PIPELINE_DEADLINE_SECONDS", 9),
            5,
        )
        self.assertEqual(
            _setting({"JOB_PIPELINE_DEADLINE_SECONDS": 6}, "JOB_PIPELINE_DEADLINE_SECONDS", 9),
            6,
        )
        self.assertTrue(_is_meaningful({"notes": "active"}))
        self.assertFalse(_is_meaningful({"notes": ""}))
        self.assertFalse(_is_meaningful(None))
        self.assertTrue(_is_meaningful(1))
        self.assertTrue(_is_meaningful(["remote"]))
        self.assertFalse(_has_active_preferences({"notes": ""}))
        self.assertTrue(_has_active_preferences(["remote"], []))

    def setUp(self):
        self.run = AgentRun.objects.create(
            run_type=AgentRun.RunType.JOB_PIPELINE,
            status=AgentRun.Status.RUNNING,
        )

    def source(self, name, *, enabled=True, approved=True):
        return JobSourceCatalog.objects.create(
            name=name,
            adapter_key="fake.v1",
            base_url="https://jobs.example.test",
            enabled=enabled,
            approval_state=(
                JobSourceCatalog.ApprovalState.APPROVED
                if approved
                else JobSourceCatalog.ApprovalState.PENDING
            ),
        )

    def preference(self, username, *, active=True, values=None):
        user = User.objects.create_user(username, is_active=active)
        return UserPreference.objects.create(
            user=user,
            preferences=(
                {"notes": "remote engineering"} if values is None else values
            ),
        )

    def _listing(self, source, organization, external_id):
        now = timezone.now()
        return JobListing.all_objects.create(
            source=source,
            external_id=external_id,
            canonical_url=f"https://jobs.example.test/{external_id}",
            employer_name=organization.name,
            title="Engineer",
            first_seen_at=now,
            last_seen_at=now,
            organization=organization,
        )

    @override_settings(JOB_PIPELINE_DEADLINE_SECONDS=300)
    def test_no_sources_and_no_users_returns_zero_counts(self):
        with patch("crank.services.job_pipeline.agent_runs.record_agent_event"):
            counts = run_job_pipeline(self.run)
        self.assertEqual(counts["sources_total"], 0)
        self.assertEqual(counts["users_total"], 0)
        self.assertFalse(counts["deadline_reached"])

    def test_success_ingests_resolves_and_matches(self):
        self.source("good")
        self.preference("alice")
        result = JobIngestResult(ingested=2, updated=1)
        with patch(
            "crank.services.job_pipeline.ingest_job_source",
            return_value=ingestion(result),
        ), patch(
            "crank.services.job_pipeline._resolve_source_listings", return_value=(2, 0)
        ), patch(
            "crank.services.job_pipeline._run_user",
            return_value=_outcome(match_recompute.RecomputeStatus.PUBLISHED, persisted=3),
        ), patch("crank.services.job_pipeline.agent_runs.record_agent_event"):
            counts = run_job_pipeline(self.run)
        self.assertEqual(counts["sources_succeeded"], 1)
        self.assertEqual(counts["listings_ingested"], 2)
        self.assertEqual(counts["listings_updated"], 1)
        self.assertEqual(counts["employers_resolved"], 2)
        self.assertEqual(counts["users_succeeded"], 1)
        self.assertEqual(counts["matches_persisted"], 3)

    def test_matching_batch_event_carries_publication_lag(self):
        self.source("good")
        self.preference("alice")
        self.preference("bob")
        outcomes = [
            _outcome(match_recompute.RecomputeStatus.PUBLISHED, persisted=1, lag=42),
            _outcome(match_recompute.RecomputeStatus.PUBLISHED, persisted=1, lag=7),
        ]
        with patch(
            "crank.services.job_pipeline.ingest_job_source",
            return_value=ingestion(JobIngestResult(ingested=1)),
        ), patch(
            "crank.services.job_pipeline._resolve_source_listings", return_value=(1, 0)
        ), patch(
            "crank.services.job_pipeline._run_user", side_effect=outcomes
        ), patch(
            "crank.services.job_pipeline.agent_runs.record_agent_event"
        ), patch(
            "crank.services.job_pipeline.agent_runs.monitoring.record_event"
        ) as record:
            counts = run_job_pipeline(self.run)
        batch = [c.args[1] for c in record.call_args_list if c.args[0] == "matching_batch"][0]
        self.assertEqual(batch["publication_lag_max_seconds"], 42)
        self.assertEqual(batch["publication_lag_count"], 2)
        self.assertNotIn("publication_lag_max_seconds", counts)

    def _vendor_events(self, vendor, name):
        return [c.args[1] for c in vendor.call_args_list if c.args[1].get("event_name") == name]

    def test_failure_events_carry_failure_stage_at_the_vendor_boundary(self):
        self.source("rejected")
        self.source("raised")
        self.source("good")
        self.preference("alice")
        self.preference("bob")
        outcomes = [
            _outcome(match_recompute.RecomputeStatus.FAILED),
            _outcome(match_recompute.RecomputeStatus.PUBLISHED, persisted=1),
        ]
        with patch(
            "crank.services.job_pipeline.ingest_job_source",
            side_effect=[
                ingestion(JobIngestResult(errors=1)),
                RuntimeError("upstream"),
                ingestion(JobIngestResult(ingested=1)),
            ],
        ), patch(
            "crank.services.job_pipeline._resolve_source_listings", return_value=(0, 0)
        ), patch(
            "crank.services.job_pipeline._run_user", side_effect=outcomes
        ), patch(
            "crank.services.job_pipeline.agent_runs.record_agent_event"
        ), patch("crank.telemetry.emit") as vendor:
            run_job_pipeline(self.run)
        stages = self._vendor_events(vendor, "source_stage")
        failed = [e for e in stages if e["status"] == "failed"]
        self.assertEqual(len(failed), 2)
        self.assertEqual({e["failure_stage"] for e in failed}, {"source"})
        self.assertNotIn("failure_stage", [e for e in stages if e["status"] == "succeeded"][0])
        (batch,) = self._vendor_events(vendor, "matching_batch")
        self.assertEqual(batch["failure_stage"], "matching")

    def test_matching_batch_without_user_failures_has_no_failure_stage(self):
        self.source("good")
        self.preference("alice")
        with patch(
            "crank.services.job_pipeline.ingest_job_source",
            return_value=ingestion(JobIngestResult(ingested=1)),
        ), patch(
            "crank.services.job_pipeline._resolve_source_listings", return_value=(0, 0)
        ), patch(
            "crank.services.job_pipeline._run_user",
            return_value=_outcome(match_recompute.RecomputeStatus.PUBLISHED, persisted=1),
        ), patch(
            "crank.services.job_pipeline.agent_runs.record_agent_event"
        ), patch("crank.telemetry.emit") as vendor:
            run_job_pipeline(self.run)
        (batch,) = self._vendor_events(vendor, "matching_batch")
        self.assertNotIn("failure_stage", batch)

    def test_source_exception_does_not_stop_other_sources(self):
        self.source("raised")
        self.source("good")
        with patch(
            "crank.services.job_pipeline.ingest_job_source",
            side_effect=[RuntimeError("upstream"), ingestion(JobIngestResult(ingested=1))],
        ), patch("crank.services.job_pipeline._resolve_source_listings", return_value=(0, 0)), patch(
            "crank.services.job_pipeline.agent_runs.record_agent_event"
        ):
            counts = run_job_pipeline(self.run)
        self.assertEqual(counts["sources_failed"], 1)
        self.assertEqual(counts["sources_succeeded"], 1)

    def test_source_failure_does_not_stop_other_sources(self):
        self.source("failed")
        self.source("good")
        results = [
            ingestion(JobIngestResult(errors=1)),
            ingestion(JobIngestResult(ingested=1)),
        ]
        with patch(
            "crank.services.job_pipeline.ingest_job_source",
            side_effect=results,
        ), patch(
            "crank.services.job_pipeline._resolve_source_listings", return_value=(0, 0)
        ), patch("crank.services.job_pipeline.agent_runs.record_agent_event"):
            counts = run_job_pipeline(self.run)
        self.assertEqual(counts["sources_succeeded"], 1)
        self.assertEqual(counts["sources_failed"], 1)
        self.assertEqual(counts["listings_ingested"], 1)

    def test_locked_source_is_skipped_not_failed(self):
        # A source whose per-source lock is held by another ingestion path is
        # skipped with a recorded reason, never double-fetched (issue #462).
        self.source("contended")
        with patch(
            "crank.services.job_pipeline.ingest_job_source",
            return_value=ingestion(None, skipped=True, reason=SKIP_OVERLAP),
        ), patch(
            "crank.services.job_pipeline._resolve_source_listings"
        ) as resolve, patch(
            "crank.services.job_pipeline.agent_runs.record_agent_event"
        ):
            counts = run_job_pipeline(self.run)
        self.assertEqual(counts["sources_skipped"], 1)
        self.assertEqual(counts["sources_failed"], 0)
        self.assertEqual(counts["sources_succeeded"], 0)
        resolve.assert_not_called()

    def test_all_sources_skipped_does_not_raise_pipeline_error(self):
        # Contention skips are transient, not failures: an all-skipped run
        # must not fail the pipeline with "all sources failed".
        self.source("contended")
        with patch(
            "crank.services.job_pipeline.ingest_job_source",
            return_value=ingestion(None, skipped=True, reason=SKIP_OVERLAP),
        ), patch("crank.services.job_pipeline.agent_runs.record_agent_event"):
            counts = run_job_pipeline(self.run)
        self.assertEqual(counts["sources_skipped"], 1)

    def test_all_source_failure_raises_with_counts(self):
        self.source("failed")
        with patch(
            "crank.services.job_pipeline.ingest_job_source",
            return_value=ingestion(JobIngestResult(errors=1)),
        ), patch("crank.services.job_pipeline.agent_runs.record_agent_event"):
            with self.assertRaises(JobPipelineError) as raised:
                run_job_pipeline(self.run)
        self.assertEqual(raised.exception.counts["sources_failed"], 1)

    @override_settings(JOB_PIPELINE_DEADLINE_SECONDS=300)
    def test_successful_source_records_one_bounded_publication_event(self):
        source = self.source("good")
        employer = Organization.objects.create(
            name="Employer One", url="https://employer.one"
        )
        other = Organization.objects.create(
            name="Employer Two", url="https://employer.two"
        )
        self._listing(source, employer, "ext-1")
        self._listing(source, employer, "ext-1-again")  # same org: deduped
        self._listing(source, other, "ext-2")

        with patch(
            "crank.services.job_pipeline.ingest_job_source",
            return_value=ingestion(JobIngestResult(ingested=3, updated=1)),
        ), patch(
            "crank.services.job_pipeline._resolve_source_listings",
            return_value=(3, 0),
        ), patch("crank.services.job_pipeline.agent_runs.record_agent_event"):
            counts = run_job_pipeline(self.run)

        self.assertEqual(counts["sources_succeeded"], 1)
        events = PublicationEvent.objects.all()
        self.assertEqual(events.count(), 1)
        event = events.get()
        self.assertEqual(event.target_type, PublicationEvent.TargetType.LISTING)
        self.assertEqual(event.target_id, source.id)
        self.assertEqual(event.event_kind, PublicationEvent.EventKind.INGESTED)
        self.assertEqual(event.payload["source_key"], "fake.v1")
        self.assertEqual(event.payload["ingested"], 3)
        self.assertEqual(event.payload["updated"], 1)
        self.assertEqual(event.payload["resolved"], 3)
        self.assertEqual(
            sorted(event.payload["organization_ids"]),
            sorted([employer.id, other.id]),
        )
        self.assertEqual(event.payload["chunk_count"], 1)
        self.assertEqual(event.payload["chunk_index"], 0)

    @override_settings(JOB_PIPELINE_DEADLINE_SECONDS=300)
    def test_failed_source_records_no_publication_event(self):
        self.source("failed")

        with patch(
            "crank.services.job_pipeline.ingest_job_source",
            return_value=ingestion(JobIngestResult(errors=1)),
        ), patch(
            "crank.services.job_pipeline._resolve_source_listings",
            return_value=(0, 0),
        ), patch("crank.services.job_pipeline.agent_runs.record_agent_event"):
            # A population that completely fails raises; the assertion is
            # that the failure still records no publication events.
            with self.assertRaises(JobPipelineError):
                run_job_pipeline(self.run)

        self.assertEqual(PublicationEvent.objects.count(), 0)

    @override_settings(JOB_PIPELINE_DEADLINE_SECONDS=300, JOB_PIPELINE_MAX_SOURCES=2)
    def test_exception_after_ingest_counts_attempt_once(self):
        # Regression: an exception raised after _ingest_source has already
        # returned (e.g. from record_outcome) must not increment ``attempts``
        # a second time in the except block, or a single real attempt burns
        # both max_sources slots and starves the next due source (review
        # finding: job_pipeline.py ~474 double-counts attempts).
        self.source("first")
        self.source("second")
        real_record_outcome = source_freshness.record_outcome
        calls = {"count": 0}

        def flaky_record_outcome(model, pk, outcome, *, now):
            calls["count"] += 1
            if calls["count"] == 1:
                raise RuntimeError("boom after ingest")
            return real_record_outcome(model, pk, outcome, now=now)

        with patch(
            "crank.services.job_pipeline.ingest_job_source",
            return_value=ingestion(JobIngestResult(ingested=1)),
        ) as ingest_mock, patch(
            "crank.services.job_pipeline._resolve_source_listings",
            return_value=(1, 0),
        ), patch(
            "crank.services.job_pipeline.source_freshness.record_outcome",
            side_effect=flaky_record_outcome,
        ), patch("crank.services.job_pipeline.agent_runs.record_agent_event"):
            counts = run_job_pipeline(self.run)

        # Both sources were visited: the failure on the first source only
        # consumed one of the two max_sources slots.
        self.assertEqual(ingest_mock.call_count, 2)
        self.assertEqual(counts["sources_failed"], 1)
        self.assertEqual(counts["sources_succeeded"], 1)

    @override_settings(JOB_PIPELINE_DEADLINE_SECONDS=300)
    def test_source_publication_records_all_organizations_in_bounded_chunks(self):
        """No organization id is ever dropped: a source mapped to more
        organizations than one payload chunk holds emits multiple bounded
        chunk events whose union covers every employer (review finding:
        truncated listing targets)."""
        source = self.source("good")
        organizations = [
            Organization.objects.create(
                name=f"Employer {index}", url=f"https://employer{index}.test"
            )
            for index in range(publication.MAX_PAYLOAD_ORGANIZATION_IDS + 1)
        ]
        for index, organization in enumerate(organizations):
            self._listing(source, organization, f"ext-{index}")

        with patch(
            "crank.services.job_pipeline.ingest_job_source",
            return_value=ingestion(JobIngestResult(
                ingested=publication.MAX_PAYLOAD_ORGANIZATION_IDS + 1
            )),
        ), patch(
            "crank.services.job_pipeline._resolve_source_listings",
            return_value=(0, 0),
        ), patch("crank.services.job_pipeline.agent_runs.record_agent_event"):
            run_job_pipeline(self.run)

        events = list(PublicationEvent.objects.order_by("id"))
        self.assertEqual(len(events), 2)
        chunked_ids = []
        for chunk_index, event in enumerate(events):
            self.assertLessEqual(
                len(event.payload["organization_ids"]),
                publication.MAX_PAYLOAD_ORGANIZATION_IDS,
            )
            self.assertEqual(event.payload["chunk_index"], chunk_index)
            self.assertEqual(event.payload["chunk_count"], 2)
            chunked_ids.extend(event.payload["organization_ids"])
        self.assertEqual(
            sorted(chunked_ids),
            sorted(organization.id for organization in organizations),
        )

    @override_settings(JOB_PIPELINE_DEADLINE_SECONDS=300)
    def test_reassigned_listing_publishes_former_organization_too(self):
        """A listing that moves from organization A to B during resolution
        makes A affected as well: the publication event must carry the
        union of the pre-stage and post-stage organization ids so the former
        organization's caches are invalidated too (review finding: former
        org omitted from invalidation events)."""
        source = self.source("good")
        former = Organization.objects.create(
            name="Former Employer", url="https://former.test"
        )
        current = Organization.objects.create(
            name="Current Employer", url="https://current.test"
        )
        self._listing(source, former, "ext-1")
        self._listing(source, current, "ext-2")

        def reassign(*args, **kwargs):
            # Simulate resolution moving ext-1 from the former org to the
            # current one, as an operator-alias change can.
            listing = JobListing.all_objects.get(source=source, external_id="ext-1")
            listing.organization = current
            listing.save(update_fields=["organization"])
            return (1, 0)

        with patch(
            "crank.services.job_pipeline.ingest_job_source",
            return_value=ingestion(JobIngestResult(ingested=1)),
        ), patch(
            "crank.services.job_pipeline._resolve_source_listings",
            side_effect=reassign,
        ), patch("crank.services.job_pipeline.agent_runs.record_agent_event"):
            run_job_pipeline(self.run)

        events = PublicationEvent.objects.all()
        self.assertEqual(events.count(), 1)
        self.assertEqual(
            sorted(events.get().payload["organization_ids"]),
            sorted([former.id, current.id]),
        )

    @override_settings(JOB_PIPELINE_DEADLINE_SECONDS=300)
    def test_unresolved_listing_publishes_former_organization_too(self):
        """A listing that becomes unresolved leaves its former organization
        affected even though no listing maps to it afterward: the pre-stage
        snapshot must keep it in the publication event (review finding:
        former org omitted from invalidation events)."""
        source = self.source("good")
        former = Organization.objects.create(
            name="Former Employer", url="https://former.test"
        )
        self._listing(source, former, "ext-1")

        def unresolved(*args, **kwargs):
            listing = JobListing.all_objects.get(source=source, external_id="ext-1")
            listing.organization = None
            listing.save(update_fields=["organization"])
            return (0, 1)

        with patch(
            "crank.services.job_pipeline.ingest_job_source",
            return_value=ingestion(JobIngestResult(ingested=1)),
        ), patch(
            "crank.services.job_pipeline._resolve_source_listings",
            side_effect=unresolved,
        ), patch("crank.services.job_pipeline.agent_runs.record_agent_event"):
            run_job_pipeline(self.run)

        events = PublicationEvent.objects.all()
        self.assertEqual(events.count(), 1)
        self.assertEqual(
            events.get().payload["organization_ids"],
            [former.id],
        )

    @override_settings(JOB_PIPELINE_DEADLINE_SECONDS=300)
    def test_source_event_commits_with_accepted_writes(self):
        """The listing event commits in the same transaction as the
        source's accepted writes (review finding: non-transactional listing
        events)."""
        source = self.source("good")
        employer = Organization.objects.create(
            name="Employer Atomic", url="https://employer-atomic.test"
        )

        def accepted_ingest(source, query, adapter=None):
            self._listing(source, employer, "ext-atomic")
            return ingestion(JobIngestResult(ingested=1))

        with patch(
            "crank.services.job_pipeline.ingest_job_source", side_effect=accepted_ingest
        ), patch(
            "crank.services.job_pipeline._resolve_source_listings",
            return_value=(0, 0),
        ), patch("crank.services.job_pipeline.agent_runs.record_agent_event"):
            counts = run_job_pipeline(self.run)

        self.assertEqual(counts["sources_succeeded"], 1)
        self.assertEqual(
            JobListing.all_objects.filter(source=source).count(), 1
        )
        event = PublicationEvent.objects.get()
        self.assertEqual(event.target_id, source.id)

    @override_settings(JOB_PIPELINE_DEADLINE_SECONDS=300)
    def test_source_event_rolls_back_with_accepted_writes(self):
        """An outbox insert failure rolls the source's accepted writes back:
        committed data can never be left without its event (review finding:
        non-transactional listing events)."""
        source = self.source("good")
        employer = Organization.objects.create(
            name="Employer Rollback", url="https://employer-rollback.test"
        )

        def accepted_ingest(source, query, adapter=None):
            self._listing(source, employer, "ext-rollback")
            return ingestion(JobIngestResult(ingested=1))

        with patch(
            "crank.services.job_pipeline.ingest_job_source", side_effect=accepted_ingest
        ), patch(
            "crank.services.job_pipeline._resolve_source_listings",
            return_value=(0, 0),
        ), patch(
            "crank.services.publication.record_event",
            side_effect=RuntimeError("outbox insert failed"),
        ), patch("crank.services.job_pipeline.agent_runs.record_agent_event"):
            # The failed source rolls back and the (single-source) population
            # raises; the assertions are on the durable state after.
            with self.assertRaises(JobPipelineError):
                run_job_pipeline(self.run)

        self.assertEqual(JobListing.all_objects.filter(source=source).count(), 0)
        self.assertEqual(PublicationEvent.objects.count(), 0)

    @override_settings(JOB_PIPELINE_DEADLINE_SECONDS=300)
    def test_partial_failure_source_still_records_event_for_accepted_writes(self):
        """``result.errors > 0`` no longer skips publication: rows the
        source accepted before the failing row must still be published
        (review finding: non-transactional listing events)."""
        source = self.source("good")
        employer = Organization.objects.create(
            name="Employer Partial", url="https://employer-partial.test"
        )
        self._listing(source, employer, "ext-partial")

        with patch(
            "crank.services.job_pipeline.ingest_job_source",
            return_value=ingestion(JobIngestResult(ingested=2, errors=1)),
        ), patch(
            "crank.services.job_pipeline._resolve_source_listings",
            return_value=(1, 0),
        ), patch("crank.services.job_pipeline.agent_runs.record_agent_event"):
            # A population whose only source failed raises, but the rows it
            # accepted were committed with their event before the raise.
            with self.assertRaises(JobPipelineError) as raised:
                run_job_pipeline(self.run)

        self.assertEqual(raised.exception.counts["sources_failed"], 1)
        event = PublicationEvent.objects.get()
        self.assertEqual(event.payload["ingested"], 2)
        self.assertEqual(event.payload["resolved"], 1)
        self.assertEqual(event.payload["organization_ids"], [employer.id])

    def test_user_failure_does_not_stop_other_users(self):
        self.preference("alice")
        self.preference("bob")
        with patch(
            "crank.services.job_pipeline._run_user",
            side_effect=[
                RuntimeError("one user failed"),
                _outcome(match_recompute.RecomputeStatus.PUBLISHED, persisted=2),
            ],
        ), patch(
            "crank.services.job_pipeline.agent_runs.record_agent_event"
        ):
            counts = run_job_pipeline(self.run)
        self.assertEqual(counts["users_total"], 2)
        self.assertEqual(counts["users_failed"], 1)
        self.assertEqual(counts["users_succeeded"], 1)
        self.assertEqual(counts["matches_persisted"], 2)

    def test_all_user_failure_raises_with_counts(self):
        self.preference("alice")
        with patch(
            "crank.services.job_pipeline._run_user",
            side_effect=RuntimeError("matching failed"),
        ), patch(
            "crank.services.job_pipeline.agent_runs.record_agent_event"
        ):
            with self.assertRaises(JobPipelineError) as raised:
                run_job_pipeline(self.run)
        self.assertEqual(raised.exception.counts["users_failed"], 1)

    def test_inactive_and_empty_default_preferences_are_skipped(self):
        self.preference("inactive", active=False)
        self.preference("empty", values={})
        with patch("crank.services.job_pipeline._run_user") as matcher, patch(
            "crank.services.job_pipeline.agent_runs.record_agent_event"
        ):
            counts = run_job_pipeline(self.run)
        self.assertEqual(counts["users_total"], 0)
        matcher.assert_not_called()

    def test_deadline_stops_source_and_user_processing(self):
        self.source("late")
        self.preference("alice")
        with patch("crank.services.job_pipeline.ingest_job_source") as ingest, patch(
            "crank.services.job_pipeline._run_user"
        ) as matcher, patch("crank.services.job_pipeline.agent_runs.record_agent_event"):
            counts = run_job_pipeline(self.run, deadline_seconds=0)
        self.assertTrue(counts["deadline_reached"])
        ingest.assert_not_called()
        matcher.assert_not_called()

    def test_only_reader_deleted_midway_ends_without_an_error(self):
        """Issue #654: the run listed the reader, then the account went."""
        preference = self.preference("leaver")

        real = job_pipeline._eligible_preferences

        def _list_then_delete():
            listed = real()
            delete_account(preference.user_id)
            return listed

        with patch.object(
            job_pipeline, "_eligible_preferences", _list_then_delete
        ), patch("crank.services.job_pipeline.agent_runs.record_agent_event"):
            counts = run_job_pipeline(self.run)
        self.assertEqual(counts["users_total"], 1)
        self.assertEqual(counts["users_succeeded"], 1)
        self.assertEqual(counts["users_failed"], 0)

    def test_resolution_helpers_isolate_and_persist(self):
        listing = SimpleNamespace(
            pk=1,
            status="active",
        )
        source = SimpleNamespace(pk=4)
        resolution = SimpleNamespace(resolved=True)
        with patch("crank.services.job_pipeline.JobListing.all_objects.filter") as rows, patch(
            "crank.services.job_pipeline.resolve_employer", return_value=resolution
        ):
            rows.return_value.order_by.return_value = [listing]
            self.assertEqual(_resolve_source_listings(source, set()), (1, 0))
        unresolved = SimpleNamespace(pk=2, status="closed")
        with patch("crank.services.job_pipeline.JobListing.all_objects.filter") as rows, patch(
            "crank.services.job_pipeline.resolve_employer", return_value=SimpleNamespace(resolved=False)
        ):
            rows.return_value.order_by.return_value = [unresolved]
            self.assertEqual(_resolve_source_listings(source, set()), (0, 1))
        with patch("crank.services.job_pipeline.JobListing.all_objects.filter") as rows, patch(
            "crank.services.job_pipeline.resolve_employer", side_effect=RuntimeError("resolution")
        ):
            rows.return_value.order_by.return_value = [listing]
            self.assertEqual(_resolve_source_listings(source, set()), (0, 1))

    def test_run_user_delegates_to_recompute_user(self):
        """issue #475: _run_user is a thin delegate to
        match_recompute.recompute_user, reason='pipeline', with the pipeline's
        ranking_config option passed through (default max_listings=500 when
        no per-run override is given)."""
        preference = SimpleNamespace(user=object())
        config = object()
        with patch(
            "crank.services.job_pipeline.match_recompute.recompute_user",
            return_value=_outcome(match_recompute.RecomputeStatus.PUBLISHED, persisted=2),
        ) as recompute:
            outcome = _run_user(preference, {"ranking_config": config})
        recompute.assert_called_once_with(
            preference.user, reason="pipeline", config=config, max_listings=500
        )
        self.assertEqual(outcome.persisted, 2)

    def test_run_user_passes_the_per_run_max_listings_override(self):
        """issue #475 review round 2, MINOR finding 6: a bounded operator or
        test run's JOB_PIPELINE_MAX_LISTINGS_PER_USER override must reach
        recompute_user, not just _source_query/_ingest_source -- otherwise
        ingestion honors the bound but ranking ignores it."""
        from crank.agents.jobs.ranking_config import DEFAULT_CONFIG

        preference = SimpleNamespace(user=object())
        with patch(
            "crank.services.job_pipeline.match_recompute.recompute_user",
            return_value=_outcome(match_recompute.RecomputeStatus.PUBLISHED, persisted=0),
        ) as recompute:
            _run_user(preference, {"JOB_PIPELINE_MAX_LISTINGS_PER_USER": 7})
        recompute.assert_called_once_with(
            preference.user, reason="pipeline", config=DEFAULT_CONFIG, max_listings=7
        )

    def test_run_job_pipeline_tallies_every_recompute_outcome_status(self):
        """issue #475: CURRENT -> duplicate_skipped, DISCARDED_STALE ->
        stale_discarded, NO_PREFERENCES/USER_GONE -> succeeded with no
        counter bump, FAILED -> users_failed."""
        for name in ("current", "stale", "nopref", "gone", "failed"):
            self.preference(name)
        outcomes = [
            _outcome(match_recompute.RecomputeStatus.CURRENT),
            _outcome(match_recompute.RecomputeStatus.DISCARDED_STALE),
            _outcome(match_recompute.RecomputeStatus.NO_PREFERENCES),
            _outcome(match_recompute.RecomputeStatus.USER_GONE),
            _outcome(match_recompute.RecomputeStatus.FAILED),
        ]
        with patch(
            "crank.services.job_pipeline._run_user", side_effect=outcomes
        ), patch("crank.services.job_pipeline.agent_runs.record_agent_event"):
            counts = run_job_pipeline(self.run)
        self.assertEqual(counts["duplicate_skipped"], 1)
        self.assertEqual(counts["stale_discarded"], 1)
        self.assertEqual(counts["users_failed"], 1)
        self.assertEqual(counts["users_succeeded"], 4)
        self.assertEqual(counts["matches_persisted"], 0)

    def test_replay_emits_same_counts_without_duplicate_pipeline_calls(self):
        self.preference("alice")
        with patch(
            "crank.services.job_pipeline._run_user",
            return_value=_outcome(match_recompute.RecomputeStatus.PUBLISHED, persisted=0),
        ), patch("crank.services.job_pipeline.agent_runs.record_agent_event"):
            first = run_job_pipeline(self.run)
            second = run_job_pipeline(self.run)
        self.assertEqual(first, second)


class JobPipelineCommandTests(TestCase):
    def call(self):
        stdout = StringIO()
        stderr = StringIO()
        result = call_command("run_job_pipeline", stdout=stdout, stderr=stderr)
        return result, stdout

    @override_settings(JOB_PIPELINE_ENABLED=False)
    def test_disabled_schedule_does_no_work(self):
        result, stdout = self.call()
        self.assertEqual(result, 0)
        self.assertFalse(AgentRun.objects.exists())
        self.assertIn("disabled", stdout.getvalue())

    @override_settings(AGENT_RUN_ENABLED=True, JOB_PIPELINE_ENABLED=True)
    def test_overlap_is_skipped(self):
        active = agent_runs.claim_run(AgentRun.RunType.JOB_PIPELINE)
        with patch("crank.management.commands.run_job_pipeline.run_job_pipeline") as pipeline:
            result, stdout = self.call()
        self.assertEqual(result, 0)
        pipeline.assert_not_called()
        self.assertTrue(AgentRun.objects.filter(status=AgentRun.Status.SKIPPED).exists())
        active.refresh_from_db()
        self.assertEqual(active.status, AgentRun.Status.RUNNING)
        self.assertIn("skipped", stdout.getvalue())

    @override_settings(AGENT_RUN_ENABLED=True, JOB_PIPELINE_ENABLED=True)
    def test_all_failure_has_nonzero_exit_status_and_counts(self):
        counts = {"sources_total": 1, "sources_failed": 1}
        error = JobPipelineError("all sources failed", counts)
        with patch(
            "crank.management.commands.run_job_pipeline.run_job_pipeline",
            side_effect=error,
        ):
            with self.assertRaises(CommandError):
                self.call()
        run = AgentRun.objects.get(run_type=AgentRun.RunType.JOB_PIPELINE)
        self.assertEqual(run.status, AgentRun.Status.FAILED)
        self.assertEqual(run.counts, counts)

    @override_settings(AGENT_RUN_ENABLED=True, JOB_PIPELINE_ENABLED=True)
    def test_success_event_contains_pipeline_counts(self):
        counts = {"sources_total": 0, "users_total": 0}
        with patch(
            "crank.management.commands.run_job_pipeline.run_job_pipeline",
            return_value=counts,
        ), patch("crank.services.agent_runs.record_agent_event") as event:
            result, _ = self.call()
        self.assertEqual(result, 0)
        self.assertTrue(
            any(
                call.args[1] == "run_succeeded"
                and call.kwargs == {"counts": counts}
                for call in event.call_args_list
            )
        )


def test_job_pipeline_manifest_has_disabled_safe_schedule():
    path = Path(__file__).parents[3] / "deploy" / "cronjob-job-pipeline.yaml"
    document = yaml.safe_load(path.read_text())
    spec = document["spec"]
    container = spec["jobTemplate"]["spec"]["template"]["spec"]["containers"][0]
    assert spec["schedule"] == "0 */6 * * *"
    assert spec["suspend"] is True
    assert spec["concurrencyPolicy"] == "Forbid"
    assert container["command"][-1] == "run_job_pipeline"
    assert container["resources"]["limits"]
    assert container["securityContext"]["readOnlyRootFilesystem"] is True
    # SECRET_KEY is injected via envFrom from db-connect-credentials (the
    # Secret that actually exists in the cluster). There must be no explicit
    # env block pointing at a nonexistent "crank-secrets" Secret. The one
    # explicit entry is the ingest token, whose Secret is optional.
    assert container["env"] == [{
        "name": "OPENOBSERVE_INGEST_TOKEN",
        "valueFrom": {"secretKeyRef": {
            "name": "crank-telemetry", "key": "OPENOBSERVE_INGEST_TOKEN", "optional": True,
        }},
    }]
    secret_refs = [
        item["secretRef"]["name"]
        for item in container.get("envFrom", [])
        if "secretRef" in item
    ]
    assert "db-connect-credentials" in secret_refs
    assert "crank-secrets" not in secret_refs


@override_settings(
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}}
)
class RetentionSweepTests(TestCase):
    """Issue #469 AC-12/13: bounded retention sweep and cascade behavior."""

    def setUp(self):
        from crank.models import AgentRun

        self.run = AgentRun.objects.create(
            run_type=AgentRun.RunType.JOB_PIPELINE,
            status=AgentRun.Status.RUNNING,
        )

    def source(self, name="sweep", **metadata):
        return JobSourceCatalog.objects.create(
            name=name,
            adapter_key="fake.v1",
            base_url="https://jobs.example.test",
            enabled=True,
            approval_state=JobSourceCatalog.ApprovalState.APPROVED,
            catalog_metadata=metadata or None,
        )

    def _listing(self, source, external_id, *, status=JobListing.Status.ACTIVE, seen_days=0):
        from datetime import timedelta

        now = timezone.now()
        return JobListing.all_objects.create(
            source=source,
            external_id=external_id,
            canonical_url=f"https://jobs.example.test/{external_id}",
            employer_name="Sweep Co",
            title="Engineer",
            first_seen_at=now - timedelta(days=seen_days + 1),
            last_seen_at=now - timedelta(days=seen_days),
            status=status,
        )

    def test_retention_days_fallbacks(self):
        from crank.services.job_pipeline import (
            DEFAULT_DELETION_DAYS,
            DEFAULT_EXPIRY_DAYS,
            _retention_days,
        )

        plain = self.source("plain")
        self.assertEqual(_retention_days(plain), (DEFAULT_EXPIRY_DAYS, DEFAULT_DELETION_DAYS))
        tuned = self.source("tuned", expiry_days=10, deletion_days=40)
        self.assertEqual(_retention_days(tuned), (10, 40))
        bad_order = self.source("bad-order", expiry_days=50, deletion_days=20)
        self.assertEqual(_retention_days(bad_order), (DEFAULT_EXPIRY_DAYS, DEFAULT_DELETION_DAYS))
        bad_type = self.source("bad-type", expiry_days="soon", deletion_days=None)
        self.assertEqual(_retention_days(bad_type), (DEFAULT_EXPIRY_DAYS, DEFAULT_DELETION_DAYS))

    def test_sweep_expires_stale_and_deletes_terminal(self):
        from crank.services.job_pipeline import _retention_sweep

        source = self.source("sweep-src", expiry_days=10, deletion_days=40)
        fresh = self._listing(source, "fresh", seen_days=1)
        stale = self._listing(source, "stale", seen_days=30)
        old_terminal = self._listing(
            source, "old-terminal", status=JobListing.Status.CLOSED, seen_days=50
        )
        recent_terminal = self._listing(
            source, "recent-terminal", status=JobListing.Status.EXPIRED, seen_days=20
        )
        expired, deleted = _retention_sweep(source)
        self.assertEqual((expired, deleted), (1, 1))
        fresh.refresh_from_db()
        stale.refresh_from_db()
        self.assertEqual(fresh.status, JobListing.Status.ACTIVE)
        self.assertEqual(stale.status, JobListing.Status.EXPIRED)
        self.assertFalse(JobListing.all_objects.filter(pk=old_terminal.pk).exists())
        recent_terminal.refresh_from_db()
        self.assertEqual(recent_terminal.status, JobListing.Status.EXPIRED)
        # Resumable: a second run is a no-op for these rows.
        self.assertEqual(_retention_sweep(source), (0, 0))

    def test_sweep_is_bounded_and_never_deletes_active(self):
        from crank.services.job_pipeline import _retention_sweep

        source = self.source("bounded", expiry_days=10, deletion_days=40)
        for index in range(5):
            self._listing(source, f"stale-{index}", seen_days=30)
            self._listing(
                source, f"term-{index}", status=JobListing.Status.CLOSED, seen_days=50
            )
        expired, deleted = _retention_sweep(source, limit=2)
        self.assertEqual((expired, deleted), (2, 2))
        self.assertEqual(
            JobListing.all_objects.filter(
                source=source, status=JobListing.Status.ACTIVE
            ).count(),
            3,
        )
        expired, deleted = _retention_sweep(source, limit=10)
        self.assertEqual((expired, deleted), (3, 3))

    def test_deletion_cascades_to_match_and_unresolved(self):
        from crank.models.job_match import JobMatch
        from crank.models.employer import UnresolvedEmployer
        from crank.services.job_pipeline import _retention_sweep

        source = self.source("cascade", expiry_days=10, deletion_days=40)
        listing = self._listing(
            source, "cascade-1", status=JobListing.Status.CLOSED, seen_days=50
        )
        user = User.objects.create_user("cascade-user")
        JobMatch.objects.create(
            user=user,
            listing=listing,
            preference_version=3,
            ranker_version="v1",
            score=0.5,
            first_matched_at=timezone.now(),
            last_matched_at=timezone.now(),
        )
        UnresolvedEmployer.objects.create(
            listing=listing,
            employer_name="Cascade Co",
            reason=UnresolvedEmployer.Reason.NO_MATCH,
        )
        expired, deleted = _retention_sweep(source)
        self.assertEqual(deleted, 1)
        self.assertEqual(JobMatch.objects.filter(listing_id=listing.pk).count(), 0)
        self.assertEqual(
            UnresolvedEmployer.objects.filter(listing_id=listing.pk).count(), 0
        )

    def test_pipeline_threads_closure_and_sweep_counts(self):
        source = self.source("counts", expiry_days=10, deletion_days=40)
        stale = self._listing(source, "stale", seen_days=30)
        result = JobIngestResult(ingested=1, closed=2, absent_closed=2, complete_snapshot=True)
        with patch(
            "crank.services.job_pipeline.ingest_job_source",
            return_value=ingestion(result),
        ), patch(
            "crank.services.job_pipeline._resolve_source_listings", return_value=(0, 0)
        ), patch("crank.services.job_pipeline.agent_runs.record_agent_event"):
            counts = run_job_pipeline(self.run)
        self.assertEqual(counts["listings_ingested"], 1)
        self.assertEqual(counts["listings_closed"], 2)
        self.assertEqual(counts["listings_expired"], 1)
        stale.refresh_from_db()
        self.assertEqual(stale.status, JobListing.Status.EXPIRED)

    def test_sweep_never_deletes_rows_that_entered_as_active(self):
        """Issue #469 review CRITICAL: a row that entered the sweep active
        is expired, never deleted in the same run, even when its
        last_seen_at is already past the deletion window."""
        from crank.services.job_pipeline import _retention_sweep

        source = self.source("active-old", expiry_days=10, deletion_days=40)
        active_old = self._listing(source, "active-old", seen_days=50)
        expired, deleted = _retention_sweep(source)
        self.assertEqual((expired, deleted), (1, 0))
        active_old.refresh_from_db()
        self.assertEqual(active_old.status, JobListing.Status.EXPIRED)

    def test_failed_fetch_runs_no_retention(self):
        """Issue #469 review CRITICAL: a 429/5xx/timeout fetch (errors=1)
        neither expires nor deletes rows."""
        source = self.source("failed-retention", expiry_days=10, deletion_days=40)
        stale = self._listing(source, "stale", seen_days=30)
        old_terminal = self._listing(
            source, "old-term", status=JobListing.Status.CLOSED, seen_days=50
        )
        result = JobIngestResult(errors=1)
        with patch(
            "crank.services.job_pipeline.ingest_job_source",
            return_value=ingestion(result),
        ), patch(
            "crank.services.job_pipeline._resolve_source_listings", return_value=(0, 0)
        ), patch("crank.services.job_pipeline.agent_runs.record_agent_event"):
            with self.assertRaises(JobPipelineError):
                run_job_pipeline(self.run)
        stale.refresh_from_db()
        self.assertEqual(stale.status, JobListing.Status.ACTIVE)
        self.assertTrue(JobListing.all_objects.filter(pk=old_terminal.pk).exists())

    def test_incomplete_snapshot_runs_no_retention(self):
        source = self.source("incomplete-retention", expiry_days=10, deletion_days=40)
        stale = self._listing(source, "stale", seen_days=30)
        result = JobIngestResult(ingested=1, complete_snapshot=False)
        with patch(
            "crank.services.job_pipeline.ingest_job_source",
            return_value=ingestion(result),
        ), patch(
            "crank.services.job_pipeline._resolve_source_listings", return_value=(0, 0)
        ), patch("crank.services.job_pipeline.agent_runs.record_agent_event"):
            counts = run_job_pipeline(self.run)
        self.assertEqual(counts["listings_expired"], 0)
        self.assertEqual(counts["listings_deleted"], 0)
        stale.refresh_from_db()
        self.assertEqual(stale.status, JobListing.Status.ACTIVE)

    def test_filtered_query_runs_no_retention(self):
        """Issue #469 review CRITICAL: a complete but filtered query must not
        run retention, or a naturally complete keyword/location search would
        expire/delete rows outside the filter."""
        source = self.source("filtered-retention", expiry_days=10, deletion_days=40)
        stale = self._listing(source, "stale", seen_days=30)
        result = JobIngestResult(
            ingested=1, complete_snapshot=True, closure_skipped_reason="filtered_query"
        )
        with patch(
            "crank.services.job_pipeline.ingest_job_source",
            return_value=ingestion(result),
        ), patch(
            "crank.services.job_pipeline._resolve_source_listings", return_value=(0, 0)
        ), patch("crank.services.job_pipeline.agent_runs.record_agent_event"):
            counts = run_job_pipeline(self.run)
        self.assertEqual(counts["listings_expired"], 0)
        self.assertEqual(counts["listings_deleted"], 0)
        stale.refresh_from_db()
        self.assertEqual(stale.status, JobListing.Status.ACTIVE)

    def test_catalog_kill_switch_runs_no_retention(self):
        """Issue #469 review CRITICAL: the operator kill switch
        (supports_complete_snapshot=false) must also stop retention."""
        source = self.source("kill-retention", expiry_days=10, deletion_days=40)
        stale = self._listing(source, "stale", seen_days=30)
        result = JobIngestResult(
            ingested=1, complete_snapshot=True, closure_skipped_reason="disabled_by_catalog"
        )
        with patch(
            "crank.services.job_pipeline.ingest_job_source",
            return_value=ingestion(result),
        ), patch(
            "crank.services.job_pipeline._resolve_source_listings", return_value=(0, 0)
        ), patch("crank.services.job_pipeline.agent_runs.record_agent_event"):
            counts = run_job_pipeline(self.run)
        self.assertEqual(counts["listings_expired"], 0)
        self.assertEqual(counts["listings_deleted"], 0)
        stale.refresh_from_db()
        self.assertEqual(stale.status, JobListing.Status.ACTIVE)

    def test_sweep_does_not_delete_row_closed_by_absence_in_same_run(self):
        """Issue #469 review CRITICAL: a row that was active at the start of
        the source run, then absence-closed by ingestion, is expired — never
        deleted — in the same run even when its last_seen_at is past the
        deletion window. The pre-ingest deletion snapshot excludes it because
        it was active (not terminal) when the snapshot was taken."""
        from crank.services.job_pipeline import (
            _pre_ingest_deletion_candidates,
            _retention_sweep,
        )

        source = self.source("absence-delete", expiry_days=10, deletion_days=40)
        active_old = self._listing(source, "absence-old", seen_days=50)
        # Snapshot the pre-ingest deletion candidates: the row is still active
        # here, so it is absent from the snapshot.
        deletion_candidates = _pre_ingest_deletion_candidates(source)
        # Absence closure closes it earlier in the same source run.
        active_old.status = JobListing.Status.CLOSED
        active_old.save(update_fields=["status"])
        expired, deleted = _retention_sweep(
            source, deletion_candidates=deletion_candidates
        )
        self.assertEqual((expired, deleted), (0, 0))
        active_old.refresh_from_db()
        self.assertEqual(active_old.status, JobListing.Status.CLOSED)

    def test_pre_ingest_deletion_candidates_are_bounded(self):
        """Issue #469 review MAJOR: the same-run deletion guard must not
        materialize the source's entire active inventory. The pre-ingest
        snapshot is bounded and contains only terminal deletion candidates,
        never active rows."""
        from crank.services.job_pipeline import (
            RETENTION_SWEEP_LIMIT,
            _pre_ingest_deletion_candidates,
        )

        source = self.source("bounded-guard", expiry_days=10, deletion_days=40)
        # A large active population: none of these are deletion candidates.
        for index in range(50):
            self._listing(source, f"active-{index}", seen_days=50)
        terminal_ids = [
            self._listing(
                source, f"old-term-{index}", status=JobListing.Status.CLOSED,
                seen_days=50,
            ).pk
            for index in range(10)
        ]
        candidates = _pre_ingest_deletion_candidates(source)
        # Only terminal rows appear, and the snapshot respects the sweep limit.
        self.assertEqual(candidates, set(terminal_ids))
        self.assertLessEqual(len(candidates), RETENTION_SWEEP_LIMIT)

    def test_absent_closure_records_publication_event(self):
        """Issue #469 review MAJOR: a lifecycle-only write (complete empty
        snapshot closing every row) still emits the publication event that
        invalidates organization-scoped caches."""
        source = self.source("closure-pub")
        employer = Organization.objects.create(
            name="Closure Co", url="https://closure.test"
        )
        listing = self._listing(source, "ext-closure")
        listing.organization = employer
        listing.save(update_fields=["organization"])
        result = JobIngestResult(closed=1, absent_closed=1, complete_snapshot=True)
        with patch(
            "crank.services.job_pipeline.ingest_job_source",
            return_value=ingestion(result),
        ), patch(
            "crank.services.job_pipeline._resolve_source_listings", return_value=(0, 0)
        ), patch("crank.services.job_pipeline.agent_runs.record_agent_event"):
            run_job_pipeline(self.run)
        events = PublicationEvent.objects.all()
        self.assertEqual(events.count(), 1)
        self.assertEqual(events.get().payload["organization_ids"], [employer.id])

    def test_seen_and_dismissed_survive_reobservation_and_no_resurrection(self):
        """AC-13 / AC-10 (issue #469 review): recomputed matches preserve
        seen/dismissed state, exercised through the real re-observation API.

        AC-10's no-resurrection rule is authoritative: ``upsert_from_raw``
        never reactivates a terminal listing on a later active observation, so
        AC-13's literal "closed then re-observed active" transition cannot
        occur through ingestion. AC-13 is therefore verified on the reachable
        path — an active listing re-observed and rematched — and the terminal
        row is asserted to stay terminal, resolving the AC-10/AC-13 conflict
        in favour of no-resurrection."""
        from crank.agents.jobs.base import RawJobListing
        from crank.agents.jobs.match_persist import persist_matches
        from crank.agents.jobs.matching import JobCriteria
        from crank.agents.jobs.ranking_config import DEFAULT_CONFIG
        from crank.models.job import JobListing
        from crank.models.job_match import JobMatch

        source = self.source("seen-reobserve")
        now = timezone.now()
        raw = RawJobListing(
            external_id="seen-1",
            canonical_url="https://jobs.example.test/seen-1",
            employer_name="Seen Co",
            title="Engineer",
            first_seen_at=now,
            last_seen_at=now,
        )
        listing, _ = JobListing.ingest_with_outcome(source, raw)
        organization = Organization.objects.create(name="Seen Co", public=True)
        listing.organization = organization
        listing.save(update_fields=["organization"])
        user = User.objects.create_user("seen-reobserve-user")
        criteria = JobCriteria(criteria_version=3)
        self.assertEqual(
            persist_matches(user, [listing], criteria, DEFAULT_CONFIG), 1
        )
        match = JobMatch.objects.get(user=user, listing=listing)
        match.seen_at = timezone.now()
        match.dismissed = True
        match.save(update_fields=["seen_at", "dismissed"])

        # Re-observe the same listing as active through the real upsert path:
        # unchanged replay stays active and rematching keeps seen/dismissed.
        reobserved, outcome = JobListing.ingest_with_outcome(source, raw)
        self.assertEqual(reobserved.pk, listing.pk)
        self.assertEqual(outcome, "unchanged")
        self.assertEqual(reobserved.status, JobListing.Status.ACTIVE)
        persist_matches(user, [reobserved], criteria, DEFAULT_CONFIG)
        match.refresh_from_db()
        self.assertIsNotNone(match.seen_at)
        self.assertTrue(match.dismissed)

        # AC-10 decision: a terminal listing is never resurrected by a later
        # active observation through ingestion.
        closed_raw = RawJobListing(
            external_id="seen-1",
            canonical_url="https://jobs.example.test/seen-1",
            employer_name="Seen Co",
            title="Engineer",
            first_seen_at=now,
            last_seen_at=timezone.now(),
            status="closed",
        )
        closed, _ = JobListing.ingest_with_outcome(source, closed_raw)
        self.assertEqual(closed.status, JobListing.Status.CLOSED)
        reactivated_raw = RawJobListing(
            external_id="seen-1",
            canonical_url="https://jobs.example.test/seen-1",
            employer_name="Seen Co",
            title="Engineer",
            first_seen_at=now,
            last_seen_at=timezone.now(),
            status="active",
        )
        reactivated, _ = JobListing.ingest_with_outcome(source, reactivated_raw)
        self.assertEqual(reactivated.status, JobListing.Status.CLOSED)
