# Copyright (c) 2024 Isaac Adams
# Licensed under the MIT License. See LICENSE file in the project root for full license information.
"""Tests for the preference-grounded matching service (issue #395)."""
from datetime import timedelta
from decimal import Decimal
from types import SimpleNamespace

from django.contrib.auth.models import User
from django.test import Client, TestCase, override_settings
from django.utils import timezone

from crank.agents.jobs.matching import (
    _EVIDENCE_FIELD_KEY,
    REQUIREMENT_ORDER,
    ExclusionReason,
    JobCriteria,
    RequirementOutcome,
    project_criteria,
    rank_listing,
)
from crank.agents.jobs.ranking_config import DEFAULT_CONFIG
from crank.models.company_profile import CompanyFieldEvidence
from crank.models.job import JobListing, JobSourceCatalog
from crank.models.organization import Organization
from crank.models.preference import UserPreference, default_preferences
from crank.services.job_matching import (
    COMPANY_LEVEL_PATHS,
    JobMatchResult,
    OrgMatchResult,
    _funding_label,
    _get_criteria,
    _org_excluded,
    _rto_label,
    evaluate_org_requirements,
    match_jobs,
    match_organizations,
    priorities_met,
    rank_listings_with_reasons,
)


def evidence_row(value_text, *, pk=1, scope_json=None):
    """A minimal accepted evidence row for SimpleNamespace-based listing fixtures."""
    return SimpleNamespace(value_text=value_text, pk=pk, scope_json=scope_json or {})


def make_evidence(organization, field_key, value_text):
    """Create an accepted ``CompanyFieldEvidence`` row for an organization."""
    now = timezone.now()
    return CompanyFieldEvidence.objects.create(
        organization=organization,
        field_key=field_key,
        value_text=value_text,
        source_url="https://example.test/evidence",
        source_domain="example.test",
        observed_at=now,
        validation_version="1",
        extractor_version="1",
        state=CompanyFieldEvidence.State.ACCEPTED,
    )


def preferences(**overrides):
    result = default_preferences()
    for section, values in overrides.items():
        if isinstance(values, dict) and isinstance(result.get(section), dict):
            result[section].update(values)
        else:
            result[section] = values
    return result


def org(**values):
    defaults = {
        "rto_policy": "H",
        "funding_round": "A",
        "industry": "Software",
        "accelerated_vesting": True,
        "source_metadata": {},
        "avg_scores": lambda: [{"type__name": "culture", "avg_score": 4.0}],
    }
    defaults.update(values)
    return SimpleNamespace(**defaults)


def listing(pk=1, organization="__default__", **values):
    defaults = {
        "pk": pk,
        "id": pk,
        "employer_name": "Acme",
        "title": "Senior Engineer",
        "location_text": "United States",
        "is_remote": True,
        "compensation_min": Decimal(120000),
        "compensation_max": Decimal(140000),
        "compensation_currency": "USD",
        "compensation_interval": "year",
        "description_excerpt": "Remote-first, collaborative team",
        "status": "active",
        "source_metadata": {},
        "last_seen_at": timezone.now(),
    }
    if organization is None:
        defaults["organization"] = None
    elif organization == "__default__":
        defaults["organization"] = org()
    else:
        defaults["organization"] = organization
    defaults.update(values)
    return SimpleNamespace(**defaults)


# ---------------------------------------------------------------------------
# Hard-filter correctness tests
# ---------------------------------------------------------------------------


class HardFilterTests(TestCase):
    """Test hard filters: public-only, RTO ceiling, exclusions."""

    def test_pre_ipo_excluded_when_require_public_company(self):
        """Pre-IPO companies are excluded when require_public_company is True."""
        criteria = project_criteria(
            preferences(compensation={"require_public_company": True}),
            2,
        )
        pre_ipo_org = org(funding_round="A")
        result = rank_listing(listing(organization=pre_ipo_org), criteria)
        assert result.excluded is True
        assert ExclusionReason.NOT_PUBLIC_COMPANY.value in result.exclusion_reasons

    def test_public_company_default_is_unverified_and_excluded(self):
        """An unstated ``funding_round`` default (``"P"``) cannot verify the public
        requirement and is excluded as unverified instead of passing."""
        criteria = project_criteria(
            preferences(compensation={"require_public_company": True}),
            2,
        )
        public_org = org(funding_round="P")
        result = rank_listing(listing(organization=public_org), criteria)
        assert result.excluded is True
        assert ExclusionReason.REQUIREMENT_UNVERIFIED.value in result.exclusion_reasons

    def test_public_company_matches_with_accepted_evidence(self):
        criteria = project_criteria(
            preferences(compensation={"require_public_company": True}),
            2,
        )
        public_org = org(funding_round="P")
        evidence = {"public_status": evidence_row("Public company")}
        result = rank_listing(listing(organization=public_org), criteria, evidence=evidence)
        assert not result.excluded

    def test_rto_exceeds_maximum_excluded(self):
        """In-office orgs are excluded when max_in_office_days is below 5."""
        criteria = project_criteria(
            preferences(work_location={"max_in_office_days": 2}),
            2,
        )
        in_office_org = org(rto_policy="O")
        result = rank_listing(listing(organization=in_office_org, is_remote=False), criteria)
        assert result.excluded is True
        assert ExclusionReason.RTO_EXCEEDS_MAXIMUM.value in result.exclusion_reasons

    def test_remote_passes_rto_ceiling(self):
        """Remote orgs pass any RTO ceiling."""
        criteria = project_criteria(
            preferences(work_location={"max_in_office_days": 0}),
            2,
        )
        remote_org = org(rto_policy="R")
        result = rank_listing(listing(organization=remote_org, is_remote=False), criteria)
        assert not result.excluded

    def test_hybrid_default_is_unverified_and_excluded(self):
        """An unstated ``rto_policy`` default (``"H"``) is unknown, so a hard
        in-office ceiling excludes it as unverified rather than assuming 3 days."""
        criteria = project_criteria(
            preferences(work_location={"max_in_office_days": 3}),
            2,
        )
        hybrid_org = org(rto_policy="H")
        result = rank_listing(listing(organization=hybrid_org, is_remote=False), criteria)
        assert result.excluded is True
        assert ExclusionReason.REQUIREMENT_UNVERIFIED.value in result.exclusion_reasons

    def test_hybrid_matches_with_accepted_evidence(self):
        criteria = project_criteria(
            preferences(work_location={"max_in_office_days": 3}),
            2,
        )
        hybrid_org = org(rto_policy="H")
        evidence = {"rto_policy": evidence_row("H")}
        result = rank_listing(listing(organization=hybrid_org, is_remote=False), criteria, evidence=evidence)
        assert not result.excluded

    def test_hybrid_excluded_when_max_below_3(self):
        """Hybrid orgs (assumed 3 days) excluded when max < 3 (explicit non-default)."""
        criteria = project_criteria(
            preferences(work_location={"max_in_office_days": 2}),
            2,
        )
        hybrid_org = org(rto_policy="O")
        result = rank_listing(listing(organization=hybrid_org, is_remote=False), criteria)
        assert result.excluded is True
        assert ExclusionReason.RTO_EXCEEDS_MAXIMUM.value in result.exclusion_reasons

    def test_no_filter_when_max_in_office_days_is_none(self):
        """No RTO filter when max_in_office_days is not set."""
        criteria = project_criteria(preferences(), 2)
        assert criteria.max_in_office_days is None
        in_office_org = org(rto_policy="O")
        result = rank_listing(listing(organization=in_office_org), criteria)
        assert not result.excluded

    def test_no_filter_when_require_public_is_none(self):
        """No public-only filter when require_public_company is not set."""
        criteria = project_criteria(preferences(), 2)
        assert criteria.require_public_company is None
        pre_ipo_org = org(funding_round="A")
        result = rank_listing(listing(organization=pre_ipo_org), criteria)
        assert not result.excluded


