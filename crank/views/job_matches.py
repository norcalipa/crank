# Copyright (c) 2024 Isaac Adams
# Licensed under the MIT License. See LICENSE file in the project root for full license information.
"""Authenticated JSON endpoints for owner-scoped job matches."""

import math
import time

from django.conf import settings
from django.contrib.auth.decorators import login_required
from django.core.cache import cache
from django.core.paginator import Paginator
from django.db import transaction
from django.db.models import Count, OuterRef, Subquery
from django.db.models.functions import Coalesce
from django.http import Http404, JsonResponse
from django.shortcuts import get_object_or_404
from django.utils import timezone
from django.views.decorators.http import require_GET, require_POST

from crank.agents.jobs.match_persist import ensure_match_result_state
from crank.agents.jobs.matching import (
    coverage,
    outcomes_from_dicts,
    reasons_from_requirements,
)
from crank.empty_state import NO_MATCHES, derive_state
from crank.models.job import JobListing
from crank.models.job_match import JobMatch, MatchResultState
from crank.models.preference import UserPreference
from crank.services import company_evidence, match_recompute, match_results, monitoring
from crank.services.job_matching import (
    MAX_MATCH_RESULTS,
    match_jobs,
    match_organizations,
    relaxation_preview,
)
from crank.services.preferences import unsupported_criteria

_DEFAULT_PAGE_SIZE = 20
_MAX_PAGE_SIZE = 100


def _salary_currencies(results):
    """``{listing id: currency}`` for the salary amounts in a ranked answer.

    Only what the listing itself states. A listing that states none gets none,
    so no currency is claimed for its amounts: neither the reader's preference
    nor a default says what the source meant (issue #619).

    A stored match keeps the amount it was computed with, while the listing is
    read as it is now. Its currency is sent only while the listing's minimum is
    still that amount, so an old figure never takes a new label.
    """
    if not results:
        return {}
    stated = {
        pk: (currency.upper(), minimum)
        for pk, currency, minimum in JobListing.all_objects.filter(
            pk__in=[result.listing_id for result in results]
        ).values_list("pk", "compensation_currency", "compensation_min")
        if currency
    }
    currencies = {}
    for result in results:
        if result.listing_id not in stated:
            continue
        currency, minimum = stated[result.listing_id]
        # Only a matched salary requirement prints an amount.
        amounts = [
            requirement.get("observed")
            for requirement in result.requirements
            if requirement.get("path") == "compensation.minimum_salary"
            and requirement.get("status") == "match"
        ]
        if all(minimum is not None and amount == int(minimum) for amount in amounts):
            currencies[result.listing_id] = currency
    return currencies


def _organization_payload(organization):
    if organization is None:
        return None
    return {"id": organization.pk, "name": organization.name}


def _listing_payload(listing):
    return {
        "id": listing.pk,
        "title": listing.title,
        "employer_name": listing.employer_name,
        "canonical_url": listing.canonical_url,
        "location_text": listing.location_text,
        "is_remote": listing.is_remote,
        "compensation_min": listing.compensation_min,
        "compensation_max": listing.compensation_max,
        "compensation_currency": listing.compensation_currency,
        "compensation_interval": listing.compensation_interval,
        "description_excerpt": listing.description_excerpt,
        "status": listing.status,
        "organization": _organization_payload(listing.organization),
    }


# issue #475: the single shared implementation lives in match_results.py so
# the committed-generation reads and this view compute company_score
# identically.
_company_score_of = match_results._company_score_of


def _preference_meta(user):
    """Current document revision and unsupported criteria for *user*."""
    if user is None or getattr(user, "pk", None) is None:
        return None, []
    pref = UserPreference.objects.filter(user=user).first()
    if pref is None:
        return None, []
    return pref.revision, unsupported_criteria(pref.preferences)


def _reasons_from_stored_factors(requirements):
    """Render reasons from the stored requirement structure (single renderer)."""
    outcomes = outcomes_from_dicts(requirements)
    return reasons_from_requirements(outcomes)


