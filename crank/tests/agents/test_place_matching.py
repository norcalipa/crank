# Copyright (c) 2024 Isaac Adams
# Licensed under the MIT License. See LICENSE file in the project root for full license information.
"""Whole-word places (issue #645), and remote work and pay period read from the job (ranker 1.2.0)."""
from decimal import Decimal

import pytest

from crank.agents.jobs.matching import (
    MATCH,
    MISMATCH,
    UNKNOWN,
    ExclusionReason,
    evaluate_requirements,
    places_in,
    project_criteria,
    rank_listing,
)
from crank.agents.jobs.pay import is_yearly_or_unstated, pay_period
from crank.agents.jobs.ranking_config import DEFAULT_CONFIG
from crank.tests.agents.test_matching import listing, org, preferences
from crank.tests.services.test_job_matching import evidence_row

PLACE_CASES = [
    # saved, place, matches
    ("US", "Remote (US)", True),
    ("US", "US-Remote", True),
    ("US", "us-remote", True),
    ("US", "Remote, us", True),
    ("US", "Austin, TX", False),
    ("US", "Australia", False),
    ("US", "Brussels", False),
    ("Goa", "Goalpara", False),
    ("Goa", "Panaji, Goa", True),
    ("New York", "New York, NY", True),
    ("York", "Yorkshire", False),
    # One place, four spellings, in both directions.
    ("US", "New York, USA", True),
    ("US", "Anywhere in the U.S. (remote job)", True),
    ("US", "U.S.-Remote", True),
    ("US", "U.S.A.", True),
    ("US", "United States", True),
    ("US", "United States of America", True),
    ("U.S.", "U.S.", True),
    ("U.S.", "Remote (US)", True),
    ("USA", "United States", True),
    ("United States", "Austin, USA", True),
    ("United States of America", "Remote (US)", True),
    ("New York, USA", "New York, United States", True),
    # The words as written still match.
    ("America", "United States of America", True),
    ("States", "United States", True),
    # States stay separate.
    ("US", "Austin, Texas", False),
    ("Texas", "United States", False),
    # The pronoun is not the country.
    ("US", "Come join us in Berlin", False),
    ("US", "Contact us, or tell Us about Berlin", False),
    ("US", "JOIN our US office", True),
    ("US", "Work for us", False),
    ("US", "Talk to us about Berlin", False),
    ("US", "join  us", False),
    ("US", "join\u200b us", False),
    ("US", "join_us", False),
    ("US", "Most of us are in Berlin", False),
    ("US", "Many of us are in Berlin", False),
    ("US", "about 7 of us work out of our Gran Canaria headquarters", False),
    ("US", "Join us-remote team", True),
    # Upper-case "US" is the country, even after a word that takes the pronoun.
    ("US", "Remote for US", True),
    ("US", "Open to US residents", True),
    # After a word that takes no pronoun, "us" is the country.
    ("US", "Sacramento us", True),
    ("US", "Anywhere in the us", True),
    ("US", "Remote us", True),
    ("US", "Austin TX us", True),
    ("Remote us", "Remote us", True),
    ("Anywhere in the us", "Anywhere in the us", True),
    ("Austin TX us", "Austin, TX, US", True),
    # "_" separates words, in the listing and in the saved value.
    ("US", "US_Remote", True),
    ("US", "Remote_US", True),
    ("US_Remote", "US Remote", True),
    ("U.S.A.", "United States", True),
    # Other places whose names hold "United States" or "US".
    ("US", "United States Minor Outlying Islands", False),
    ("United States", "United States Minor Outlying Islands", False),
    ("US", "U.S. Virgin Islands", False),
    ("US", "Charlotte Amalie, Virgin Islands, U.S.", False),
    ("US", "Virgin Islands of the United States", False),
    ("US", "Estados Unidos Mexicanos", False),
    ("US", "United States of Mexico", False),
    ("United States", "United States of Mexico", False),
    ("United States Minor Outlying Islands", "United States Minor Outlying Islands", True),
    ("Virgin Islands", "U.S. Virgin Islands", True),
    ("Mexico", "United States of Mexico", True),
    ("US", "United States Virgin Islands; Austin, USA", True),
]