# ---------------------------------------------------------------------------
# Ranking stability tests
# ---------------------------------------------------------------------------


class RankingStabilityTests(TestCase):
    """Test deterministic ranking and tie-breaking."""

    def test_rank_listings_with_reasons_is_deterministic(self):
        criteria = project_criteria(preferences(), 2)
        listings = [listing(pk=20), listing(pk=3)]
        first = rank_listings_with_reasons(listings, criteria)
        second = rank_listings_with_reasons(list(reversed(listings)), criteria)
        assert [r.listing_id for r in first] == [r.listing_id for r in second]

    def test_results_are_sorted_by_score_desc_then_id_asc(self):
        criteria = project_criteria(preferences(), 2)
        results = rank_listings_with_reasons(
            [listing(pk=1), listing(pk=2), listing(pk=3)],
            criteria,
        )
        for i in range(len(results) - 1):
            if results[i].score == results[i + 1].score:
                assert results[i].listing_id < results[i + 1].listing_id
            else:
                assert results[i].score >= results[i + 1].score

    def test_excluded_listings_not_in_results(self):
        criteria = project_criteria(
            preferences(exclusions={"companies": ["Bad Co"]}),
            2,
        )
        results = rank_listings_with_reasons(
            [listing(pk=1), listing(pk=2, employer_name="Bad Co")],
            criteria,
        )
        assert len(results) == 1
        assert results[0].listing_id == 1


# ---------------------------------------------------------------------------
# Reason string tests
# ---------------------------------------------------------------------------


class ReasonStringTests(TestCase):
    """Test human-readable reason generation."""

    def test_public_company_reason(self):
        criteria = project_criteria(
            preferences(compensation={"require_public_company": True}), 2,
        )
        results = rank_listings_with_reasons(
            [listing(organization=org(pk=7, funding_round="P"))],
            criteria,
            evidence={7: {"public_status": evidence_row("Public company")}},
        )
        assert len(results) == 1
        assert "Public company" in results[0].reasons

    def test_remote_reason(self):
        criteria = project_criteria(
            preferences(work_location={"modes": ["remote"]}), 2,
        )
        results = rank_listings_with_reasons([listing(is_remote=True)], criteria)
        assert len(results) == 1
        assert "Remote" in results[0].reasons

    def test_hybrid_reason(self):
        criteria = project_criteria(
            preferences(work_location={"modes": ["hybrid"]}), 2,
        )
        results = rank_listings_with_reasons(
            [listing(is_remote=False, organization=org(pk=7, rto_policy="H"))],
            criteria,
            evidence={7: {"rto_policy": evidence_row("H")}},
        )
        assert len(results) == 1
        assert any("Hybrid" in r for r in results[0].reasons)

    def test_score_is_a_separate_company_figure(self):
        criteria = project_criteria(preferences(), 2)
        results = rank_listings_with_reasons([listing()], criteria)
        assert len(results) == 1
        # company_score is a separate figure, never folded into reasons.
        assert results[0].company_score is not None
        assert results[0].fit_score == results[0].score

    def test_reasons_bounded_to_six(self):
        criteria = project_criteria(preferences(), 2)
        results = rank_listings_with_reasons([listing()], criteria)
        assert len(results) == 1
        assert len(results[0].reasons) <= 6

    def test_salary_reason(self):
        criteria = project_criteria(
            preferences(compensation={"minimum_salary": 100000, "currency": "USD"}),
            2,
        )
        results = rank_listings_with_reasons([listing()], criteria)
        assert len(results) == 1
        assert any("Salary" in r for r in results[0].reasons)


# ---------------------------------------------------------------------------
# Integration tests with Django ORM
# ---------------------------------------------------------------------------


@override_settings(
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}},
)
class MatchingServiceIntegrationTests(TestCase):
    """Integration tests with real Django models."""

    def setUp(self):
        self.user = User.objects.create_user("matchuser", password="secret")
        self.org_public = Organization.objects.create(
            name="PublicCo", funding_round="P", rto_policy="R"
        )
        self.org_pre_ipo = Organization.objects.create(
            name="StartupCo", funding_round="A", rto_policy="O"
        )
        self.source = JobSourceCatalog.objects.create(
            name="Synthetic",
            adapter_key="synthetic.v1",
            base_url="https://jobs.example.test",
            enabled=True,
        )
        now = timezone.now()
        self.listing_public = JobListing.all_objects.create(
            source=self.source,
            external_id="pub-1",
            canonical_url="https://jobs.example.test/pub-1",
            employer_name="PublicCo",
            title="Senior Engineer",
            first_seen_at=now - timedelta(days=1),
            last_seen_at=now,
            status=JobListing.Status.ACTIVE,
            organization=self.org_public,
            compensation_min=Decimal(150000),
            compensation_max=Decimal(180000),
            compensation_currency="USD",
            is_remote=True,
        )
        self.listing_pre_ipo = JobListing.all_objects.create(
            source=self.source,
            external_id="pre-2",
            canonical_url="https://jobs.example.test/pre-2",
            employer_name="StartupCo",
            title="Staff Engineer",
            first_seen_at=now - timedelta(days=1),
            last_seen_at=now,
            status=JobListing.Status.ACTIVE,
            organization=self.org_pre_ipo,
            compensation_min=Decimal(130000),
            compensation_max=Decimal(160000),
            compensation_currency="USD",
            is_remote=False,
        )
        self.pref = UserPreference.objects.create(
            user=self.user,
            preferences=preferences(
                compensation={
                    "minimum_salary": 100000,
                    "currency": "USD",
                    "require_public_company": True,
                },
                work_location={"max_in_office_days": 0},
            ),
            schema_version=2,
        )
        # The public requirement is only verified by accepted evidence (AC-5):
        # an unstated ``funding_round`` default of "P" is otherwise unknown.
        make_evidence(self.org_public, "public_status", "Public company")

    def test_match_jobs_returns_only_matching_listings(self):
        """match_jobs should exclude pre-IPO and in-office when filters are set."""
        results = match_jobs(self.user, limit=10)
        listing_ids = [r.listing_id for r in results]
        assert self.listing_public.pk in listing_ids
        assert self.listing_pre_ipo.pk not in listing_ids

    def test_match_jobs_returns_reasons(self):
        results = match_jobs(self.user, limit=10)
        assert len(results) > 0
        pub_result = next(r for r in results if r.listing_id == self.listing_public.pk)
        assert "Public company" in pub_result.reasons

    def test_match_organizations_excludes_pre_ipo(self):
        results = match_organizations(self.user, limit=10)
        org_ids = [r.organization_id for r in results]
        assert self.org_public.pk in org_ids
        assert self.org_pre_ipo.pk not in org_ids

    def test_match_organizations_returns_reasons(self):
        results = match_organizations(self.user, limit=10)
        assert len(results) > 0
        pub_result = next(r for r in results if r.organization_id == self.org_public.pk)
        assert "Public company" in pub_result.reasons

    def test_match_jobs_returns_empty_when_no_preferences(self):
        user_no_prefs = User.objects.create_user("noprefs", password="secret")
        results = match_jobs(user_no_prefs, limit=10)
        assert results == []

    def test_match_organizations_returns_empty_when_no_preferences(self):
        user_no_prefs = User.objects.create_user("noprefs2", password="secret")
        results = match_organizations(user_no_prefs, limit=10)
        assert results == []

    def test_match_jobs_respects_limit(self):
        results = match_jobs(self.user, limit=1)
        assert len(results) <= 1

    def test_match_organizations_respects_limit(self):
        results = match_organizations(self.user, limit=1)
        assert len(results) <= 1