def _annotated_requirements(matches):
    """Each match's stored requirements with a read-time ``evidence_status``.

    One bulk evidence query for the whole response (issue #473); the stored
    ``JobMatch.requirements`` are left untouched.
    """
    return company_evidence.annotate_requirement_evidence(
        [o.as_dict() for o in outcomes_from_dicts(match.requirements)]
        for match in matches
    )


def _match_payload(match, *, detail=False, user=None, revision=None, requirements=None):
    """``requirements`` is this match's entry from :func:`_annotated_requirements`
    (computed here for a single match). ``revision`` overrides the per-row calculation with the shared,
    generation-level block (issue #475 review, AC4): pass it whenever the
    match came from ``match_results.load_current`` so list/detail responses
    carry the identical ``revision`` block the ranked and assistant surfaces
    use, instead of recomputing from this one row's stamped fields."""
    current_revision, unsupported = _preference_meta(user)
    outcomes = outcomes_from_dicts(match.requirements)
    if requirements is None:
        requirements = _annotated_requirements([match])[0]
    if revision is None:
        stale = (
            match.preference_revision is not None
            and current_revision is not None
            and match.preference_revision < current_revision
        )
        revision = {
            "preference_revision": match.preference_revision,
            "ranking_version": match.ranker_version,
            "data_revision": match.data_revision,
            "generated_at": (
                match.generated_at.isoformat() if match.generated_at else None
            ),
            "stale": stale,
            # issue #475: additive committed-generation fields.
            "result_generation": match.result_generation,
            "pending": bool(stale and match_recompute.recompute_enabled()),
        }
    payload = {
        "id": match.pk,
        "listing": _listing_payload(match.listing),
        "organization": _organization_payload(match.organization),
        "preference_version": match.preference_version,
        "ranker_version": match.ranker_version,
        "score": match.score,
        "fit_score": match.score,
        "company_score": _company_score_of(match.organization),
        "coverage": coverage(outcomes),
        "requirements": requirements,
        "unsupported": list(unsupported),
        "evidence_ids": list(match.evidence_ids or []),
        "revision": revision,
        "reasons": company_evidence.unqualified_reasons(
            reasons_from_requirements(outcomes), requirements
        ),
        "first_matched_at": match.first_matched_at,
        "last_matched_at": match.last_matched_at,
        "seen_at": match.seen_at,
        "dismissed": match.dismissed,
    }
    if detail:
        payload["factors"] = match.factors
    return payload


def _parse_page(request):
    try:
        page_number = int(request.GET.get("page", 1))
        page_size = int(request.GET.get("page_size", _DEFAULT_PAGE_SIZE))
    except (TypeError, ValueError):
        return None, None
    if page_number < 1 or page_size < 1:
        return None, None
    return page_number, min(page_size, _MAX_PAGE_SIZE)


def _pagination_response(page, user=None, revision=None):
    matches = list(page.object_list)
    annotated = _annotated_requirements(matches)
    return {
        "count": page.paginator.count,
        "next": page.next_page_number() if page.has_next() else None,
        "previous": page.previous_page_number() if page.has_previous() else None,
        "results": [
            _match_payload(match, user=user, revision=revision, requirements=requirements)
            for match, requirements in zip(matches, annotated)
        ],
    }


def _preference_exists(user):
    return UserPreference.objects.filter(user=user).exists()