@pytest.mark.parametrize("saved,place,expected", PLACE_CASES)
def test_country_region_score_and_exclusion_agree(saved, place, expected):
    job = listing(location_text=place, is_remote=None)
    criteria = project_criteria(
        preferences(work_location={"countries": [saved]}, geography={"regions": [saved]}), 3
    )
    outcomes = {o.path: o.status for o in evaluate_requirements(job, criteria)}
    wanted = MATCH if expected else MISMATCH
    assert outcomes["work_location.countries"] == wanted
    assert outcomes["geography.regions"] == wanted
    factor = next(f for f in rank_listing(job, criteria).factors if f.factor == "geography")
    assert (factor.score > 0) is expected

    excluding = project_criteria(preferences(exclusions={"locations": [saved]}), 3)
    reasons = rank_listing(job, excluding).exclusion_reasons
    assert (ExclusionReason.EXCLUDED_LOCATION.value in reasons) is expected


def test_company_location_evidence_uses_the_same_comparison():
    criteria = project_criteria(preferences(work_location={"countries": ["US"]}), 3)
    for text, status in (("Brussels, Belgium", MISMATCH), ("Boston, U.S.", MATCH)):
        outcome = evaluate_requirements(
            listing(), criteria, evidence={"locations": evidence_row(text)}
        )[0]
        assert outcome.status == status


def test_several_saved_places_report_the_first_in_alphabetical_order():
    criteria = project_criteria(
        preferences(work_location={"countries": ["US", "Canada"]}, geography={"regions": ["Toronto", "Canada"]}), 3
    )
    outcomes = evaluate_requirements(listing(location_text="Toronto, Canada or US"), criteria)
    assert [o.observed for o in outcomes] == ["canada", "canada"]
    assert places_in(None, ["us"]) == []
    assert places_in("US", []) == [] == places_in("US", ["", "..."])


@pytest.mark.parametrize("saved,place,name", [
    # A US spelling is reported as "us", never as "u s".
    ("U.S.", "Remote (US)", "us"),
    ("U.S.A.", "U.S.A.", "us"),
    ("United States of America", "Remote (US)", "us"),
    ("United States", "Boston, United States", "us"),
    ("Boston, U.S.", "Boston, United States", "Boston US"),
    ("New York, USA", "New York, United States", "New York US"),
    ("U.S. Virgin Islands", "U.S. Virgin Islands", "US Virgin Islands"),
    ("Remote, USA", "Remote, United States", "Remote US"),
    ("Eastern US", "Eastern United States", "Eastern US"),
    ("Winston-Salem, USA", "Winston-Salem, United States", "Winston-Salem US"),
    ("Boston", "Boston, US", "boston"),
    ("America", "United States of America", "america"),
])
def test_the_name_a_matched_place_is_reported_as(saved, place, name):
    criteria = project_criteria(
        preferences(work_location={"countries": [saved]}, geography={"regions": [saved]}), 3
    )
    outcomes = evaluate_requirements(listing(location_text=place), criteria)
    assert [o.observed for o in outcomes] == [name, name]


def test_a_place_that_is_not_a_us_spelling_is_reported_as_the_saved_value():
    # Asked directly: project_criteria drops punctuation before this point.
    assert places_in("Washington, D.C.", ["washington, d.c."]) == ["washington, d.c."]


def test_two_saved_spellings_of_one_place_are_reported_once():
    assert places_in("Remote (US)", ["usa", "u s"]) == ["us"]


def _work(job, evidence=None, *, days=1, modes=("remote",)):
    criteria = project_criteria(
        preferences(
            work_location={"modes": list(modes), "max_in_office_days": days},
            importance={"work_location.modes": 1.0},
        ),
        3,
    )
    outcomes = {o.path: o for o in evaluate_requirements(job, criteria, evidence=evidence)}
    return criteria, outcomes["work_location.modes"], outcomes["work_location.max_in_office_days"]


