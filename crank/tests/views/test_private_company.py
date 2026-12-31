# Copyright (c) 2024 Isaac Adams
# Licensed under the MIT License. See LICENSE file in the project root for full license information.
"""``Organization.public`` means publicly traded, never visibility (issue #561)."""

from unittest import mock

from django.contrib import admin
from django.contrib.auth.models import User
from django.core.cache import cache
from django.db import connection
from django.test import RequestFactory, TestCase, override_settings
from django.test.utils import CaptureQueriesContext
from django.urls import reverse
from django.utils import timezone

from crank.models.company_profile import CompanyFieldEvidence
from crank.models.organization import Organization
from crank.models.preference import UserPreference, default_preferences
from crank.models.score import Score, ScoreAlgorithm, ScoreAlgorithmWeight, ScoreType
from crank.services import job_matching
from crank.settings.base import DEFAULT_ALGORITHM_ID

LOCMEM = {"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}}


@override_settings(CACHES=LOCMEM)
class PrivateCompanyPagesTests(TestCase):
    def setUp(self):
        cache.clear()
        ScoreAlgorithm.objects.create(
            id=DEFAULT_ALGORITHM_ID, name="Default", description_content="test.md", status=1
        )
        score_type = ScoreType.objects.create(name="Culture")
        ScoreAlgorithmWeight.objects.create(
            algorithm_id=DEFAULT_ALGORITHM_ID, type_id=score_type.id, weight=1.0
        )
        self.private = Organization.objects.create(name="Private Co", public=False)
        self.sources = [
            Organization.objects.create(
                name=f"Rating Source {public}", gives_ratings=True, public=public
            )
            for public in (True, False)
        ]
        Score.objects.create(
            source=self.sources[0], target=self.private, type=score_type, score=4.0
        )
        User.objects.create_user("reader", password="secret")

    def page_statuses(self, organization):
        return [
            self.client.get(reverse(name, kwargs={"pk": organization.pk})).status_code
            for name in ("organization-detail", "organization-scores")
        ] + [self.client.get(f"/api/organizations/{organization.pk}/provenance/").status_code]

    def test_private_company_is_ranked_and_has_a_company_page(self):
        response = self.client.get(reverse("index") + f"algo/{DEFAULT_ALGORITHM_ID}/")
        ranked = {row["id"] for row in response.context_data["top_organization_list"]}
        self.assertIn(self.private.pk, ranked)
        self.assertEqual(self.page_statuses(self.private), [200, 200, 200])

    def test_rating_sources_have_a_company_page_whatever_public_says(self):
        self.client.login(username="reader", password="secret")
        for source in self.sources:
            with self.subTest(public=source.public):
                self.assertEqual(self.page_statuses(source), [200, 200, 200])
                self.assertEqual(
                    self.client.get(
                        reverse("organization-fit", args=[source.pk])
                    ).status_code,
                    200,
                )


@override_settings(CACHES=LOCMEM)
class RankedCandidateWindowTests(TestCase):
    """The ranked list's read bound does not shrink with ``limit`` (issue #561)."""

    def setUp(self):
        cache.clear()
        score_type = ScoreType.objects.create(name="Culture")
        source = Organization.objects.create(name="Source", gives_ratings=True)
        for number in range(43):
            Organization.objects.create(name=f"Company {number}", public=number % 4 != 0)
        # More than 40 active organizations, and the newest is the best match.
        self.newest = Organization.objects.create(name="Newest Co")
        Score.objects.create(source=source, target=self.newest, type=score_type, score=5.0)
        self.reader = User.objects.create_user("reader", password="secret")
        self.client.force_login(self.reader)

    def ranked_ids(self, **preference_sections):
        document = default_preferences()
        for section, values in preference_sections.items():
            document[section].update(values)
        UserPreference.objects.create(user=self.reader, preferences=document, schema_version=2)
        response = self.client.get("/api/job-matches/ranked/?limit=10")
        return [row["organization_id"] for row in response.json()["organization_matches"]]

    def test_newest_best_match_is_listed_first_in_a_short_list(self):
        ids = self.ranked_ids()
        self.assertEqual(len(ids), 10)
        self.assertEqual(ids[0], self.newest.pk)

    def test_reader_requiring_a_public_company_is_given_the_newest_one(self):
        now = timezone.now()
        CompanyFieldEvidence.objects.create(
            organization=self.newest,
            field_key="public_status",
            value_text="Public company",
            source_url="https://example.test/evidence",
            source_domain="example.test",
            observed_at=now,
            validation_version="1",
            extractor_version="1",
            state=CompanyFieldEvidence.State.ACCEPTED,
        )
        ids = self.ranked_ids(compensation={"require_public_company": True})
        self.assertEqual(ids, [self.newest.pk])

    def test_candidates_are_the_first_hundred_by_id_whatever_the_limit(self):
        for number in range(56):
            Organization.objects.create(name=f"Later {number}")
        first_hundred = set(
            Organization.objects.order_by("pk").values_list("pk", flat=True)[:100]
        )
        document = default_preferences()
        with mock.patch.object(job_matching, "_resolve_evidence", return_value={}) as evidence:
            with CaptureQueriesContext(connection) as queries:
                job_matching.match_organizations(
                    self.reader, limit=1, preferences_override=document
                )
        self.assertEqual(set(evidence.call_args.args[0]), first_hundred)
        # SQLite returns id order unasked and MySQL need not, so check the query.
        self.assertIn("ORDER BY", queries.captured_queries[0]["sql"])


class PublicFlagHelpTextTests(TestCase):
    def test_admin_says_the_flag_is_not_visibility(self):
        request = RequestFactory().get("/")
        request.user = User.objects.create_superuser("admin", "a@example.test", "secret")
        model_admin = admin.site._registry[Organization]
        form = model_admin.get_form(request)
        help_text = form.base_fields["public"].help_text
        self.assertIn("publicly traded", help_text)
        self.assertIn("use status", help_text)