# ---------------------------------------------------------------------------
# preferences_override seam tests (issue #466)
# ---------------------------------------------------------------------------


@override_settings(
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}},
)
class PreferencesOverrideTests(TestCase):
    """``preferences_override`` (issue #466): an in-memory effective document
    drives one search with zero preference-row reads — the stored canonical
    row is neither read nor written.
    """

    def setUp(self):
        self.user = User.objects.create_user("overrideuser", password="secret")
        self.org_public = Organization.objects.create(
            name="PublicCo", funding_round="P", rto_policy="R"
        )
        self.org_private = Organization.objects.create(
            name="StartupCo", funding_round="A", rto_policy="R"
        )
        # The public-only override is only verified by accepted evidence (AC-5).
        make_evidence(self.org_public, "public_status", "Public company")
        self.source = JobSourceCatalog.objects.create(
            name="Synthetic",
            adapter_key="synthetic.v1",
            base_url="https://jobs.example.test",
            enabled=True,
        )
        now = timezone.now()
        self.listing_public = JobListing.all_objects.create(
            source=self.source,
            external_id="pub-1",
            canonical_url="https://jobs.example.test/pub-1",
            employer_name="PublicCo",
            title="Senior Engineer",
            first_seen_at=now - timedelta(days=1),
            last_seen_at=now,
            status=JobListing.Status.ACTIVE,
            organization=self.org_public,
            compensation_min=Decimal(150000),
            compensation_max=Decimal(180000),
            compensation_currency="USD",
            is_remote=True,
        )
        self.listing_private = JobListing.all_objects.create(
            source=self.source,
            external_id="priv-2",
            canonical_url="https://jobs.example.test/priv-2",
            employer_name="StartupCo",
            title="Staff Engineer",
            first_seen_at=now - timedelta(days=1),
            last_seen_at=now,
            status=JobListing.Status.ACTIVE,
            organization=self.org_private,
            compensation_min=Decimal(150000),
            compensation_max=Decimal(180000),
            compensation_currency="USD",
            is_remote=True,
        )
        # Stored document is deliberately permissive: any filtering observed
        # under an override can only have come from the override itself.
        UserPreference.objects.create(
            user=self.user, preferences=preferences(), schema_version=3,
        )

    def _public_only_override(self):
        return preferences(compensation={"require_public_company": True})

    def test_match_jobs_override_filters_without_reading_stored_row(self):
        from unittest import mock

        with mock.patch("crank.services.job_matching.UserPreference") as pref_model:
            results = match_jobs(
                self.user, limit=10,
                preferences_override=self._public_only_override(),
            )
        pref_model.objects.get.assert_not_called()
        listing_ids = [r.listing_id for r in results]
        assert self.listing_public.pk in listing_ids
        assert self.listing_private.pk not in listing_ids

    def test_match_organizations_override_filters_without_reading_stored_row(self):
        from unittest import mock

        with mock.patch("crank.services.job_matching.UserPreference") as pref_model:
            results = match_organizations(
                self.user, limit=10,
                preferences_override=self._public_only_override(),
            )
        pref_model.objects.get.assert_not_called()
        org_ids = [r.organization_id for r in results]
        assert self.org_public.pk in org_ids
        assert self.org_private.pk not in org_ids

    def test_match_jobs_override_ignores_stored_document(self):
        """The override, not the stored row, drives the search: a stored
        document that would exclude everything still yields matches when the
        override is permissive."""
        UserPreference.objects.filter(user=self.user).update(
            preferences=preferences(compensation={"require_public_company": True}),
        )
        results = match_jobs(self.user, limit=10, preferences_override=preferences())
        listing_ids = [r.listing_id for r in results]
        assert self.listing_public.pk in listing_ids
        assert self.listing_private.pk in listing_ids

    def test_match_jobs_override_does_not_write_stored_row(self):
        stored_before = UserPreference.objects.get(user=self.user)
        match_jobs(
            self.user, limit=10,
            preferences_override=self._public_only_override(),
        )
        stored_after = UserPreference.objects.get(user=self.user)
        assert stored_after.preferences == stored_before.preferences
        assert stored_after.revision == stored_before.revision

    def test_get_criteria_override_projects_document_without_db(self):
        from unittest import mock

        with mock.patch("crank.services.job_matching.UserPreference") as pref_model:
            criteria = _get_criteria(self.user, self._public_only_override())
        pref_model.objects.get.assert_not_called()
        assert criteria is not None
        assert criteria.require_public_company is True

    def test_match_jobs_without_override_still_reads_stored_row(self):
        """Control: the default path is unchanged — no override means the
        stored row drives filtering exactly as before."""
        UserPreference.objects.filter(user=self.user).update(
            preferences=preferences(compensation={"require_public_company": True}),
        )
        results = match_jobs(self.user, limit=10)
        listing_ids = [r.listing_id for r in results]
        assert self.listing_public.pk in listing_ids
        assert self.listing_private.pk not in listing_ids


# ---------------------------------------------------------------------------
# Empty-inventory fallback tests
# ---------------------------------------------------------------------------


@override_settings(
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}},
)
class EmptyInventoryTests(TestCase):
    """Test that empty inventory returns empty results, not errors."""

    def setUp(self):
        self.user = User.objects.create_user("emptyuser", password="secret")
        UserPreference.objects.create(
            user=self.user,
            preferences=preferences(),
            schema_version=2,
        )

    def test_match_jobs_empty_inventory(self):
        results = match_jobs(self.user, limit=10)
        assert results == []

    def test_match_organizations_empty_inventory(self):
        results = match_organizations(self.user, limit=10)
        assert results == []


# ---------------------------------------------------------------------------
# Schema validation tests
# ---------------------------------------------------------------------------


class SchemaValidationTests(TestCase):
    """Test that new preference fields are validated correctly."""

    def test_max_in_office_days_range_validation(self):
        from crank.services.preferences import InvalidValueError, validate_value

        with self.assertRaises(InvalidValueError):
            validate_value("work_location.max_in_office_days", "int", 8)
        with self.assertRaises(InvalidValueError):
            validate_value("work_location.max_in_office_days", "int", -1)
        # Valid values
        assert validate_value("work_location.max_in_office_days", "int", 0) == 0
        assert validate_value("work_location.max_in_office_days", "int", 5) == 5
        assert validate_value("work_location.max_in_office_days", "int", None) is None

    def test_require_public_company_bool_validation(self):
        from crank.services.preferences import InvalidValueError, validate_value

        assert validate_value(
            "compensation.require_public_company", "bool", True
        ) is True
        assert validate_value(
            "compensation.require_public_company", "bool", False
        ) is False
        assert validate_value(
            "compensation.require_public_company", "bool", None
        ) is None
        with self.assertRaises(InvalidValueError):
            validate_value(
                "compensation.require_public_company", "bool", "yes"
            )

    def test_default_preferences_has_new_fields(self):
        doc = default_preferences()
        assert "require_public_company" in doc["compensation"]
        assert doc["compensation"]["require_public_company"] is None
        assert "max_in_office_days" in doc["work_location"]
        assert doc["work_location"]["max_in_office_days"] is None

    def test_schema_version_is_3(self):
        from crank.models.preference import SCHEMA_VERSION
        assert SCHEMA_VERSION == 3