def _reads_context(user):
    """``(rows, shared_revision_or_None)`` for list/status reads.

    ``rows`` is a live ``QuerySet`` in the fallback case, or a materialized
    ``list`` when read from a committed generation (issue #475 review round
    2: :func:`match_results.load_current` must materialize the rows itself
    to keep them consistent with the generation they're read against — see
    its docstring — so this must not re-wrap the result in a fresh,
    unpinned queryset via a further ``.order_by()``, which would reopen
    that race).

    Deleting a preference must hide stored matches in every read (owner
    decision, issue #475 review finding 4), with no physical deletion of the
    ``JobMatch``/``MatchResultState`` rows — so a missing ``UserPreference``
    always yields ``none()``, live fallback included. When a committed
    generation exists and the gate is on, ``state`` and ``rows`` come from
    one :func:`match_results.load_current` read, so the returned
    ``revision`` block matches the rows exactly (finding 6) and is identical
    to the block the ranked/assistant surfaces build from the same state
    (finding 5, AC4).
    """
    if not _preference_exists(user):
        return JobMatch.objects.none(), None
    live = (
        JobMatch.objects.filter(
            match_results.presentable_match_q(),
            user=user,
            dismissed=False,
        )
        .select_related("listing", "organization")
        .order_by("-score", "id")
    )
    if not match_results.read_enabled():
        return live, None
    state, rows = match_results.load_current(user)
    if state is None:
        return live, None
    pref = UserPreference.objects.filter(user=user).first()
    stale = match_results.is_stale(state, pref)
    revision = match_results.revision_block(state, stale=stale)
    return rows, revision


@login_required
@require_GET
def job_match_list(request):
    """Return the authenticated user's active, non-dismissed matches."""
    page_number, page_size = _parse_page(request)
    if page_number is None:
        return JsonResponse(
            {"error": "page and page_size must be positive integers."}, status=400
        )
    queryset, revision = _reads_context(request.user)
    paginator = Paginator(queryset, page_size)
    page = paginator.get_page(page_number)
    return JsonResponse(_pagination_response(page, request.user, revision=revision))


@login_required
@require_GET
def job_match_detail(request, match_id):
    """Return one active match owned by the authenticated user.

    404s when the user's preferences were deleted (issue #475 review
    finding 4): stored matches must not stay visible after that, even
    though the row itself is never physically deleted.
    """
    if not _preference_exists(request.user):
        raise Http404
    match = get_object_or_404(
        JobMatch.objects.select_related("listing", "organization"),
        match_results.presentable_match_q(),
        pk=match_id,
        user=request.user,
    )
    return JsonResponse(_match_payload(match, detail=True, user=request.user))


@login_required
@require_POST
def job_match_seen(request, match_id):
    """Mark an owned match as seen and return its updated representation.

    Updates every version-row for ``(user, listing)`` under the
    ``MatchResultState`` lock (issue #475 review finding 3, plan §4.2
    lifecycle/§5.3): without that lock, a concurrent version-bump publish
    can ``bulk_create`` a new version-key row for the same listing that
    never carries this request's ``seen_at``, silently losing it. Locking
    the same state row :func:`crank.agents.jobs.match_persist.publish` uses
    serializes the two.
    """
    if not _preference_exists(request.user):
        raise Http404
    match = get_object_or_404(
        JobMatch.objects.select_related("listing", "organization"),
        match_results.presentable_match_q(),
        pk=match_id,
        user=request.user,
    )
    # Always take the lock and run the idempotent all-version update, even
    # when the requested row already looks seen (issue #475 review round 2,
    # MINOR finding 3): gating on `match.seen_at is None` skipped the repair
    # for version rows that already disagree — e.g. a version-bump publish
    # `bulk_create`d a new-key row before this request's earlier attempt
    # locked, leaving that row unseen while the requested one is seen.
    # Posting the already-seen row would then never repair it.
    state = ensure_match_result_state(request.user)
    now = timezone.now()
    with transaction.atomic():
        MatchResultState.objects.select_for_update().filter(pk=state.pk).first()
        JobMatch.objects.filter(
            user=request.user, listing_id=match.listing_id, seen_at__isnull=True
        ).update(seen_at=now, modified=now)
    match.refresh_from_db()
    return JsonResponse(_match_payload(match, detail=True, user=request.user))


