# Copyright (c) 2024 Isaac Adams
# Licensed under the MIT License. See LICENSE file in the project root for full license information.
"""``Organization.public`` means publicly traded, never visibility (issue #561)."""

from django.contrib import admin
from django.contrib.auth.models import User
from django.core.cache import cache
from django.test import RequestFactory, TestCase, override_settings
from django.urls import reverse

from crank.models.organization import Organization
from crank.models.score import Score, ScoreAlgorithm, ScoreAlgorithmWeight, ScoreType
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
                    self.client.get(f"/?company={source.pk}").status_code, 200
                )
                self.assertEqual(
                    self.client.get(
                        reverse("organization-fit", args=[source.pk])
                    ).status_code,
                    200,
                )


class PublicFlagHelpTextTests(TestCase):
    def test_admin_says_the_flag_is_not_visibility(self):
        request = RequestFactory().get("/")
        request.user = User.objects.create_superuser("admin", "a@example.test", "secret")
        model_admin = admin.site._registry[Organization]
        form = model_admin.get_form(request)
        help_text = form.base_fields["public"].help_text
        self.assertIn("publicly traded", help_text)
        self.assertIn("use status", help_text)