class V3CriteriaProjectionTests(TestCase):
    """project_criteria tolerates v3 documents without evaluating the new,
    still-UNSUPPORTED criteria (issue #459 AC-7): no silent backfill of
    minimum_total_compensation into min_salary, and no inference of
    liquidity/cliff/office days from coarse organization labels."""

    def test_minimum_total_compensation_is_not_backfilled_into_min_salary(self):
        criteria = project_criteria(
            preferences(compensation={
                "minimum_salary": None,
                "minimum_total_compensation": 250000,
            }),
            3,
        )
        assert criteria.min_salary is None

    def test_basis_total_does_not_change_min_salary(self):
        criteria = project_criteria(
            preferences(compensation={
                "minimum_salary": 100000,
                "basis": "total",
                "minimum_total_compensation": 250000,
            }),
            3,
        )
        assert criteria.min_salary == Decimal(100000)

    def test_criteria_version_is_3_for_v3_document(self):
        criteria = project_criteria(preferences(), 3)
        assert criteria.criteria_version == 3

    def test_criteria_version_is_2_for_v2_document(self):
        criteria = project_criteria(preferences(), 2)
        assert criteria.criteria_version == 2

    def test_equity_liquidity_required_does_not_change_exclusion_behavior(self):
        """equity_liquidity_required is registered UNSUPPORTED: setting it
        must not exclude a non-public organization, because no code path
        infers liquidity from funding_round."""
        criteria = project_criteria(
            preferences(compensation={"equity_liquidity_required": True}), 3,
        )
        non_public_org = org(funding_round="A")
        assert _org_excluded(non_public_org, criteria) is False


# ---------------------------------------------------------------------------
# API contract tests
# ---------------------------------------------------------------------------


@override_settings(
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}},
)
class RankedAPIContractTests(TestCase):
    """Test the /api/job-matches/ranked/ endpoint contract."""

    def setUp(self):
        self.client = Client()
        self.user = User.objects.create_user("apiuser", password="secret")

    def test_anonymous_requests_are_rejected(self):
        response = self.client.get("/api/job-matches/ranked/")
        self.assertEqual(response.status_code, 302)

    def test_authenticated_returns_json_with_expected_keys(self):
        self.client.force_login(self.user)
        response = self.client.get("/api/job-matches/ranked/")
        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertIn("job_matches", payload)
        self.assertIn("organization_matches", payload)
        self.assertIsInstance(payload["job_matches"], list)
        self.assertIsInstance(payload["organization_matches"], list)

    def test_authenticated_no_preferences_returns_empty(self):
        self.client.force_login(self.user)
        response = self.client.get("/api/job-matches/ranked/")
        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertEqual(payload["job_matches"], [])
        self.assertEqual(payload["organization_matches"], [])


# ---------------------------------------------------------------------------
# Chat orchestrator tool tests
# ---------------------------------------------------------------------------


class ChatToolTests(TestCase):
    """Test the get_matches_for_user tool surface."""

    def test_get_matches_for_user_returns_bounded_results(self):
        from crank.agents.job_search.tools import get_matches_for_user

        user = SimpleNamespace(pk=1)
        fake_job = JobMatchResult(
            listing_id=1, title="Eng", employer_name="Co",
            organization_id=1, organization_name="Co",
            canonical_url="https://example.test/1",
            location_text="SF", is_remote=True, score=50.0,
            reasons=["Public company"],
        )
        fake_org = OrgMatchResult(
            organization_id=1, name="Co", url="https://example.test",
            funding_round="P", rto_policy="R", score=40.0,
            reasons=["Public company"],
        )

        def fake_service(user, limit=25):
            return [fake_job] * limit, [fake_org] * limit

        result = get_matches_for_user(user, limit=5, match_service=fake_service)
        assert len(result["job_matches"]) == 5
        assert len(result["organization_matches"]) == 5
        assert result["job_matches"][0]["listing_id"] == 1
        assert result["job_matches"][0]["reasons"] == ["Public company"]
        assert result["organization_matches"][0]["organization_id"] == 1

    def test_get_matches_for_user_clamps_limit(self):
        from crank.agents.job_search.tools import get_matches_for_user

        user = SimpleNamespace(pk=1)

        def fake_service(user, limit=25):
            return [], []

        result = get_matches_for_user(user, limit=1000, match_service=fake_service)
        # Should not raise; service clamps internally
        assert result["job_matches"] == []


# ---------------------------------------------------------------------------
# Unit tests for helper functions
# ---------------------------------------------------------------------------


class HelperFunctionTests(TestCase):
    """Test internal helper functions for label and reason generation."""

    def test_funding_label_known(self):
        assert _funding_label("A") == "Series A"
        assert _funding_label("P") == "Public"

    def test_funding_label_unknown_code(self):
        assert _funding_label("Z") == "Z"
        assert _funding_label("") == "Unknown"
        assert _funding_label(None) == "Unknown"

    def test_rto_label_known(self):
        assert _rto_label("R") == "Remote"
        assert _rto_label("H") == "Hybrid"
        assert _rto_label("O") == "In-Office"

    def test_rto_label_unknown_code(self):
        assert _rto_label("X") == "X"
        assert _rto_label("") == "Unknown"
        assert _rto_label(None) == "Unknown"

    def test_reasons_from_requirements_public_company(self):
        from crank.agents.jobs.matching import RequirementOutcome, reasons_from_requirements

        outcomes = [RequirementOutcome("compensation.require_public_company", "match", "P", "field", "organization.funding_round")]
        assert "Public company" in reasons_from_requirements(outcomes)

    def test_reasons_from_requirements_remote(self):
        from crank.agents.jobs.matching import RequirementOutcome, reasons_from_requirements

        outcomes = [RequirementOutcome("work_location.modes", "match", "remote", "field", "organization.rto_policy")]
        assert "Remote" in reasons_from_requirements(outcomes)

    def test_reasons_from_requirements_in_office(self):
        from crank.agents.jobs.matching import RequirementOutcome, reasons_from_requirements

        outcomes = [RequirementOutcome("work_location.modes", "match", "in-office", "field", "organization.rto_policy")]
        assert "In-Office" in reasons_from_requirements(outcomes)

    def test_reasons_from_requirements_salary(self):
        from crank.agents.jobs.matching import RequirementOutcome, reasons_from_requirements

        outcomes = [RequirementOutcome("compensation.minimum_salary", "match", 150000, "field", "listing.compensation_min")]
        assert any("Salary" in r for r in reasons_from_requirements(outcomes))

    def test_reasons_from_requirements_vesting(self):
        from crank.agents.jobs.matching import RequirementOutcome, reasons_from_requirements

        outcomes = [RequirementOutcome("vesting.max_cliff_months", "match", 6, "field", "organization.cliff_months")]
        assert "Vesting aligns" in reasons_from_requirements(outcomes)

    def test_reasons_from_requirements_culture(self):
        from crank.agents.jobs.matching import RequirementOutcome, reasons_from_requirements

        outcomes = [RequirementOutcome("culture", "match", "transparent", "field", "listing.description_excerpt")]
        assert any("Culture" in r for r in reasons_from_requirements(outcomes))

    def test_reasons_from_requirements_industry(self):
        from crank.agents.jobs.matching import RequirementOutcome, reasons_from_requirements

        outcomes = [RequirementOutcome("industry", "match", "software", "field", "organization.industry")]
        assert any("Industry" in r for r in reasons_from_requirements(outcomes))

    def test_reasons_from_requirements_skips_unknown_and_mismatch(self):
        from crank.agents.jobs.matching import RequirementOutcome, reasons_from_requirements

        outcomes = [
            RequirementOutcome("compensation.minimum_salary", "match", 150000, "field", "listing.compensation_min"),
            RequirementOutcome("work_location.max_in_office_days", "unknown", None, None, None),
            RequirementOutcome("industry", "mismatch", None, "field", "organization.industry"),
        ]
        reasons = reasons_from_requirements(outcomes)
        assert reasons == ["Salary 150,000+"]

    def test_reasons_from_requirements_bounded_and_deduplicated(self):
        from crank.agents.jobs.matching import RequirementOutcome, reasons_from_requirements

        outcomes = [
            RequirementOutcome("vesting.max_cliff_months", "match", 6, "field", "organization.cliff_months"),
            RequirementOutcome("vesting.max_vesting_months", "match", 48, "field", "organization.vesting_months"),
        ]
        assert reasons_from_requirements(outcomes) == ["Vesting aligns"]

    def test_org_excluded_by_name(self):
        criteria = project_criteria(
            preferences(exclusions={"companies": ["bad co"]}), 2,
        )
        bad_org = org(name="Bad Co")
        assert _org_excluded(bad_org, criteria) is True

    def test_org_excluded_by_industry(self):
        criteria = project_criteria(
            preferences(exclusions={"industries": ["mining"]}), 2,
        )
        mining_org = org(industry="mining")
        assert _org_excluded(mining_org, criteria) is True

    def test_org_excluded_by_public_requirement(self):
        criteria = project_criteria(
            preferences(compensation={"require_public_company": True}), 2,
        )
        private_org = org(funding_round="A")
        assert _org_excluded(private_org, criteria) is True

    def test_org_excluded_by_rto_ceiling(self):
        criteria = project_criteria(
            preferences(work_location={"max_in_office_days": 2}), 2,
        )
        in_office_org = org(rto_policy="O")
        assert _org_excluded(in_office_org, criteria) is True

    def test_org_not_excluded_no_filters(self):
        criteria = project_criteria(preferences(), 2)
        a_org = org()
        assert _org_excluded(a_org, criteria) is False

    def test_org_rto_none_is_unverified(self):
        criteria = project_criteria(
            preferences(work_location={"max_in_office_days": 2}), 2,
        )
        # An org with no stated RTO policy cannot verify the hard ceiling, so it
        # is excluded as unverified rather than assumed to pass.
        no_rto_org = org(rto_policy=None)
        assert _org_excluded(no_rto_org, criteria) is True

    def test_get_criteria_returns_none_for_no_user(self):
        from crank.models.preference import UserPreference
        user = SimpleNamespace(pk=999999)
        # Patch UserPreference.objects.get to raise DoesNotExist
        original_get = UserPreference.objects.get
        try:
            def raise_does_not_exist(**kwargs):
                raise UserPreference.DoesNotExist()
            UserPreference.objects.get = raise_does_not_exist
            result = _get_criteria(user)
            assert result is None
        finally:
            UserPreference.objects.get = original_get