@login_required
@require_POST
def job_match_dismiss(request, match_id):
    """Dismiss an owned match and return its updated representation.

    Updates every version-row for ``(user, listing)`` under the
    ``MatchResultState`` lock, for the same reason as :func:`job_match_seen`.
    """
    if not _preference_exists(request.user):
        raise Http404
    match = get_object_or_404(
        JobMatch.objects.select_related("listing", "organization"),
        match_results.presentable_match_q(),
        pk=match_id,
        user=request.user,
    )
    # Always take the lock and run the idempotent all-version update, even
    # when the requested row already looks dismissed (issue #475 review
    # round 2, MINOR finding 3) — see the matching comment in
    # ``job_match_seen`` above.
    state = ensure_match_result_state(request.user)
    now = timezone.now()
    with transaction.atomic():
        MatchResultState.objects.select_for_update().filter(pk=state.pk).first()
        JobMatch.objects.filter(
            user=request.user, listing_id=match.listing_id, dismissed=False
        ).update(dismissed=True, modified=now)
    match.refresh_from_db()
    return JsonResponse(_match_payload(match, detail=True, user=request.user))


def _probe_cap() -> int:
    """Bounded relaxation-probe cap from settings; misconfiguration fails safe."""
    try:
        return max(0, int(getattr(settings, "JOB_MATCH_RELAXATION_PROBES", 3)))
    except (TypeError, ValueError):
        return 3


def _poll_after_seconds():
    """Seconds between revision checks; ``None`` is the kill switch (0)."""
    return max(0, int(getattr(settings, "RESULT_REVISION_POLL_SECONDS", 60))) or None


def _status_count(user):
    """``(count, result_generation)`` for the status endpoint.

    Uses the committed generation when reads are enabled and one exists, else
    the live filter and a ``None`` generation. A missing preference always
    counts zero (owner decision). The generation and the count of its rows
    are one statement on the state row (issue #485 review): a publish that
    commits in between cannot give generation N with the count of N + 1.
    """
    if not _preference_exists(user):
        return 0, None
    if match_results.read_enabled():
        rows = (
            JobMatch.objects.filter(
                match_results.presentable_match_q(),
                user=OuterRef("user"),
                dismissed=False,
                result_generation=OuterRef("current_generation"),
            )
            .order_by()
            .values("user")
            .annotate(total=Count("pk"))
            .values("total")
        )
        found = (
            MatchResultState.objects.filter(user=user, current_generation__isnull=False)
            .annotate(total=Coalesce(Subquery(rows), 0))
            .values_list("current_generation", "total")
            .first()
        )
        if found is not None:
            generation, count = found
            return count, generation
    count = JobMatch.objects.filter(
        match_results.presentable_match_q(), user=user, dismissed=False
    ).count()
    return count, None


@login_required
@require_GET
def job_match_status(request):
    """Return the current inventory/match state for the authenticated user.

    This endpoint powers the empty-state UI. It derives a single canonical
    ``EmptyState`` so the chat and job-match surfaces use the same wording.
    Staff-only details (crawl error summaries, internal state names) are
    included only when the requester is a staff member.

    Read-only by contract: neither this view nor the zero-match relaxation
    preview ever writes preferences. Additive payload fields (``refreshing``,
    ``coverage``, ``active_constraints``, ``inventory``,
    ``relaxation_preview``) are emitted only when meaningful.
    """
    match_count, result_generation = _status_count(request.user)
    state = derive_state(user=request.user, match_count=match_count)
    is_staff = bool(request.user.is_staff)
    payload = state.to_dict(include_staff=is_staff)
    # issue #485: lets the client check that the three reads of one load
    # describe the same committed generation (null for live results).
    payload["result_generation"] = result_generation
    # The same answer the revision endpoint gives, so the kill switch is known
    # at load and a page with polling off never asks (issue #485 review).
    payload["poll_after_seconds"] = (
        _poll_after_seconds() if result_generation is not None else None
    )
    monitoring.record_event(
        "availability_state", {"surface": "job_matches", "state": state.state}
    )
    if state.state == NO_MATCHES:
        payload["relaxation_preview"] = relaxation_preview(
            request.user,
            max_probes=_probe_cap(),
            limit=MAX_MATCH_RESULTS,
        )
    return JsonResponse(payload)


