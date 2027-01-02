# Copyright (c) 2024 Isaac Adams
# Licensed under the MIT License. See LICENSE file in the project root for full license information.
"""Tests for the read-only place_reading_report command (issue #645)."""
from datetime import timedelta
from io import StringIO
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.core.management import call_command
from django.db import connection
from django.test import TestCase
from django.test.utils import CaptureQueriesContext
from django.utils import timezone

from crank.agents.jobs import matching
from crank.models.company_profile import CompanyFieldEvidence
from crank.models.job import JobListing, JobSourceCatalog
from crank.models.organization import Organization
from crank.models.preference import UserPreference, default_preferences

LOCATIONS = CompanyFieldEvidence.FieldKey.LOCATIONS


def run():
    out = StringIO()
    call_command("place_reading_report", stdout=out)
    return out.getvalue()


def counts(text):
    return dict(line.split("=") for line in text.splitlines()[1:])


def reader(username, *, countries=(), regions=(), excluded=(), hard=False):
    user = get_user_model().objects.create_user(username=username)
    document = default_preferences()
    document["work_location"]["countries"] = list(countries)
    document["geography"]["regions"] = list(regions)
    document["exclusions"]["locations"] = list(excluded)
    document["importance"] = {"work_location.countries": 1.0} if hard else {}
    UserPreference.objects.create(user=user, preferences=document)
    return user


def company(name, location=None, *, scope=None):
    organization = Organization.objects.create(name=name, status=1, public=True)
    if location is not None:
        CompanyFieldEvidence.objects.create(
            organization=organization,
            field_key=LOCATIONS,
            value_text=location,
            scope_json=scope or {},
            source_url="https://report.example.test/about",
            source_domain="report.example.test",
            observed_at=timezone.now(),
            validation_version="v1",
            extractor_version="v1",
            state=CompanyFieldEvidence.State.ACCEPTED,
        )
    return organization


def job(source, external_id, organization, location, *, status=JobListing.Status.ACTIVE):
    now = timezone.now()
    return JobListing.all_objects.create(
        source=source, external_id=external_id, organization=organization,
        canonical_url=f"https://jobs.example.test/{external_id}",
        employer_name=organization.name, title="Engineer", location_text=location,
        first_seen_at=now - timedelta(days=1), last_seen_at=now, status=status,
    )