class ReasonsFromStoredFactorsTests(TestCase):
    """Test the _reasons_from_stored_factors helper in views."""

    def test_none_factors(self):
        from crank.views.job_matches import _reasons_from_stored_factors
        assert _reasons_from_stored_factors(None) == []

    def test_empty_list(self):
        from crank.views.job_matches import _reasons_from_stored_factors
        assert _reasons_from_stored_factors([]) == []

    def test_non_list_factors(self):
        from crank.views.job_matches import _reasons_from_stored_factors
        assert _reasons_from_stored_factors("not a list") == []

    def test_non_dict_factor(self):
        from crank.views.job_matches import _reasons_from_stored_factors
        assert _reasons_from_stored_factors(["not a dict"]) == []

    def _req(self, path, observed, status="match"):
        return {
            "path": path,
            "status": status,
            "observed": observed,
            "source_kind": "field",
            "source_id": "x",
            "scope_ok": True,
        }

    def test_salary_requirement(self):
        from crank.views.job_matches import _reasons_from_stored_factors
        reasons = _reasons_from_stored_factors([self._req("compensation.minimum_salary", 150000)])
        assert reasons == ["Salary 150,000+"]

    def test_work_location_requirement(self):
        from crank.views.job_matches import _reasons_from_stored_factors
        reasons = _reasons_from_stored_factors([self._req("work_location.modes", "remote")])
        assert "Remote" in reasons

    def test_vesting_requirement(self):
        from crank.views.job_matches import _reasons_from_stored_factors
        reasons = _reasons_from_stored_factors([self._req("vesting.max_cliff_months", 6)])
        assert "Vesting aligns" in reasons

    def test_culture_requirement(self):
        from crank.views.job_matches import _reasons_from_stored_factors
        reasons = _reasons_from_stored_factors([self._req("culture", "transparent")])
        assert any("Culture" in r for r in reasons)

    def test_industry_requirement(self):
        from crank.views.job_matches import _reasons_from_stored_factors
        reasons = _reasons_from_stored_factors([self._req("industry", "software")])
        assert any("Industry" in r for r in reasons)

    def test_public_company_requirement(self):
        from crank.views.job_matches import _reasons_from_stored_factors
        reasons = _reasons_from_stored_factors([self._req("compensation.require_public_company", "P")])
        assert "Public company" in reasons

    def test_unknown_requirement_produces_no_reason(self):
        from crank.views.job_matches import _reasons_from_stored_factors
        reasons = _reasons_from_stored_factors([self._req("work_location.max_in_office_days", None, status="unknown")])
        assert reasons == []

    def test_reasons_bounded_to_six(self):
        from crank.views.job_matches import _reasons_from_stored_factors
        requirements = [self._req("culture", f"t{i}") for i in range(10)]
        reasons = _reasons_from_stored_factors(requirements)
        assert len(reasons) <= 6


# ---------------------------------------------------------------------------
# Ranked API contract tests with matches
# ---------------------------------------------------------------------------


@override_settings(
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}},
)
class RankedAPIWithMatchesTests(TestCase):
    """Test the ranked endpoint with actual match data."""

    def setUp(self):
        self.client = Client()
        self.user = User.objects.create_user("rankuser", password="secret")
        self.org = Organization.objects.create(
            name="RankedCo", funding_round="P", rto_policy="R",
        )
        self.source = JobSourceCatalog.objects.create(
            name="Synthetic", adapter_key="synthetic.v1",
            base_url="https://jobs.example.test", enabled=True,
        )
        now = timezone.now()
        self.job = JobListing.all_objects.create(
            source=self.source,
            external_id="rank-1",
            canonical_url="https://jobs.example.test/rank-1",
            employer_name="RankedCo",
            title="Engineer",
            first_seen_at=now - timedelta(days=1),
            last_seen_at=now,
            status=JobListing.Status.ACTIVE,
            organization=self.org,
            compensation_min=Decimal(150000),
            compensation_max=Decimal(180000),
            compensation_currency="USD",
            is_remote=True,
        )
        self.pref = UserPreference.objects.create(
            user=self.user,
            preferences=preferences(
                compensation={"minimum_salary": 100000, "currency": "USD"},
            ),
            schema_version=2,
        )

    def test_ranked_returns_matches(self):
        self.client.force_login(self.user)
        response = self.client.get("/api/job-matches/ranked/")
        self.assertEqual(response.status_code, 200)
        payload = response.json()
        assert len(payload["job_matches"]) > 0
        assert len(payload["organization_matches"]) > 0
        job = payload["job_matches"][0]
        assert "listing_id" in job
        assert "title" in job
        assert "score" in job
        assert "reasons" in job
        assert "factors" in job

    def test_ranked_with_limit(self):
        self.client.force_login(self.user)
        response = self.client.get("/api/job-matches/ranked/?limit=1")
        self.assertEqual(response.status_code, 200)
        payload = response.json()
        assert len(payload["job_matches"]) <= 1

    def test_ranked_invalid_limit(self):
        self.client.force_login(self.user)
        response = self.client.get("/api/job-matches/ranked/?limit=abc")
        self.assertEqual(response.status_code, 200)
        payload = response.json()
        # Should fall back to default limit
        assert "job_matches" in payload