@login_required
@require_GET
def job_match_revision(request):
    """The cheap, session-only read behind "Updated results available".

    A few small facts about the requester's own committed generation, so an
    open tab can learn that newer results exist without re-reading them
    (issue #485). It is not ``job_match_status``: that view records an
    ``availability_state`` event per request (the value of release gate
    ``job-matches-source-unavailable``) and may run ranking passes, so it
    must never be polled. This one records no event, writes nothing and does
    not touch the session, so ``SESSION_SAVE_EVERY_REQUEST`` stays moot.

    With the read gate off, or no committed generation yet, the answer is
    ``result_generation: null`` and ``poll_after_seconds: null``: nothing to
    watch, so no client polls. ``RESULT_REVISION_POLL_SECONDS=0`` answers
    ``poll_after_seconds: null`` for everyone (the kill switch). At most four
    queries: the read and recompute switches, the state and preference rows
    (one join) and the data watermark.
    """
    payload = {
        "result_generation": None,
        "pending": False,
        "stale": False,
        "preference_revision": None,
        "generated_at": None,
        "poll_after_seconds": None,
    }
    state = None
    if match_results.read_enabled():
        # One join reads the state row and the preference row together.
        state = (
            MatchResultState.objects.filter(
                user=request.user, current_generation__isnull=False
            )
            .select_related("user__preferences")
            .first()
        )
    pref = getattr(state.user, "preferences", None) if state else None
    if pref is not None:
        revision = match_results.revision_block(
            state, stale=match_results.is_stale(state, pref)
        )
        payload.update(
            result_generation=revision["result_generation"],
            pending=revision["pending"],
            stale=revision["stale"],
            preference_revision=revision["preference_revision"],
            generated_at=revision["generated_at"],
            poll_after_seconds=_poll_after_seconds(),
        )
    response = JsonResponse(payload)
    response["Cache-Control"] = "private, no-store"
    return response


_CHANGED_EVIDENCE_STATES = frozenset({"superseded", "missing"})


def _refresh_cooldown():
    return max(1, int(getattr(settings, "JOB_MATCH_REFRESH_COOLDOWN_SECONDS", 30)))


def _seconds_left(expires_at, cooldown):
    """Whole seconds until ``expires_at``, within ``1..cooldown``.

    The entry can expire between the refused ``add`` and this read: the
    window is over, so that reads 1, the shortest wait this can state. A
    value written by an older release is not a timestamp and says nothing
    about what is left, so it reads the whole window instead of failing the
    request.
    """
    if expires_at is None:
        return 1
    if isinstance(expires_at, bool) or not isinstance(expires_at, (int, float)):
        return cooldown
    return max(1, min(cooldown, math.ceil(expires_at - time.time())))


