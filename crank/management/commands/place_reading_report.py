# Copyright (c) 2024 Isaac Adams
# Licensed under the MIT License. See LICENSE file in the project root for full license information.
"""Read-only report on how places are compared (issue #645, ranker 1.2.0).

It compares the substring test used before 1.2.0 (``_legacy_matches``, a frozen
copy) with ``matching.places_in`` for every reader who saved a country, region or
excluded location: against the accepted ``locations`` evidence of visible
companies (the country check of the company list) and against active job
listings (country, region, geography score and excluded locations).

Only database reads are made: nothing is written, cached or recorded. The output
holds counts only, never a reader, a saved value or a company.
"""
from __future__ import annotations

from collections import Counter
from types import SimpleNamespace

from django.core.management.base import BaseCommand

from crank.agents.jobs import matching
from crank.models.company_profile import CompanyFieldEvidence
from crank.models.job import JobListing
from crank.models.preference import UserPreference
from crank.services.company_evidence import resolve_field_evidence_for_orgs
from crank.services.organization_visibility import visible_employer_q, visible_organizations

_LOCATIONS = CompanyFieldEvidence.FieldKey.LOCATIONS
_COUNTRY_PATH = "work_location.countries"


def _legacy_matches(place, saved) -> bool:
    """Frozen copy of the comparison before ranker 1.2.0."""
    location = matching._normalized(place)
    return any(item and item in location for item in saved)


def _differs(place, saved) -> bool:
    return _legacy_matches(place, saved) != bool(matching.places_in(place, saved))


def _company_places() -> dict[int, str]:
    """Accepted ``locations`` text per visible company, where its scope applies."""
    ids = list(visible_organizations().values_list("pk", flat=True))
    company = SimpleNamespace(location_text="", title="")
    places = {}
    for org_id, fields in resolve_field_evidence_for_orgs(ids).items():
        row = fields.get(_LOCATIONS)
        if row is not None and matching._evidence_in_scope(row, company):
            places[org_id] = row.value_text
    return places


def _listings() -> list[tuple[int, str, str | None]]:
    """``(id, listing place, the place the country check reads)`` per active listing."""
    rows = list(
        JobListing.objects.filter(visible_employer_q(), status=JobListing.Status.ACTIVE)
        .only("pk", "organization_id", "title", "location_text")
    )
    evidence = resolve_field_evidence_for_orgs({row.organization_id for row in rows if row.organization_id})
    listings = []
    for row in rows:
        country_place = row.location_text
        fact = evidence.get(row.organization_id, {}).get(_LOCATIONS)
        if fact is not None:
            # An out-of-scope fact leaves the country unknown, before and after.
            country_place = fact.value_text if matching._evidence_in_scope(fact, row) else None
        listings.append((row.pk, row.location_text, country_place))
    return listings


def _reader_groups() -> Counter:
    """Readers per ``(countries, regions, excluded, country is hard)``; none who saved no place."""
    groups: Counter = Counter()
    for preferences, schema_version in UserPreference.objects.values_list("preferences", "schema_version"):
        criteria = matching.project_criteria(preferences, schema_version)
        places = (criteria.countries, criteria.regions, criteria.excluded_locations)
        if any(places):
            groups[(*places, matching._is_hard(criteria, _COUNTRY_PATH))] += 1
    return groups


class Command(BaseCommand):
    help = "Count the companies and readers whose place result changes with whole-word places (read-only)."

    def handle(self, *args, **options):
        companies = _company_places()
        listings = _listings()
        # Many companies and listings share a text, and many readers the same
        # saved places: each distinct text is compared once per group of readers.
        company_places = set(companies.values())
        listing_places = {place for _, place, _ in listings}
        country_places = {place for _, _, place in listings if place}
        changed_companies: set[int] = set()
        changed_listings: set[int] = set()
        tally: Counter = Counter()
        for (countries, regions, excluded, hard), readers in _reader_groups().items():
            tally["readers_with_place_preference"] += readers

            changed = {place for place in company_places if countries and _differs(place, countries)}
            company_ids = {org_id for org_id, place in companies.items() if place in changed}

            changed_country = {place for place in country_places if countries and _differs(place, countries)}
            saved_sets = [saved for saved in (regions, excluded, countries | regions) if saved]
            changed = {place for place in listing_places if any(_differs(place, saved) for saved in saved_sets)}
            listing_ids = {
                listing_id
                for listing_id, place, country_place in listings
                if place in changed or country_place in changed_country
            }

            changed_companies |= company_ids
            changed_listings |= listing_ids
            tally["readers_with_changed_company_result"] += readers if company_ids else 0
            tally["readers_with_different_excluded_company_set"] += readers if company_ids and hard else 0
            tally["readers_with_changed_listing_result"] += readers if listing_ids else 0
        out = self.stdout.write
        out("place_reading_report (read-only; nothing written)")
        out(f"companies_with_accepted_locations={len(companies)}")
        out(f"companies_with_changed_country_result={len(changed_companies)}")
        out(f"active_listings={len(listings)}")
        out(f"listings_with_changed_place_result={len(changed_listings)}")
        for key in (
            "readers_with_place_preference",
            "readers_with_changed_company_result",
            "readers_with_different_excluded_company_set",
            "readers_with_changed_listing_result",
        ):
            out(f"{key}={tally[key]}")