class PrioritiesMetTests(TestCase):
    """The company view's one figure: confirmed company-decidable priorities (issue #584)."""

    def outcome(self, path, status, scope_ok=True):
        return RequirementOutcome(path, status, None, None, None, scope_ok=scope_ok)

    def test_the_company_level_paths_are_the_ones_with_a_company_source(self):
        self.assertEqual(COMPANY_LEVEL_PATHS, frozenset(_EVIDENCE_FIELD_KEY))
        self.assertEqual(len(COMPANY_LEVEL_PATHS), 6)

    def test_truth_table(self):
        outcomes = [
            self.outcome("funding_stage", "match"),
            self.outcome("work_location.modes", "match", scope_ok=False),
            self.outcome("work_location.countries", "mismatch"),
            self.outcome("compensation.require_public_company", "unknown"),
            # Decided for each job: neither met nor counted, whatever its status.
            self.outcome("compensation.minimum_salary", "match"),
            self.outcome("industry", "unknown"),
        ]
        self.assertEqual(priorities_met(outcomes), {"met": 1, "counted": 4})

    def test_nothing_counted_is_none(self):
        self.assertIsNone(priorities_met([]))
        self.assertIsNone(priorities_met([self.outcome("industry", "match"), self.outcome("culture", "unknown")]))

    def test_the_other_paths_can_never_be_decided_for_a_company(self):
        organization = Organization.objects.create(
            name="Everything", rto_policy="H", funding_round="B", public=True,
            accelerated_vesting=True, url="https://everything.example.test",
        )
        for field_key, value in (
            ("public_status", "Public"), ("rto_policy", "Hybrid"), ("locations", "United States"),
            ("funding_round", "Series B"), ("accelerated_vesting", "Yes"),
        ):
            make_evidence(organization, field_key, value)
        criteria = JobCriteria(
            min_salary=Decimal(100000), equity_minimum=0.1, require_public_company=True,
            work_modes=frozenset({"hybrid"}), countries=frozenset({"us"}), regions=frozenset({"north america"}),
            remote_friendly=True, max_in_office_days=3, industries=frozenset({"software"}),
            funding_stages=frozenset({"B"}), max_cliff_months=12, max_vesting_months=48,
            prefer_accelerated=True, culture_tags=frozenset({"collaborative"}),
        )
        outcomes = {o.path: o for o in evaluate_org_requirements(organization, criteria, {})}
        self.assertEqual(set(outcomes), set(REQUIREMENT_ORDER))
        undecidable = set(REQUIREMENT_ORDER) - COMPANY_LEVEL_PATHS
        self.assertEqual(len(undecidable), 8)
        for path in undecidable:
            with self.subTest(path=path):
                self.assertEqual(outcomes[path].status, "unknown")