@login_required
@require_POST
def job_match_refresh(request):
    """Recompute the requester's stored matches when they cite changed evidence.

    The read endpoints stay read-only; this is the explicit action behind the
    "Evidence changed" notice (issue #473). It recomputes only when the
    committed generation on screen still rests on a fact that was replaced or
    removed, so repeating the request once that is resolved does no work.
    The recompute is forced because a deleted row does not advance the data
    watermark. It runs inline like the preference hook, so it honors the same
    operator switch.

    Owner-scoped: it takes no parameters and acts only on ``request.user``.
    One recompute per user per cooldown window: the atomic ``cache.add`` is
    both the single-flight guard for concurrent requests and the rate limit,
    so a client cannot queue recomputes. A request inside the window gets 429
    with ``Retry-After`` (the seconds left of it) and does no recompute.

    The body is ``{"status": ...}`` only: ``disabled``, ``not_needed``,
    ``rate_limited`` (with ``retry_after`` seconds) or a ``RecomputeStatus``
    value. The client re-reads either way.
    """
    if not match_recompute.recompute_enabled():
        return JsonResponse({"status": "disabled"})
    rows, revision = _reads_context(request.user)
    if revision is None:
        return JsonResponse({"status": "not_needed"})
    annotated = company_evidence.annotate_requirement_evidence(
        [match.requirements for match in rows]
    )
    changed = any(
        isinstance(requirement, dict)
        and (requirement.get("evidence_status") or {}).get("state") in _CHANGED_EVIDENCE_STATES
        for requirements in annotated
        for requirement in requirements
    )
    if not changed:
        return JsonResponse({"status": "not_needed"})
    cooldown = _refresh_cooldown()
    key = f"job-match-refresh:{request.user.pk}"
    # The value is when the window ends, so a refused request can say how
    # much of it is left rather than the whole window.
    if not cache.add(key, time.time() + cooldown, cooldown):
        retry_after = _seconds_left(cache.get(key), cooldown)
        response = JsonResponse(
            {"status": "rate_limited", "retry_after": retry_after}, status=429
        )
        response["Retry-After"] = str(retry_after)
        return response
    outcome = match_recompute.recompute_user(request.user, reason="refresh", force=True)
    return JsonResponse({"status": outcome.status.value})


@login_required
@require_GET
def job_match_ranked(request):
    """Return live preference-grounded ranked matches for the authenticated user.

    This endpoint computes matches on-the-fly from the user's saved preferences,
    applying hard filters and deterministic scoring. Returns job matches and
    organization matches with human-readable reason strings.
    """
    try:
        limit = int(request.GET.get("limit", MAX_MATCH_RESULTS))
    except (TypeError, ValueError):
        limit = MAX_MATCH_RESULTS
    limit = max(1, min(limit, MAX_MATCH_RESULTS))

    job_results = match_jobs(request.user, limit=limit)
    org_results = match_organizations(request.user, limit=limit)
    currencies = _salary_currencies(job_results)
    # Read-time evidence status for every requirement, one bulk query (#473).
    annotated = company_evidence.annotate_requirement_evidence(
        [r.requirements for r in job_results] + [r.requirements for r in org_results]
    )
    job_requirements = annotated[:len(job_results)]
    org_requirements = annotated[len(job_results):]

    return JsonResponse({
        "job_matches": [
            {
                "listing_id": r.listing_id,
                "title": r.title,
                "employer_name": r.employer_name,
                "organization_id": r.organization_id,
                "organization_name": r.organization_name,
                "canonical_url": r.canonical_url,
                "location_text": r.location_text,
                "is_remote": r.is_remote,
                "score": r.score,
                "fit_score": r.fit_score,
                "company_score": r.company_score,
                "coverage": r.coverage,
                "currency": currencies.get(r.listing_id),
                "requirements": requirements,
                "unsupported": r.unsupported,
                "evidence_ids": r.evidence_ids,
                "revision": r.revision(),
                "reasons": company_evidence.unqualified_reasons(r.reasons, requirements),
                "factors": r.factors,
            }
            for r, requirements in zip(job_results, job_requirements)
        ],
        "organization_matches": [
            {
                "organization_id": r.organization_id,
                "name": r.name,
                "url": r.url,
                "funding_round": r.funding_round,
                "rto_policy": r.rto_policy,
                "score": r.score,
                "fit_score": r.fit_score,
                "priorities_met": r.priorities_met,
                "company_score": r.company_score,
                "coverage": r.coverage,
                "requirements": requirements,
                "unsupported": r.unsupported,
                "evidence_ids": r.evidence_ids,
                "revision": r.revision(),
                "reasons": company_evidence.unqualified_reasons(r.reasons, requirements),
            }
            for r, requirements in zip(org_results, org_requirements)
        ],
    })


__all__ = [
    "job_match_detail",
    "job_match_dismiss",
    "job_match_list",
    "job_match_ranked",
    "job_match_refresh",
    "job_match_seen",
    "job_match_status",
]