class PlaceReadingReportTests(TestCase):
    def test_empty_database(self):
        values = counts(run())
        assert set(values.values()) == {"0"}
        assert len(values) == 8

    def test_counts_changed_companies_listings_and_readers(self):
        brussels = company("SecretBrussels", "Brussels, Belgium")
        boston = company("SecretBoston", "Boston, US")
        scoped = company("SecretScoped", "Brussels", scope={"countries": ["Belgium"]})
        plain = company("SecretPlain")
        source = JobSourceCatalog.objects.create(
            name="Synthetic", adapter_key="synthetic.v1", base_url="https://jobs.example.test", enabled=True
        )
        job(source, "austin", plain, "Austin, TX")
        job(source, "fact", brussels, "Remote (US)")
        job(source, "scoped", scoped, "Remote (US)")
        job(source, "same", boston, "Boston, US")
        reader("secret-soft", countries=["US"])
        reader("secret-hard", countries=["US"], hard=True)
        reader("secret-region", regions=["Goa"])
        reader("secret-exclude", excluded=["us"])
        reader("secret-none")

        with CaptureQueriesContext(connection) as queries:
            text = run()

        assert all(q["sql"].lstrip().upper().startswith("SELECT") for q in queries.captured_queries)
        assert counts(text) == {
            "companies_with_accepted_locations": "2",
            "companies_with_changed_country_result": "1",
            "active_listings": "4",
            # Austin by substring; the Brussels company's job by its fact.
            "listings_with_changed_place_result": "2",
            "readers_with_place_preference": "4",
            "readers_with_changed_company_result": "2",
            "readers_with_different_excluded_company_set": "1",
            "readers_with_changed_listing_result": "3",
        }
        for private in ("secret", "Secret", "Brussels", "Goa", "Austin"):
            assert private not in text

    def test_the_united_states_spellings_count_as_a_change(self):
        company("Spelled", "New York, USA")
        reader("spelling", countries=["US"])
        values = counts(run())
        assert values["companies_with_changed_country_result"] == "0"
        company("Dotted", "Anywhere in the U.S.")
        assert counts(run())["companies_with_changed_country_result"] == "1"

    def test_inactive_listings_hidden_employers_and_hidden_companies_are_left_out(self):
        shown = company("Shown", "Boston, US")
        hidden = company("Hidden", "Brussels")
        Organization.objects.filter(pk=hidden.pk).update(status=0)
        source = JobSourceCatalog.objects.create(
            name="Synthetic", adapter_key="synthetic.v1", base_url="https://jobs.example.test", enabled=True
        )
        # Each of the three would be a change if it were read.
        job(source, "expired", shown, "Austin, TX", status=JobListing.Status.EXPIRED)
        job(source, "hidden", hidden, "Austin, TX")
        reader("us", countries=["US"])
        values = counts(run())
        assert values["companies_with_accepted_locations"] == "1"
        assert values["companies_with_changed_country_result"] == "0"
        assert values["active_listings"] == "0"
        assert values["listings_with_changed_place_result"] == "0"

    def test_changes_seen_only_through_regions_or_through_the_listing_country(self):
        # The company's fact reads the same under both rules, so only the
        # listing's own place can change for the region reader.
        boston = company("Boston", "Boston")
        brussels = company("Brussels", "Brussels")
        source = JobSourceCatalog.objects.create(
            name="Synthetic", adapter_key="synthetic.v1", base_url="https://jobs.example.test", enabled=True
        )
        job(source, "region", boston, "Goalpara")
        reader("region", regions=["Goa"])
        values = counts(run())
        assert values["listings_with_changed_place_result"] == "1"
        assert values["readers_with_changed_listing_result"] == "1"

        # "us" is inside "Brussels", the fact the country check reads; the
        # listing's own place reads the same under both rules.
        job(source, "country", brussels, "Berlin")
        reader("country", countries=["US"])
        values = counts(run())
        assert values["listings_with_changed_place_result"] == "2"
        assert values["readers_with_changed_listing_result"] == "2"

    def test_a_region_change_is_seen_when_the_countries_and_regions_together_match(self):
        # The country "US" matches the place under both rules, so only the
        # saved regions on their own show that "Goa" no longer does.
        plain = company("Plain")
        source = JobSourceCatalog.objects.create(
            name="Synthetic", adapter_key="synthetic.v1", base_url="https://jobs.example.test", enabled=True
        )
        job(source, "goalpara", plain, "Goalpara, US")
        reader("both", countries=["US"], regions=["Goa"])
        values = counts(run())
        assert values["listings_with_changed_place_result"] == "1"
        assert values["readers_with_changed_listing_result"] == "1"

    def test_a_listing_country_change_is_seen_when_the_company_fact_reads_the_same(self):
        # The country check reads the fact "Boston", unchanged; the geography
        # score reads the listing's "Brussels" against the saved country.
        boston = company("Boston", "Boston")
        source = JobSourceCatalog.objects.create(
            name="Synthetic", adapter_key="synthetic.v1", base_url="https://jobs.example.test", enabled=True
        )
        job(source, "brussels", boston, "Brussels")
        reader("country", countries=["US"])
        values = counts(run())
        assert values["companies_with_changed_country_result"] == "0"
        assert values["listings_with_changed_place_result"] == "1"
        assert values["readers_with_changed_listing_result"] == "1"

    def test_each_reader_of_a_group_is_counted_for_a_changed_listing(self):
        plain = company("Plain")
        source = JobSourceCatalog.objects.create(
            name="Synthetic", adapter_key="synthetic.v1", base_url="https://jobs.example.test", enabled=True
        )
        job(source, "goalpara", plain, "Goalpara")
        for number in range(3):
            reader(f"region-{number}", regions=["Goa"])
        values = counts(run())
        assert values["listings_with_changed_place_result"] == "1"
        assert values["readers_with_changed_listing_result"] == "3"

    def test_readers_with_the_same_places_are_each_counted_and_compared_once(self):
        company("One", "Brussels")
        company("Two", "Brussels")
        for number in range(3):
            reader(f"soft-{number}", countries=["US"])
        for number in range(2):
            reader(f"hard-{number}", countries=["US"], hard=True)
        with patch.object(matching, "places_in", wraps=matching.places_in) as compared:
            values = counts(run())
        # One distinct text, two groups (soft and hard).
        assert compared.call_count == 2
        assert values["companies_with_changed_country_result"] == "2"
        assert values["readers_with_place_preference"] == "5"
        assert values["readers_with_changed_company_result"] == "5"
        assert values["readers_with_different_excluded_company_set"] == "2"