@override_settings(CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}})
class OrganizationOrderTests(TestCase):
    """The ranked company list follows the company view's figure (issue #584b).

    Replaces the scorer's tests: each case the old scorer pinned (funding,
    work location, vesting, ratings, nothing set) is re-expressed as an
    order or a figure.
    """

    def setUp(self):
        self.user = User.objects.create_user("orderreader", password="secret")

    def prefer(self, **overrides):
        UserPreference.objects.create(user=self.user, preferences=preferences(**overrides), schema_version=3)

    def company(self, name, *evidence, **fields):
        fields.setdefault("status", 1)
        fields.setdefault("public", True)
        organization = Organization.objects.create(name=name, **fields)
        for field_key, value in evidence:
            make_evidence(organization, field_key, value)
        return organization

    def rank(self, ratings=None, **kwargs):
        from unittest import mock

        ratings = ratings or {}
        with mock.patch(
            "crank.services.job_matching._company_score", side_effect=lambda o: ratings.get(o.name)
        ):
            return match_organizations(self.user, limit=25, **kwargs)

    def test_a_saved_country_matches_company_locations_by_whole_words(self):
        """Issue #645: "US" is not inside "Brussels", and "United States" is the US."""
        self.prefer(work_location={"countries": ["US"]})
        self.company("Brussels", ("locations", "Brussels, Belgium"))
        self.company("Spelled", ("locations", "Boston, United States"))
        rows = self.rank()
        self.assertEqual([r.name for r in rows], ["Spelled", "Brussels"])
        self.assertEqual([r.priorities_met["met"] for r in rows], [1, 0])

    def test_funding_stage_earns_the_priority(self):
        self.prefer(funding_stage=["B"])
        self.company("Match", ("funding_round", "Series B"))
        self.company("Miss", ("funding_round", "Series A"))
        rows = self.rank()
        self.assertEqual(rows[0].name, "Match")
        self.assertEqual(rows[0].priorities_met, {"met": 1, "counted": 1})
        self.assertEqual(rows[1].priorities_met, {"met": 0, "counted": 1})

    def test_work_location_and_vesting_earn_their_priorities(self):
        self.prefer(work_location={"modes": ["remote"]}, vesting={"prefer_accelerated": True})
        self.company("Both", ("rto_policy", "Remote"), ("accelerated_vesting", "Yes"))
        self.company("One", ("rto_policy", "Remote"))
        self.company("None")
        rows = self.rank()
        self.assertEqual([r.name for r in rows], ["Both", "One", "None"])
        self.assertEqual([r.priorities_met["met"] for r in rows], [2, 1, 0])
        self.assertEqual({r.priorities_met["counted"] for r in rows}, {2})

    def test_most_priorities_met_first_whatever_the_rating(self):
        self.prefer(funding_stage=["B"], work_location={"modes": ["hybrid"]})
        self.company("TwoUnrated", ("funding_round", "Series B"), ("rto_policy", "Hybrid"))
        self.company("OneLoved", ("funding_round", "Series B"))
        rows = self.rank(ratings={"OneLoved": 5.0})
        self.assertEqual([r.name for r in rows], ["TwoUnrated", "OneLoved"])

    def test_ties_break_by_rating_unknown_last_then_id(self):
        self.prefer(funding_stage=["B"])
        evidence_b = ("funding_round", "Series B")
        first = self.company("FirstUnrated", evidence_b)
        low = self.company("Low", evidence_b)
        high = self.company("High", evidence_b)
        second = self.company("SecondUnrated", evidence_b)
        rows = self.rank(ratings={"Low": 2.5, "High": 4.5})
        self.assertEqual(
            [r.organization_id for r in rows], [high.pk, low.pk, first.pk, second.pk]
        )

    def test_a_rating_is_not_part_of_the_figure(self):
        self.prefer(funding_stage=["B"])
        self.company("Loved", ("funding_round", "Series A"))
        rows = self.rank(ratings={"Loved": 5.0})
        self.assertEqual(rows[0].priorities_met, {"met": 0, "counted": 1})
        self.assertEqual(rows[0].score, 0.0)

    def test_score_and_fit_score_are_the_share_met_rounded(self):
        self.prefer(funding_stage=["B"], work_location={"modes": ["hybrid"], "countries": ["us"]})
        self.company("OfThree", ("funding_round", "Series B"))
        row = self.rank()[0]
        self.assertEqual(row.priorities_met, {"met": 1, "counted": 3})
        self.assertEqual(row.score, 33.3)
        self.assertEqual(row.fit_score, 33.3)

    def test_only_per_job_priorities_leave_the_figure_null_and_the_score_numeric(self):
        self.prefer(compensation={"minimum_salary": 100000, "currency": "USD"})
        self.company("Zed")
        self.company("Alpha")
        rows = self.rank()
        self.assertEqual([r.name for r in rows], ["Zed", "Alpha"])  # id order
        for row in rows:
            self.assertIsNone(row.priorities_met)
            self.assertEqual(row.score, 0.0)
            self.assertEqual(row.fit_score, 0.0)

    def test_the_hard_filter_and_the_cap_are_unchanged(self):
        self.prefer(exclusions={"companies": ["Banned"]}, funding_stage=["B"])
        self.company("Banned", ("funding_round", "Series B"))
        for number in range(30):
            self.company(f"Co{number:02d}", ("funding_round", "Series B"))
        rows = self.rank()
        self.assertEqual(len(rows), 25)
        self.assertNotIn("Banned", [r.name for r in rows])

    def test_the_ranked_api_carries_the_figure_in_order(self):
        self.prefer(funding_stage=["B"], work_location={"modes": ["hybrid"]})
        self.company("Both", ("funding_round", "Series B"), ("rto_policy", "Hybrid"))
        self.company("Neither")
        self.client.force_login(self.user)
        rows = self.client.get("/api/job-matches/ranked/").json()["organization_matches"]
        self.assertEqual([r["name"] for r in rows], ["Both", "Neither"])
        self.assertEqual(rows[0]["priorities_met"], {"met": 2, "counted": 2})
        self.assertEqual(rows[0]["score"], 100.0)
        self.assertEqual(rows[0]["fit_score"], 100.0)
        self.assertEqual(rows[1]["priorities_met"], {"met": 0, "counted": 2})
        self.assertEqual(rows[1]["score"], 0.0)

    def test_the_ranked_api_null_figure_keeps_a_numeric_score(self):
        self.prefer(compensation={"minimum_salary": 100000, "currency": "USD"})
        self.company("Solo")
        self.client.force_login(self.user)
        row = self.client.get("/api/job-matches/ranked/").json()["organization_matches"][0]
        self.assertIsNone(row["priorities_met"])
        self.assertEqual(row["score"], 0.0)

    def test_the_panel_row_and_the_company_view_print_the_same_figure(self):
        self.prefer(funding_stage=["B"], work_location={"modes": ["remote"]})
        acme = self.company("Acme", ("funding_round", "Series B"), ("rto_policy", "Hybrid"))
        self.client.force_login(self.user)
        row = self.client.get("/api/job-matches/ranked/").json()["organization_matches"][0]
        view = self.client.get(f"/api/organizations/{acme.pk}/fit/").json()
        self.assertEqual(row["priorities_met"], {"met": 1, "counted": 2})
        self.assertEqual(row["priorities_met"], view["priorities_met"])

    def test_the_assistant_tool_rows_carry_the_figure(self):
        from crank.agents.job_search.tools import get_matches_for_user

        self.prefer(funding_stage=["B"])
        self.company("Tooled", ("funding_round", "Series B"))
        rows = get_matches_for_user(self.user)["organization_matches"]
        self.assertEqual(rows[0]["priorities_met"], {"met": 1, "counted": 1})
        self.assertEqual(rows[0]["score"], 100.0)

    def test_rows_flag_which_requirements_the_figure_counts(self):
        from crank.agents.job_search.tools import get_matches_for_user

        self.prefer(
            funding_stage=["B"],
            compensation={"minimum_salary": 100000, "currency": "USD"},
            industry=["fintech"],
        )
        self.company("Flagged", ("funding_round", "Series B"))
        expected = {"funding_stage": True, "compensation.minimum_salary": False, "industry": False}
        service_flags = {r["path"]: r["counted"] for r in self.rank()[0].requirements}
        self.assertEqual(service_flags, expected)
        self.client.force_login(self.user)
        api = self.client.get("/api/job-matches/ranked/").json()["organization_matches"][0]
        self.assertEqual({r["path"]: r["counted"] for r in api["requirements"]}, expected)
        tool = get_matches_for_user(self.user)["organization_matches"][0]
        self.assertEqual({r["path"]: r["counted"] for r in tool["requirements"]}, expected)
        # The flag agrees with the figure: only the counted row is in "of m".
        self.assertEqual(api["priorities_met"], {"met": 1, "counted": 1})

    def test_the_assistant_tool_tolerates_an_injected_row_without_the_figure(self):
        from crank.agents.job_search.tools import get_matches_for_user

        injected = SimpleNamespace(
            organization_id=1, name="Injected", url="", funding_round="", rto_policy="",
            score=1.0, fit_score=1.0, company_score=None, coverage=0.0, requirements=[],
            unsupported=[], evidence_ids=[], reasons=[],
        )
        rows = get_matches_for_user(self.user, match_service=lambda user, limit: ([], [injected]))
        self.assertIsNone(rows["organization_matches"][0]["priorities_met"])


# ---------------------------------------------------------------------------
# Bounded relaxation preview (issue #476)
# ---------------------------------------------------------------------------


class RelaxationPreviewTests(TestCase):
    """The zero-match relaxation probe: bounded, deterministic, read-only."""

    def setUp(self):
        self.user = User.objects.create_user("probeuser", password="secret")

    def make_criteria(self, **overrides):
        doc = preferences(**overrides)
        return project_criteria(doc, 2), doc

    def test_no_preferences_returns_none(self):
        from crank.services.job_matching import relaxation_preview

        assert relaxation_preview(self.user) is None

    def test_zero_probe_cap_returns_none(self):
        from crank.services.job_matching import relaxation_preview

        UserPreference.objects.create(
            user=self.user,
            preferences=preferences(exclusions={"companies": ["acme"]}),
            schema_version=2,
        )
        listings = [listing(1), listing(2)]
        assert relaxation_preview(self.user, max_probes=0, queryset=listings) is None

    def test_baseline_nonzero_returns_none(self):
        """Nothing to explain when matching already yields results."""
        from crank.services.job_matching import relaxation_preview

        UserPreference.objects.create(
            user=self.user, preferences=preferences(), schema_version=2
        )
        listings = [listing(1)]
        assert relaxation_preview(self.user, queryset=listings) is None

    def test_first_beneficial_constraint_is_exclusions(self):
        from crank.services.job_matching import relaxation_preview

        UserPreference.objects.create(
            user=self.user,
            preferences=preferences(exclusions={"companies": ["acme"]}),
            schema_version=2,
        )
        listings = [listing(1), listing(2), listing(3)]
        preview = relaxation_preview(self.user, queryset=listings)
        assert preview is not None
        assert preview["field"] == "exclusions"
        assert preview["label"] == "Removing excluded companies (currently acme)"
        assert preview["added_count"] == 3

    def test_first_beneficial_constraint_is_work_location(self):
        """Work location is probed before exclusions and wins when it helps."""
        from crank.services.job_matching import relaxation_preview

        UserPreference.objects.create(
            user=self.user,
            preferences=preferences(work_location={"max_in_office_days": 0}),
            schema_version=2,
        )
        in_office = org(rto_policy="O")
        listings = [
            listing(pk, organization=in_office, is_remote=False) for pk in (1, 2)
        ]
        preview = relaxation_preview(self.user, queryset=listings)
        assert preview is not None
        assert preview["field"] == "work_location"
        assert preview["label"] == "Broadening work location (at most 0 in-office days)"
        assert preview["added_count"] == 2

    def test_probe_cap_limits_probes(self):
        """A cap of one stops after the work-location probe and returns None."""
        from crank.services.job_matching import relaxation_preview

        # Work location is set but relaxing it cannot help (remote orgs pass
        # already); exclusions would help, but the cap stops before probing it.
        UserPreference.objects.create(
            user=self.user,
            preferences=preferences(
                work_location={"modes": ["remote"]},
                exclusions={"companies": ["acme"]},
            ),
            schema_version=2,
        )
        listings = [listing(1), listing(2)]
        assert relaxation_preview(self.user, max_probes=1, queryset=listings) is None
        # Raising the cap lets the exclusions probe run and win.
        preview = relaxation_preview(self.user, max_probes=2, queryset=listings)
        assert preview is not None
        assert preview["field"] == "exclusions"

    def test_added_count_respects_limit(self):
        from crank.services.job_matching import MAX_MATCH_RESULTS, relaxation_preview

        UserPreference.objects.create(
            user=self.user,
            preferences=preferences(exclusions={"companies": ["acme"]}),
            schema_version=2,
        )
        listings = [listing(1), listing(2), listing(3), listing(4), listing(5)]
        preview = relaxation_preview(self.user, limit=3, queryset=listings)
        assert preview is not None
        assert preview["added_count"] == 3
        assert preview["added_count"] <= MAX_MATCH_RESULTS

    def test_unset_constraints_are_not_probed(self):
        """Probes only run for constraints the user actually set."""
        from crank.services.job_matching import relaxation_preview

        UserPreference.objects.create(
            user=self.user,
            preferences=preferences(exclusions={"companies": ["acme"]}),
            schema_version=2,
        )
        listings = [listing(1)]
        # minimum_salary and work_location are unset; they are skipped, so a
        # cap of 1 is enough to reach the exclusions probe.
        preview = relaxation_preview(self.user, max_probes=1, queryset=listings)
        assert preview is not None
        assert preview["field"] == "exclusions"

    def test_relaxed_criteria_never_touches_saved_preferences(self):
        """The probe relaxes an in-memory copy; the saved document is intact."""
        from crank.services.job_matching import _relaxed_criteria

        criteria, doc = self.make_criteria(
            work_location={"modes": ["remote"], "max_in_office_days": 0},
            exclusions={"companies": ["acme"]},
            compensation={"minimum_salary": 90000},
        )
        relaxed = _relaxed_criteria(criteria, "work_location")
        assert relaxed.work_modes == frozenset()
        assert relaxed.countries == frozenset()
        assert relaxed.max_in_office_days is None
        assert criteria.work_modes == frozenset({"remote"})
        assert criteria.max_in_office_days == 0
        assert criteria.excluded_companies == frozenset({"acme"})
        assert criteria.min_salary == Decimal(90000)
        assert doc["work_location"]["modes"] == ["remote"]