@pytest.mark.parametrize("profile", ["O", "H", "R", ""])
@pytest.mark.parametrize("fact", [None, "In-office", "Not remote"])
def test_a_remote_job_decides_work_mode_and_office_days(profile, fact):
    evidence = {"rto_policy": evidence_row(fact)} if fact else None
    job = listing(organization=org(rto_policy=profile), is_remote=True)
    criteria, mode, days = _work(job, evidence, days=0)
    assert (mode.status, mode.observed, mode.source_id) == (MATCH, "remote", "listing.is_remote")
    assert (days.status, days.observed, days.source_id) == (MATCH, 0, "listing.is_remote")
    result = rank_listing(job, criteria, evidence=evidence)
    assert not result.excluded
    factor = next(f for f in result.factors if f.factor == "work_location")
    assert factor.score == factor.max_score > 0


def test_a_remote_job_misses_a_reader_who_wants_the_office():
    _, mode, _ = _work(listing(is_remote=True), modes=("in-office",))
    assert mode.status == MISMATCH


@pytest.mark.parametrize("is_remote", [False, None])
@pytest.mark.parametrize("fact,profile,status,observed_days", [
    ("In-office", "R", MISMATCH, 5),
    (None, "O", MISMATCH, 5),
    (None, "R", MATCH, 0),
    (None, "", UNKNOWN, None),
])
def test_other_jobs_keep_the_company_result(is_remote, fact, profile, status, observed_days):
    evidence = {"rto_policy": evidence_row(fact)} if fact else None
    job = listing(organization=org(rto_policy=profile), is_remote=is_remote)
    _, mode, days = _work(job, evidence)
    assert (mode.status, days.status, days.observed) == (status, status, observed_days)


def _salary(**values):
    job = listing(**values)
    criteria = project_criteria(
        preferences(
            compensation={"minimum_salary": "100000", "currency": "USD"},
            importance={"compensation.minimum_salary": 1.0},
        ),
        3,
    )
    outcome = evaluate_requirements(job, criteria)[0]
    return outcome.status, rank_listing(job, criteria)


@pytest.mark.parametrize(
    "interval", ["PH", "PD", "BW", "PM", "PW", "FB", "SY", "ST", "WC", "per hour", "fortnightly", "per-hour-wage", "/hr"]
)
@pytest.mark.parametrize("currency", ["USD", "EUR"])
def test_pay_for_another_period_is_unknown_never_a_mismatch(interval, currency):
    status, result = _salary(
        compensation_interval=interval, compensation_currency=currency,
        compensation_min=Decimal("75"), compensation_max=Decimal("90"),
    )
    assert status == UNKNOWN
    assert result.exclusion_reasons == [ExclusionReason.REQUIREMENT_UNVERIFIED.value]


def test_score_of_pay_for_another_period_is_neutral():
    criteria = project_criteria(preferences(compensation={"minimum_salary": "100000"}), 3)
    factor = next(
        f for f in rank_listing(listing(compensation_interval="PH"), criteria).factors if f.factor == "compensation"
    )
    assert factor.detail == "listing pay is not yearly"
    assert factor.score == pytest.approx(factor.max_score / 2)


@pytest.mark.parametrize("interval", ["", "PA", "year", "Per Year", "per annum", "annually", "per-year-salary", "yr", "/year", "p.a."])
def test_yearly_or_unstated_pay_is_compared_as_before(interval):
    assert _salary(compensation_interval=interval)[0] == MATCH
    status, _ = _salary(
        compensation_interval=interval, compensation_min=Decimal("50000"), compensation_max=Decimal("60000")
    )
    assert status == MISMATCH


@pytest.mark.parametrize("raw,name", [
    ("PA", "year"), (" per  Year ", "year"), ("per annum", "year"), ("PH", "hour"), ("daily", "day"),
    ("weekly", "week"), ("BW", "two_weeks"), ("PM", "month"), ("PW", "piece_work"), ("FB", "fee_basis"),
    ("SY", "school_year"), ("ST", "student_stipend"), ("WC", "without_compensation"),
    ("Fortnight", "fortnight"), ("constructor", "constructor"), ("", ""), (None, ""),
    ("per-year-salary", "year"), ("YR", "year"), ("/year", "year"), ("/ yr", "year"), ("p.a.", "year"),
    ("per-hour-wage", "hour"), ("hr", "hour"), ("per hr", "hour"),
])
def test_pay_period_names(raw, name):
    assert pay_period(raw) == name
    assert is_yearly_or_unstated(raw) is (name in ("", "year"))


def test_the_ranker_version_is_bumped():
    assert DEFAULT_CONFIG.version == "1.2.0"