@override_settings(
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}},
)
class CrossSurfaceReasonTests(TestCase):
    """AC-1: one fixture produces identical reasons across service and chat tool."""

    def setUp(self):
        self.user = User.objects.create_user("crosssurface", password="secret")
        self.org = Organization.objects.create(
            name="PublicCo", funding_round="P", rto_policy="R",
        )
        # A verified fact: reasons restate only facts whose evidence carries
        # no qualifier (issue #473), and a never-verified row reads as stale.
        self.evidence = make_evidence(self.org, "public_status", "Public company")
        CompanyFieldEvidence.objects.filter(pk=self.evidence.pk).update(
            last_verified_at=timezone.now()
        )
        self.source = JobSourceCatalog.objects.create(
            name="Synthetic", adapter_key="synthetic.v1",
            base_url="https://jobs.example.test", enabled=True,
        )
        now = timezone.now()
        self.listing = JobListing.all_objects.create(
            source=self.source, external_id="cross-1",
            canonical_url="https://jobs.example.test/cross-1",
            employer_name="PublicCo", title="Engineer",
            first_seen_at=now - timedelta(days=1), last_seen_at=now,
            status=JobListing.Status.ACTIVE, organization=self.org,
            compensation_min=Decimal(150000), compensation_max=Decimal(180000),
            compensation_currency="USD", is_remote=True,
        )
        UserPreference.objects.create(
            user=self.user,
            preferences=preferences(
                compensation={"minimum_salary": 100000, "currency": "USD", "require_public_company": True},
            ),
            schema_version=3,
        )

    def test_service_and_tool_reasons_are_identical(self):
        from crank.agents.job_search.tools import get_matches_for_user

        job_results = match_jobs(self.user, limit=10)
        service_reasons = {r.listing_id: r.reasons for r in job_results}

        tool = get_matches_for_user(self.user, limit=10)
        tool_reasons = {r["listing_id"]: r["reasons"] for r in tool["job_matches"]}

        assert service_reasons == tool_reasons
        assert service_reasons[self.listing.pk] == ["Salary 150,000+", "Public company"]

    def test_every_surface_withholds_the_reason_for_a_stale_or_replaced_fact(self):
        """A stale or replaced fact is not restated as a bare reason on any
        user-facing surface; the chip carries the date or the change. What an
        accepted, current source says in prose keeps its reason."""
        from crank.agents.job_search.tools import get_matches_for_user

        kept = ["Salary 150,000+", "Public company"]
        cases = [
            ("stale", {"last_verified_at": None}, ["Salary 150,000+"]),
            ("stale", {"last_verified_at": timezone.now() - timedelta(days=400)},
             ["Salary 150,000+"]),
            ("sourced", {"value_text": "Publicly listed on NASDAQ"}, kept),
            ("superseded", {"state": CompanyFieldEvidence.State.SUPERSEDED},
             ["Salary 150,000+"]),
        ]
        self.client.force_login(self.user)
        for state, change, expected in cases:
            with self.subTest(state=state):
                CompanyFieldEvidence.objects.filter(pk=self.evidence.pk).update(
                    value_text="Public company", last_verified_at=timezone.now(),
                    state=CompanyFieldEvidence.State.ACCEPTED,
                )
                service = match_jobs(self.user, limit=10)[0]
                assert service.reasons == ["Salary 150,000+", "Public company"]
                requirements = [dict(r) for r in service.requirements]
                CompanyFieldEvidence.objects.filter(pk=self.evidence.pk).update(**change)

                if state == "superseded":
                    # Only a stored outcome can still cite a replaced row.
                    from crank.services.company_evidence import (
                        annotate_requirement_evidence, unqualified_reasons,
                    )
                    annotated = annotate_requirement_evidence([requirements])[0]
                    surfaces = [unqualified_reasons(service.reasons, annotated)]
                else:
                    tool = get_matches_for_user(self.user, limit=10)["job_matches"][0]
                    ranked = self.client.get("/api/job-matches/ranked/").json()["job_matches"][0]
                    annotated = ranked["requirements"]
                    surfaces = [tool["reasons"], ranked["reasons"]]
                public = next(
                    r for r in annotated if r["path"] == "compensation.require_public_company"
                )
                assert public["evidence_status"]["state"] == state
                for reasons in surfaces:
                    assert reasons == expected

    def test_a_reason_another_unqualified_requirement_still_gives_is_kept(self):
        from crank.services.company_evidence import unqualified_reasons

        requirements = [
            {"path": "work_location.modes", "status": "match", "observed": "remote",
             "source_kind": "evidence", "source_id": 1,
             "evidence_status": {"state": "stale"}},
            {"path": "work_location.modes", "status": "match", "observed": "remote",
             "source_kind": "field", "source_id": "listing.is_remote",
             "evidence_status": None},
            "not-a-dict",
        ]
        assert unqualified_reasons(["Remote", "Hand-written"], requirements) == [
            "Remote", "Hand-written",
        ]
        assert unqualified_reasons(["Remote", "Hand-written"], requirements[:1]) == ["Hand-written"]
        assert unqualified_reasons(None, None) == []
