// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
import * as React from 'react';
import EvidenceBadge from './evidence/EvidenceBadge';
import {
    EVIDENCE_CHANGED_MARKER, EVIDENCE_STATUS_META, MATCH_TERMS, REQUIREMENT_MARKS, formatEvidenceDate, fundingRoundLabel,
    placeLine, rtoPolicyLabel, unrepeatedReasons,
} from './labels';
import {currencyPrefix} from './priorities/format';
import {csrfFetch} from './priorities/csrf';
import {safeHttpUrl} from './safeUrl';
import {isCompanyId} from './company/companyId';
import {installPositionTracking, restoreResultPosition} from './workspace/position';
import {createPoller, PollStop} from './workspace/poller';
import {shouldAutoApplyRefresh} from './workspace/refreshRules';
import {createLatestGuard} from './workspace/requests';
import {
    getWorkspaceSnapshot,
    setPrioritiesEditorOpen,
    setWorkspaceContext,
    subscribeWorkspace,
} from './workspace/store';

/**
 * JobMatchPanel displays the user's job-match status with distinct empty-state
 * copy and recovery actions, or a compact match summary when matches exist,
 * or ranked matches with reasons and links when preference-grounded matches
 * are available.
 *
 * The state model is shared with the chat backend via /api/job-matches/status/
 * so wording is consistent across surfaces.
 */

interface EmptyStatePayload {
    // Committed generation the status read was counted against (issue #485);
    // null for live results, absent from older servers.
    result_generation?: number | null;
    // Seconds between revision checks; null is the server's off switch
    // (absent from older servers: the client's default applies).
    poll_after_seconds?: number | null;
    state: string;
    title: string;
    message: string;
    actions: string[];
    staff_detail?: string;
    refreshing?: boolean;
    coverage?: {enabled_sources: number; failing_sources: number};
    inventory?: {active_listings: number; last_success_at: string | null; age_hours: number | null};
    relaxation_preview?: {field: string; label: string; added_count: number} | null;
}

interface RequirementOutcome {
    path: string;
    status: 'match' | 'mismatch' | 'unknown';
    observed?: string | number | null;
    source_kind?: string | null;
    source_id?: string | number | null;
    // Read-time status of the backing fact (issue #473). Absent on listing
    // data and on payloads cached before the field existed.
    evidence_status?: RequirementEvidenceStatus | null;
    // Company rows only: false for a priority checked for each job, which "Priorities met" leaves out (issue #584).
    counted?: boolean;
}

interface RequirementEvidenceStatus {
    state: 'verified' | 'sourced' | 'stale' | 'profile' | 'superseded' | 'missing';
    last_verified_at: string | null;
    source_domain: string | null;
    /** Open observation behind a verified fact; absent when none. */
    review?: 'pending' | 'conflicted';
}

interface RevisionBlock {
    preference_revision?: number | null;
    ranking_version?: string;
    data_revision?: number | null;
    generated_at?: string | null;
    stale?: boolean;
    // A recompute for this user is in flight (issue #485): "stale" then means
    // the answer is on its way, not that the reader has to act.
    pending?: boolean;
    // Monotonic result-list generation (issue #475): a lower value than the
    // one on screen is a late response and never replaces it (issue #479).
    // Null for pre-generation users, which are never guarded.
    result_generation?: number | null;
}

// Opens the contextual correction form (issue #477) through the cross-bundle
// `crank:suggest-company` channel: this bundle has no host of its own.
function SuggestCorrectionButton({organizationId, companyName}: {organizationId: number; companyName: string}) {
    return (
        <button type="button" className="btn btn-link p-0 correction-action job-match-correction"
                data-testid={`suggest-correction-org-${organizationId}`}
                title="Suggest a correction"
                onClick={() => window.dispatchEvent(new CustomEvent('crank:suggest-company', {
                    detail: {kind: 'correction', source: 'job_results', organizationId, companyName},
                }))}>
            <i className="fa-solid fa-pen-to-square" aria-hidden="true"></i>
            <span className="visually-hidden">Suggest a correction for {companyName}</span>
        </button>
    );
}

interface RankedJobMatch {
    listing_id: number;
    title: string;
    employer_name: string;
    organization_id: number | null;
    organization_name: string;
    canonical_url: string;
    location_text: string;
    is_remote: boolean;
    score: number;
    reasons: string[];
    fit_score?: number | null;
    // The currency a salary amount on this row is in (absent from older servers).
    currency?: string;
    company_score?: number | null;
    coverage?: number;
    requirements?: RequirementOutcome[];
    unsupported?: string[];
    revision?: RevisionBlock | null;
}

type PrioritiesMet = {met: number; counted: number};

interface RankedOrgMatch {
    organization_id: number;
    name: string;
    url: string;
    funding_round: string;
    rto_policy: string;
    score: number;
    reasons: string[];
    fit_score?: number | null;
    priorities_met?: PrioritiesMet | null;
    company_score?: number | null;
    coverage?: number;
    requirements?: RequirementOutcome[];
    unsupported?: string[];
    revision?: RevisionBlock | null;
}

interface RankedMatchesPayload {
    job_matches: RankedJobMatch[];
    organization_matches: RankedOrgMatch[];
}

// Generations carried by the JOB entries of the payload that will be
// displayed. Organization entries never carry one (OrgMatchResult.revision()
// has no result_generation) and live job results carry null, so only the
// generations that are actually present guard anything.
function jobGenerations(payload: RankedMatchesPayload | null): number[] {
    return Array.from(new Set(
        (payload?.job_matches ?? [])
            .map((entry) => entry.revision?.result_generation)
            .filter((value): value is number => typeof value === 'number'),
    ));
}

// Generation of the list actually shown: the ranked job entries' own when
// present, else (no job entries at all) the `/api/job-matches/` page's, else
// the status read's: a committed generation with no matches carries it nowhere
// else (issue #485 review). Null when the payload carries none (org-only, live).
function displayedGeneration(
    payload: RankedMatchesPayload | null,
    matchGeneration: number | null,
    statusGeneration: number | null,
): number | null {
    const values = jobGenerations(payload);
    if (values.length > 0) {
        return Math.max(...values);
    }
    return (payload?.job_matches?.length ?? 0) === 0 ? (matchGeneration ?? statusGeneration) : null;
}

// A refresh may replace the displayed list unless it is provably older: a
// failed ranked fetch, job entries that disagree with each other or carry a
// lower generation, a zero-job payload whose matches page is older, or a
// ranked/matches endpoint mismatch keep the list on screen. Payloads that
// carry no generation (org-only, live) are unguarded.
function acceptsGeneration(
    shown: number | null,
    payload: RankedMatchesPayload | null,
    matchGeneration: number | null,
    statusGeneration: number | null = null,
): boolean {
    if (shown === null) {
        return true;
    }
    if (payload === null) {
        return false;
    }
    const values = jobGenerations(payload);
    if (values.length > 1) {
        return false;
    }
    if (values.length === 1) {
        return values[0] >= shown && (matchGeneration === null || matchGeneration === values[0]);
    }
    const carried = matchGeneration ?? statusGeneration;
    return carried === null || carried >= shown;
}

// The three reads of one load describe one generation: every generation they
// carry (the ranked job entries', the matches page's, the status payload's) is
// the same one (issue #485). Reads that carry none agree trivially.
function readsAgree(
    payload: RankedMatchesPayload | null,
    matchGeneration: number | null,
    statusGeneration: number | null,
): boolean {
    const carried = [...jobGenerations(payload), matchGeneration, statusGeneration]
        .filter((value): value is number => typeof value === 'number');
    return new Set(carried).size <= 1;
}

// The idle rule lives in workspace/refreshRules.ts (shared with the rankings);
// re-exported so this module's importers and tests keep their import.
export {shouldAutoApplyRefresh};

interface RevisionAnswer {
    result_generation: number | null;
}

// The poll request: a redirect (the login page) or a 401 means the session
// ended, which stops polling until the next hydration and is never shown.
const REVISION_URL = '/api/job-matches/revision/';
const DEFAULT_POLL_SECONDS = 60;
async function requestRevision(signal: AbortSignal) {
    const res = await fetch(REVISION_URL, {signal, headers: {Accept: 'application/json'}});
    if (res.redirected === true || res.status === 401) {
        throw new PollStop();
    }
    if (!res.ok) {
        throw new Error(`revision ${res.status}`);
    }
    const body = await res.json() as {result_generation?: unknown; poll_after_seconds?: unknown};
    const seconds = body.poll_after_seconds;
    return {
        value: {result_generation: typeof body.result_generation === 'number' ? body.result_generation : null},
        pollAfterSeconds: typeof seconds === 'number' && seconds > 0 ? seconds : null,
    };
}

// The idle test, read at the moment it matters: nothing inside the panel has
// focus and the page is at the top (`afterReturn` is the poller's flag).
const panelIsIdle = (afterReturn: boolean): boolean => shouldAutoApplyRefresh({
    foundOnFirstCheckAfterReturn: afterReturn,
    scrollY: window.scrollY,
    focusInsidePanel: !!document.activeElement?.closest('[data-testid="job-match-panel"]'),
});

// Result cards in the viewport, with where they sit: after newer results are
// applied the first one that is still listed is put back at its offset.
interface ResultAnchor {
    rows: Array<{testid: string; top: number}>;
}
const RESULT_CARD_SELECTOR = '[data-testid^="ranked-job-"]:not([data-testid="ranked-job-matches"]), [data-testid^="ranked-org-"]:not([data-testid="ranked-org-matches"])';
function captureAnchor(): ResultAnchor {
    // The reader's row is the first card that starts inside the visible area
    // (below the phone's sticky bar); a card mostly above it is the fallback.
    const bar = document.querySelector<HTMLElement>('.app-mobile-topbar');
    const visibleTop = bar ? Math.max(0, bar.getBoundingClientRect().bottom) : 0;
    const whole: ResultAnchor['rows'] = [];
    const partial: ResultAnchor['rows'] = [];
    document.querySelectorAll<HTMLElement>(RESULT_CARD_SELECTOR).forEach((card) => {
        const rect = card.getBoundingClientRect();
        if (rect.bottom > 0 && rect.top < window.innerHeight) {
            (rect.top >= visibleTop ? whole : partial).push({testid: card.dataset.testid!, top: rect.top});
        }
    });
    return {rows: [...whole, ...partial]};
}
function restoreAnchor(anchor: ResultAnchor): void {
    for (const row of anchor.rows) {
        const card = Array.from(document.querySelectorAll<HTMLElement>(RESULT_CARD_SELECTOR))
            .find((candidate) => candidate.dataset.testid === row.testid);
        if (card) {
            const delta = card.getBoundingClientRect().top - row.top;
            if (delta !== 0) {
                window.scrollBy({top: delta, left: 0, behavior: 'instant' as ScrollBehavior});
            }
            return;
        }
    }
}

type LoadMode = 'read' | 'accept' | 'auto';

const KEPT_SENTENCE = 'The newer results weren’t ready. Still showing the results you had.';

type PanelPhase = 'loading' | 'error' | 'ready';

// A read answered by the login page (a followed redirect) or a 401 means the
// session ended, not that the server failed (issue #485).
class SessionExpiredError extends Error {}

function pathOf(url: string): string | null {
    try {
        return new URL(url, window.location.href).pathname;
    } catch {
        return null;
    }
}

// A 401, or a followed redirect that ended on the sign-in page (its path, not
// its query string). Any other redirect goes on to the normal handling.
function sessionExpired(res: Response, signInUrl: string): boolean {
    if (res.status === 401) {
        return true;
    }
    if (res.redirected !== true || !res.url) {
        return false;
    }
    const landed = pathOf(res.url);
    return landed !== null && landed === pathOf(signInUrl);
}

/**
 * Parse a JSON response, translating the raw ``res.json()`` DOMException
 * ("Failed to execute 'json' on 'Response'...") that a login redirect or HTML
 * error page produces into truthful, user-facing copy. Only the JSON-parse
 * failure is rewritten: status-code and network errors keep their readable
 * message so the retry path stays informative.
 */
const LOAD_FAILED_MESSAGE = 'We couldn’t load your job matches. Please try again.';
const REFRESH_FAILED_MESSAGE = 'We couldn’t refresh your job matches.';
// Statuses that explain themselves without the ranked list: a failed ranked
// read there keeps the status empty state, under the refresh-failed notice
// because companies can be listed in any of them (issue #609). Any other or
// unknown state needs the list, so a failed ranked read is an error.
const PREREQUISITE_STATES = new Set([
    'no_source', 'source_disabled', 'crawl_running', 'crawl_failed',
    'crawl_stale', 'crawl_empty', 'no_preferences',
]);

async function parseJson<T>(res: Response): Promise<T> {
    try {
        return await res.json();
    } catch {
        throw new Error(LOAD_FAILED_MESSAGE);
    }
}

const ACTION_LABELS: Record<string, string> = {
    suggest_company: 'Suggest a company',
    help: 'View help',
    retry: 'Refresh',
    chat: 'Chat with the assistant',
    complete_profile: 'Complete your profile',
    explore_companies: 'Explore company rankings',
    edit_priorities: 'Edit your priorities',
};

const ACTION_ICONS: Record<string, string> = {
    suggest_company: 'briefcase',
    help: 'help-circle',
    retry: 'refresh-cw',
    chat: 'message-circle',
    complete_profile: 'user',
    explore_companies: 'bar-chart-2',
};

/**
 * Inline stroke icons (feather-style, MIT) rendered with currentColor so the
 * panel never depends on an external icon font being loaded. The round-2
 * visual critique found the header refresh control rendering as an empty
 * outlined square when the webfont was unavailable; inline SVG keeps the
 * glyph visible in every markup path while the accessible name stays on the
 * owning control.
 */
const ICON_PATHS: Record<string, React.ReactNode> = {
    'refresh-cw': (
        <>
            <polyline points="23 4 23 10 17 10" />
            <polyline points="1 20 1 14 7 14" />
            <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
        </>
    ),
    spinner: (
        <>
            <circle cx="12" cy="12" r="10" opacity=".25" />
            <path d="M12 2a10 10 0 0 1 10 10" />
        </>
    ),
    'alert-triangle': (
        <>
            <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
            <line x1="12" y1="9" x2="12" y2="13" />
            <line x1="12" y1="17" x2="12.01" y2="17" />
        </>
    ),
    database: (
        <>
            <ellipse cx="12" cy="5" rx="9" ry="3" />
            <path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3" />
            <path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5" />
        </>
    ),
    'pause-circle': (
        <>
            <circle cx="12" cy="12" r="10" />
            <line x1="10" y1="15" x2="10" y2="9" />
            <line x1="14" y1="15" x2="14" y2="9" />
        </>
    ),
    clock: (
        <>
            <circle cx="12" cy="12" r="10" />
            <polyline points="12 6 12 12 16 14" />
        </>
    ),
    inbox: (
        <>
            <polyline points="22 12 16 12 14 15 10 15 8 12 2 12" />
            <path d="M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
        </>
    ),
    clipboard: (
        <>
            <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
            <rect x="8" y="2" width="8" height="4" rx="1" ry="1" />
        </>
    ),
    search: (
        <>
            <circle cx="11" cy="11" r="8" />
            <line x1="21" y1="21" x2="16.65" y2="16.65" />
        </>
    ),
    layers: (
        <>
            <polygon points="12 2 2 7 12 12 22 7 12 2" />
            <polyline points="2 17 12 22 22 17" />
            <polyline points="2 12 12 17 22 12" />
        </>
    ),
    info: (
        <>
            <circle cx="12" cy="12" r="10" />
            <line x1="12" y1="16" x2="12" y2="12" />
            <line x1="12" y1="8" x2="12.01" y2="8" />
        </>
    ),
    'check-circle': (
        <>
            <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
            <polyline points="22 4 12 14.01 9 11.01" />
        </>
    ),
    'message-circle': (
        <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
    ),
    briefcase: (
        <>
            <rect x="2" y="7" width="20" height="14" rx="2" ry="2" />
            <path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16" />
        </>
    ),
    'help-circle': (
        <>
            <circle cx="12" cy="12" r="10" />
            <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
            <line x1="12" y1="17" x2="12.01" y2="17" />
        </>
    ),
    user: (
        <>
            <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
            <circle cx="12" cy="7" r="4" />
        </>
    ),
    'bar-chart-2': (
        <>
            <line x1="18" y1="20" x2="18" y2="10" />
            <line x1="12" y1="20" x2="12" y2="4" />
            <line x1="6" y1="20" x2="6" y2="14" />
        </>
    ),
    'map-pin': (
        <>
            <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z" />
            <circle cx="12" cy="10" r="3" />
        </>
    ),
    package: (
        <>
            <line x1="16.5" y1="9.4" x2="7.5" y2="4.21" />
            <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" />
            <polyline points="3.27 6.96 12 12.01 20.73 6.96" />
            <line x1="12" y1="22.08" x2="12" y2="12" />
        </>
    ),
    shield: (
        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
    ),
    zap: (
        <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
    ),
    'arrow-right': (
        <>
            <line x1="5" y1="12" x2="19" y2="12" />
            <polyline points="12 5 19 12 12 19" />
        </>
    ),
};

interface IconProps {
    name: string;
    size?: number;
    className?: string;
}

const Icon: React.FC<IconProps> = ({name, size = 16, className = ''}) => (
    <svg xmlns="http://www.w3.org/2000/svg" width={size} height={size}
         viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}
         strokeLinecap="round" strokeLinejoin="round"
         className={`crank-icon${name === 'spinner' ? ' crank-icon-spin' : ''}${className ? ` ${className}` : ''}`}
         aria-hidden="true" focusable="false" data-icon={name}>
        {ICON_PATHS[name] || ICON_PATHS.info}
    </svg>
);

const REQUIREMENT_LABELS: Record<string, string> = {
    'compensation.minimum_salary': 'Minimum salary',
    'compensation.equity_minimum_percent': 'Equity',
    'compensation.require_public_company': 'Public company',
    'work_location.modes': 'Work mode',
    'work_location.countries': 'Country',
    'work_location.max_in_office_days': 'In-office days',
    'geography.regions': 'Region',
    'geography.remote_friendly': 'Remote-friendly',
    'industry': 'Industry',
    'funding_stage': 'Funding stage',
    'culture': 'Culture',
    'vesting.max_cliff_months': 'Cliff',
    'vesting.max_vesting_months': 'Vesting length',
    'vesting.prefer_accelerated': 'Accelerated vesting',
    // Criteria the engine registers UNSUPPORTED (crank.services.preferences
    // CRITERION_SUPPORT). These must never leak internal field names into the
    // UI, so each gets a human label even though it is only ever surfaced in
    // the unsupported notice.
    'compensation.minimum_total_compensation': 'Minimum total compensation',
    'compensation.equity_liquidity_required': 'Equity liquidity requirement',
    'compensation.acceptable_liquidity_events': 'Acceptable liquidity events',
    'compensation.basis': 'Salary basis',
    'compensation.period': 'Pay period',
    'work_location.require_onsite': 'On-site requirement',
    'work_location.office_days_exact': 'Exact in-office days',
    'roles.families': 'Role families',
    'roles.titles': 'Job titles',
    'roles.seniority': 'Seniority',
    'notes': 'Notes',
    'importance': 'Requirement importance',
    'scope.countries': 'Country scope',
    'scope.role_families': 'Role family scope',
};

function requirementLabel(path: string): string {
    return REQUIREMENT_LABELS[path] || path.split('.').pop() || path;
}

/** The list's one-line account of its order (issue #584). The priorities left
 * out of "Priorities met" are the reader's own, so they are named once here,
 * not on every row. An older server sends no figure at all, and then no
 * claim is made about the order. */
function orgOrderNote(orgs: RankedOrgMatch[]): string | null {
    if (orgs.every((org) => org.priorities_met === undefined)) return null;
    const counted = orgs.find((org) => org.priorities_met);
    if (!counted) {
        const perJob = orgs.some((org) => (org.requirements ?? []).some((r) => r.counted === false));
        return perJob
            ? 'None of your priorities can be decided from a fact about a company, so companies are listed by average rating.'
            : 'Companies are listed by average rating.';
    }
    const names = (counted.requirements ?? []).filter((r) => r.counted === false).map((r) => requirementLabel(r.path));
    const order = 'Most priorities met first, then the higher average rating.';
    if (names.length === 0) return order;
    const joined = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
    return `${order} Checked for each job, not counted: ${joined}.`;
}

type FigureKey = 'priorities-met' | 'company-score' | 'fit-score' | 'coverage';

interface Figure {
    key: FigureKey;
    term: {label: string; meaning: string};
    text: string;
    /** The stored value, so rows that only round alike are not called the same. */
    raw: string;
}

const figure = (key: FigureKey, term: Figure['term'], value: unknown, text: string): Figure => (
    {key, term, text, raw: JSON.stringify(value ?? null)}
);

const ratingFigure = (score: number | null | undefined): Figure =>
    figure('company-score', MATCH_TERMS.averageRating, score, score == null ? '—' : `${score.toFixed(1)} / 5`);

const coverageFigure = (coverage: number | null | undefined): Figure =>
    figure('coverage', MATCH_TERMS.requirementCoverage, coverage, coverage == null ? '—' : `${Math.round(coverage * 100)}%`);

/** A job row's figures: company score (/5), fit (/100) and coverage (%) (AC-10). */
const jobFigures = (job: RankedJobMatch): Figure[] => {
    const fit = job.fit_score ?? job.score;
    return [
        ratingFigure(job.company_score),
        figure('fit-score', MATCH_TERMS.fit, fit, fit == null ? '—' : `${fit.toFixed(1)} / 100`),
        // An empty list says nothing is saved, so there is nothing to cover;
        // an older server sends no list, and its figure is kept.
        ...(job.requirements?.length === 0 ? [] : [coverageFigure(job.coverage)]),
    ];
};

/** A company row leads with the figure its list is sorted by, as the company view does (issue #584). */
const orgFigures = (org: RankedOrgMatch): Figure[] => {
    // With nothing saved there is nothing to have met or to cover (issue #619).
    if (org.requirements?.length === 0) return [ratingFigure(org.company_score)];
    const met = org.priorities_met;
    return [
        figure('priorities-met', MATCH_TERMS.prioritiesMet, met && [met.met, met.counted], met ? `${met.met} of ${met.counted}` : '—'),
        ratingFigure(org.company_score),
        coverageFigure(org.coverage),
    ];
};

/** The figures that are the same on every row of a list of two or more. */
function sharedFigures(rows: Figure[][]): Figure[] {
    if (rows.length < 2) return [];
    return rows[0].filter((first) => rows.every((row) => row.find((item) => item.key === first.key)?.raw === first.raw));
}

/** Said once above the list instead of on each of its rows (issue #619). */
function SharedFigures({figures, lead, testid}: {figures: Figure[]; lead: string; testid: string}) {
    if (figures.length === 0) return null;
    return (
        <p className="job-match-shared text-muted small mb-2" data-testid={testid}>
            {lead}{': '}
            {figures.map((item, idx) => (
                <React.Fragment key={item.key}>
                    {idx > 0 && ' · '}
                    <span title={item.term.meaning}>
                        {item.term.label}{' '}<strong>{item.text === '—' ? 'not available' : item.text}</strong>
                    </span>
                </React.Fragment>
            ))}
        </p>
    );
}

/** The words a row or its column heading has room for; the full term stays
 * for assistive technology and in the tooltip. */
const SHORT_LABEL: Record<FigureKey, string> = {
    'priorities-met': 'Priorities', 'company-score': 'Rating', 'fit-score': 'Fit', coverage: 'Coverage',
};

/** The rows' figure labels, printed once on the rows' own grid where the panel
 * is wide enough (popup.css), as the rankings do. Each row keeps its labels for
 * assistive technology, so this line is hidden from it. */
function ListColumns({first, rows, shared}: {first: string; rows: Figure[][]; shared: Figure[]}) {
    const own = rows[0].filter((item) => !shared.some((same) => same.key === item.key));
    return (
        <div className="job-match-columns" aria-hidden="true">
            <span className="job-match-columns-main">{first}</span>
            <span className="job-match-columns-extras">Your priorities</span>
            <span className="job-match-figures">
                {own.map((item) => (
                    <span key={item.key} className="job-match-figure" title={item.term.meaning}>{SHORT_LABEL[item.key]}</span>
                ))}
            </span>
        </div>
    );
}

/** A row's own figures: those its list does not share. */
function RowFigures({figures, shared, scope}: {figures: Figure[]; shared: Figure[]; scope: string}) {
    const own = figures.filter((item) => !shared.some((same) => same.key === item.key));
    if (own.length === 0) return null;
    return (
        <div className="job-match-figures" role="list" aria-label="Match figures">
            {own.map((item) => (
                <span key={item.key} role="listitem" className="job-match-figure">
                    <span className="job-match-figure-label" title={item.term.meaning}>
                        <span className="job-match-figure-short" aria-hidden="true">{SHORT_LABEL[item.key]}</span>
                        <span className="visually-hidden">{item.term.label}</span>
                    </span>
                    <strong className="job-match-figure-value" data-testid={`${scope}-${item.key}`}>{item.text}</strong>
                </span>
            ))}
        </div>
    );
}

/** Reason badges and requirement chips share one cell of the row. Every reason
 * restates a matched requirement, so a row with chips prints no badges: the
 * chip carries the value (issue #619). */
function RowExtras({testid, reasons, requirements, currency, place, canRecheck}: {
    testid: string; reasons: string[]; requirements?: RequirementOutcome[]; currency?: string; place?: string; canRecheck: boolean;
}) {
    const badges = requirements?.length ? [] : reasons;
    // A priority a company is never checked for is named once above the list
    // (orgOrderNote), not as a "?" on each company. A decided one always shows.
    const chips = requirements?.filter((req) => req.counted !== false || req.status !== 'unknown');
    if (badges.length === 0 && !chips?.length) return null;
    return (
        <div className="job-match-extras">
            {badges.length > 0 && (
                <div className="job-match-reasons" data-testid={testid}>
                    {badges.map((reason, idx) => (
                        <span key={idx} className="badge bg-secondary small">{reason}</span>
                    ))}
                </div>
            )}
            <RequirementChips requirements={chips} currency={currency} place={place} canRecheck={canRecheck} />
        </div>
    );
}

/** A company's name opens CRank's own page for it, as on the rankings. */
function CompanyName({id, name, className}: {id: number | null; name: string; className: string}) {
    if (!isCompanyId(id)) {
        return <span className={`${className} text-break`}>{name}</span>;
    }
    return (
        <a href={`/?company=${id}`} className={`${className} job-match-name`} aria-label={`View company: ${name}`}>
            {name}
        </a>
    );
}

// Three semantically distinct chip states (issue #467 round-2): match is
// green/emerald, mismatch is rose, and unknown is amber. Unknown must never
// share the neutral gray metadata treatment — it is a distinct outcome, not
// missing data. Colors live in popup.css (scoped, contrast-checked) so the
// component keeps a single source of truth for the palette.
const REQUIREMENT_STATUS_META: Record<RequirementOutcome['status'], {marker: string; word: string; className: string}> = {
    match: {marker: REQUIREMENT_MARKS.match.marker, word: 'match', className: 'job-match-chip job-match-chip--match'},
    mismatch: {marker: REQUIREMENT_MARKS.mismatch.marker, word: 'mismatch', className: 'job-match-chip job-match-chip--mismatch'},
    unknown: {marker: REQUIREMENT_MARKS.unknown.marker, word: 'unknown', className: 'job-match-chip job-match-chip--unknown'},
};

const evidenceChanged = (req: RequirementOutcome): boolean =>
    req.evidence_status?.state === 'superseded' || req.evidence_status?.state === 'missing';

const lastVerifiedText = (iso: string | null, long = false): string =>
    iso ? `last verified ${formatEvidenceDate(iso, long)}` : 'never verified';

/** The evidence qualifier after a chip's label (issue #473): what backs the
 * outcome, in the shared vocabulary. `spoken` extends the chip's accessible
 * name; `unverified` switches the chip off the solid outcome style, so a
 * stale- or prose-backed match never looks like a verified one. */
function chipQualifier(req: RequirementOutcome): {node: React.ReactNode; spoken: string; unverified: boolean} | null {
    const evidence = req.evidence_status;
    // A requirement citing evidence with no status (an older server answering
    // a newer bundle during a rolling update) gets the cautious default, the
    // same as the model context: sourced, never the solid style.
    if (!evidence) {
        if (req.source_kind !== 'evidence' || req.status === 'unknown') return null;
        return {
            node: <span className="job-match-chip-qualifier-text" title={MATCH_TERMS.sourced.meaning}>{MATCH_TERMS.sourced.label}</span>,
            spoken: MATCH_TERMS.sourced.label,
            unverified: true,
        };
    }
    if (evidence.state === 'stale') {
        return {
            node: <><EvidenceBadge status="stale"/> ({lastVerifiedText(evidence.last_verified_at)})</>,
            spoken: `${EVIDENCE_STATUS_META.stale.label}, ${lastVerifiedText(evidence.last_verified_at, true)}`,
            unverified: true,
        };
    }
    // A requirement the engine could not decide has no fact to qualify.
    if (req.status === 'unknown') return null;
    if (evidence.state === 'verified') {
        // A later observation that disagrees is awaiting review: the fact is
        // still the accepted one, but the chip says so.
        if (evidence.review) {
            const review = evidence.review === 'conflicted' ? 'a conflicting observation is under review' : 'an observation is awaiting review';
            return {
                node: <><EvidenceBadge status="verified"/> <span className="job-match-chip-qualifier-text" title={review}>(under review)</span></>,
                spoken: `${EVIDENCE_STATUS_META.verified.label}, ${review}`,
                unverified: false,
            };
        }
        return {node: <EvidenceBadge status="verified"/>, spoken: EVIDENCE_STATUS_META.verified.label, unverified: false};
    }
    if (evidence.state === 'profile') {
        return {node: <EvidenceBadge status="profile"/>, spoken: EVIDENCE_STATUS_META.profile.label, unverified: true};
    }
    return {
        node: <span className="job-match-chip-qualifier-text" title={MATCH_TERMS.sourced.meaning}>{MATCH_TERMS.sourced.label}</span>,
        spoken: MATCH_TERMS.sourced.label,
        unverified: true,
    };
}

// Only the first letter after a space or a hyphen: "são paulo" is "São Paulo".
const titleCase = (text: string): string => text.replace(/(^|[\s-])(\S)/g, (_, gap, c) => gap + c.toUpperCase());

const PLACE_CODES = ['us', 'usa', 'uk', 'uae', 'eu'];
// What can stand between words: ASCII spaces and punctuation, the middle dot,
// general and CJK punctuation. (Accented letters are none of these.)
const BETWEEN_WORDS = '[\\s!-/:-@\\[-`{-~\\u00b7\\u2010-\\u2027\\u3000-\\u303f]';

// A matched country or region arrives lower-cased and without punctuation
// ("austin tx"): it is shown as the listing writes it ("Austin, TX"). Only whole
// words count, so "us" is not read out of "Austin". Where the listing does not
// hold it, a known code is upper-cased and anything else is title-cased.
const placeName = (text: string, written: string): string => {
    const words = text.split(' ').map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const found = written.normalize('NFKC').match(new RegExp(
        `(^|${BETWEEN_WORDS})(${words.join(`${BETWEEN_WORDS}+`)})(?=$|${BETWEEN_WORDS})`, 'i'));
    if (found) return found[2];
    return PLACE_CODES.indexOf(text) >= 0 ? text.toUpperCase() : titleCase(text);
};

const WORK_MODE: Record<string, string> = {remote: 'Remote', hybrid: 'Hybrid', 'in-office': 'In-office'};

/** What a chip says after its mark, and its full name for assistive technology:
 * the decided value where it speaks for itself, with the priority's name kept
 * in the spoken form (issue #619). `currency` is the listing's own; when it
 * states none, or an older server sends none, no symbol is guessed. `place` is
 * the listing's own place text. */
function chipWords(req: RequirementOutcome, currency?: string, place = ''): {text: string; name: string} {
    const label = requirementLabel(req.path);
    const seen = req.observed;
    const plain = {text: label, name: label};
    if (req.status === 'unknown' || seen == null || seen === '' || typeof seen === 'boolean') return plain;
    const value = String(seen);
    const match = req.status === 'match';
    const named = (shown: string) => ({text: `${label}: ${shown}`, name: `${label}: ${shown}`});
    const alone = (shown: string) => ({text: shown, name: `${label}: ${shown}`});
    switch (req.path) {
        case 'compensation.minimum_salary': {
            // A mismatch can carry a currency code instead of an amount.
            if (!match || !Number.isFinite(Number(seen))) return plain;
            const amount = `${currency ? currencyPrefix(currency) : ''}${Number(seen).toLocaleString('en-US')}+`;
            return {text: `Salary ${amount}`, name: `${label}: ${amount}`};
        }
        case 'compensation.equity_minimum_percent':
            return named(`${value}%${match ? '+' : ''}`);
        case 'work_location.modes': {
            const mode = WORK_MODE[value.toLowerCase()];
            if (!mode) return plain;
            return match ? alone(mode) : named(mode);
        }
        case 'work_location.countries':
        case 'geography.regions':
            // A mismatch carries the listing's whole place text, already on the row.
            return match ? alone(placeName(value, place)) : plain;
        case 'funding_stage': {
            // A stored stage is a letter code; anything else is words already.
            const stage = value.length === 1 ? fundingRoundLabel(value.toUpperCase()) : titleCase(value);
            return match ? alone(stage) : named(stage);
        }
        case 'industry':
        case 'culture':
            return match ? named(value) : plain;
        default:
            return plain;
    }
}

/** Per-requirement chips in three visually distinct, non-color-duplicated
 * states, each qualified by the read-time status of the fact behind it. */
function RequirementChips({requirements, currency, place, canRecheck}: {
    requirements?: RequirementOutcome[]; currency?: string; place?: string; canRecheck: boolean;
}) {
    if (!requirements || requirements.length === 0) {
        return null;
    }
    return (
        <div className="job-match-chips" role="list" aria-label="Requirement outcomes">
            {requirements.map((req, idx) => {
                const label = requirementLabel(req.path);
                if (evidenceChanged(req)) {
                    // The stored outcome rests on a fact that was replaced or
                    // removed, so it is shown as neither match nor mismatch.
                    return (
                        <span key={idx} role="listitem"
                              className="job-match-chip job-match-chip--changed small fw-normal"
                              data-testid={`requirement-${req.path}`}
                              data-status={req.status}
                              data-evidence-state={req.evidence_status!.state}
                              aria-label={`${label}: evidence changed${canRecheck ? ', refresh matches' : ''}`}>
                            <span aria-hidden="true">{EVIDENCE_CHANGED_MARKER}</span>{' '}
                            {/* The dot stays with the label: a wrapped chip
                                never starts a line with a stray dot. */}
                            <span>{label}<span className="job-match-chip-sep" aria-hidden="true"> ·</span></span>{' '}
                            <span className="job-match-chip-qualifier" title={MATCH_TERMS.changed.meaning}>
                                {/* No call to refresh while re-checking is
                                    paused: nothing on the page can do it. */}
                                {MATCH_TERMS.changed.label}{canRecheck ? ' — refresh' : ''}
                            </span>
                        </span>
                    );
                }
                const meta = REQUIREMENT_STATUS_META[req.status] || REQUIREMENT_STATUS_META.unknown;
                const qualifier = chipQualifier(req);
                const words = chipWords(req, currency, place);
                return (
                    <span key={idx} role="listitem"
                          className={`${meta.className}${qualifier?.unverified ? ' job-match-chip--unverified' : ''} small fw-normal`}
                          data-testid={`requirement-${req.path}`}
                          data-status={req.status}
                          data-evidence-state={req.evidence_status?.state}
                          aria-label={`${words.name}: ${meta.word}${qualifier ? `, ${qualifier.spoken}` : ''}`}>
                        <span aria-hidden="true">{meta.marker}</span>{' '}
                        <span>{words.text}{qualifier && <span className="job-match-chip-sep" aria-hidden="true"> ·</span>}</span>
                        {qualifier && <>{' '}<span className="job-match-chip-qualifier">{qualifier.node}</span></>}
                    </span>
                );
            })}
        </div>
    );
}

const anyEvidenceChanged = (matches: {requirements?: RequirementOutcome[]}[]): boolean =>
    matches.some((match) => (match.requirements || []).some(evidenceChanged));

type RecheckState =
    | {kind: 'idle'}
    | {kind: 'running'; wasPaused: boolean}
    | {kind: 'paused'}
    | {kind: 'limited'; retryAfter: number | null}
    | {kind: 'failed'};
const RECHECK_IDLE: RecheckState = {kind: 'idle'};

interface RecheckAnswer {
    state: RecheckState;
    /** True when the answer can have changed what the read endpoints return. */
    reread: boolean;
    /** Spoken once the notice is gone, when nothing visible says what happened. */
    announcement: string;
}

const RECHECK_FAILED: RecheckAnswer = {state: {kind: 'failed'}, reread: false, announcement: ''};

/** Ask the server to re-check the stored matches and classify its answer
 * (issue #473): refreshed, nothing to refresh, paused by the operator,
 * asked again too soon, or failed. */
async function requestRecheck(): Promise<RecheckAnswer> {
    let response: Response;
    let body: {status?: unknown; retry_after?: unknown} | null = null;
    try {
        response = await csrfFetch('/api/job-matches/refresh/', {method: 'POST'});
        body = await response.json().catch(() => null);
    } catch {
        return RECHECK_FAILED;
    }
    if (response.status === 429) {
        const seconds = Number(body?.retry_after ?? response.headers.get('Retry-After'));
        return {
            state: {kind: 'limited', retryAfter: Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : null},
            reread: false, announcement: '',
        };
    }
    const status = response.ok ? body?.status : 'failed';
    if (status === 'disabled') {
        return {state: {kind: 'paused'}, reread: false, announcement: ''};
    }
    if (status === 'published') {
        return {state: RECHECK_IDLE, reread: true, announcement: 'Matches re-checked.'};
    }
    if (status === 'not_needed') {
        return {state: RECHECK_IDLE, reread: true, announcement: 'Your matches were already up to date.'};
    }
    if (typeof status !== 'string' || status === 'failed') {
        return RECHECK_FAILED;
    }
    // Any other answer (the results were superseded while computing, or there
    // is nothing saved to compute from): show the state as it now is.
    return {state: RECHECK_IDLE, reread: true, announcement: 'Showing your latest matches.'};
}

const recheckSentence = (recheck: RecheckState, stale: boolean): string => {
    switch (recheck.kind) {
        case 'running':
            return 'Re-checking your matches…';
        case 'paused':
            // This notice stands in for the stale banner, so it also says
            // when every result predates the latest priorities.
            return stale
                ? 'Re-checking is paused right now, so these results may be out of date: they were computed before your latest priorities, and those marked “Evidence changed” rest on replaced evidence.'
                : 'Re-checking is paused right now, so results marked “Evidence changed” may be out of date.';
        case 'limited':
            return recheck.retryAfter
                ? `A re-check was just requested. Try again in about ${recheck.retryAfter} seconds.`
                : 'A re-check was just requested. Try again shortly.';
        case 'failed':
            return 'The re-check did not finish. Try again in a moment.';
        default:
            return 'Refresh to re-check them.';
    }
};

/** One consolidated notice when any shown outcome rests on evidence that has
 * since been replaced or removed (issue #473 AC9): the chips say which, and
 * this carries the >=44px refresh action. It stands in for the stale banner,
 * which the same change also raises. It stays mounted through a re-check so
 * its live region reports the outcome; while one runs the button is
 * `aria-disabled` (it keeps focus), and while re-checking is paused there is
 * no button, because pressing it could not succeed; the header's refresh
 * still asks again and re-reads whatever the answer. */
function EvidenceChangedNotice({matches, recheck, stale, held, onRefresh}: {
    matches: {requirements?: RequirementOutcome[]}[];
    recheck: RecheckState;
    stale: boolean;
    /** Newer results are waiting behind "Refresh results": this notice keeps
     * its sentence but offers no second refresh until they are loaded. */
    held: boolean;
    onRefresh: (event: React.MouseEvent<HTMLElement>) => void;
}) {
    if (!anyEvidenceChanged(matches)) {
        return null;
    }
    const running = recheck.kind === 'running';
    const heldNow = held && !running;
    return (
        <div className="alert alert-warning py-2 small mb-3" role="status" aria-live="polite" id="job-match-notice"
             data-testid="evidence-changed-notice" data-recheck={recheck.kind} aria-busy={running || undefined}>
            <div className="job-match-stale-banner">
                <Icon name="clock" className="job-match-stale-icon" />
                <span className="job-match-stale-message">
                    Some company evidence changed after these matches were computed.{' '}
                    {heldNow ? 'Refresh results above to see the latest.' : recheckSentence(recheck, stale)}
                </span>
                {!heldNow && recheck.kind !== 'paused' && !(running && recheck.wasPaused) && (
                    <button type="button"
                            className={`btn btn-sm btn-outline-light job-match-stale-refresh${running ? ' job-match-refresh-busy' : ''}`}
                            onClick={onRefresh} aria-disabled={running || undefined}
                            data-testid="evidence-changed-refresh">
                        <Icon name={running ? 'spinner' : 'refresh-cw'} className="me-1" />
                        {running ? 'Re-checking…' : recheck.kind === 'failed' ? 'Try again' : 'Refresh matches'}
                    </button>
                )}
            </div>
        </div>
    );
}

const LEGEND_STATUSES = ['verified', 'stale', 'profile'] as const;
const LEGEND_MARKS = ['match', 'mismatch', 'unknown'] as const;

/** The job-card vocabulary in one place (issue #473): the same definitions
 * as "How ranking works" on the rankings page, which this page lacks. */
// Which row type shows a figure that only one of them has.
const LEGEND_WHERE: Record<string, string> = {
    [MATCH_TERMS.fit.label]: 'On job rows.',
    [MATCH_TERMS.prioritiesMet.label]: 'On company rows.',
};

function MatchLegend() {
    const box = React.useRef<HTMLDetailsElement>(null);
    const link = React.useRef<HTMLElement>(null);
    React.useEffect(() => {
        // Open, it lies over the list and would hide a focused link behind it.
        const details = box.current!;
        const summary = link.current!;
        const close = () => { details.open = false; };
        const onKey = (event: KeyboardEvent) => {
            if (event.key !== 'Escape' || !details.open) return;
            // One press closes one thing: the assistant drawer listens for
            // Escape on the document too, and must not hear this one.
            event.stopPropagation();
            close();
            summary.focus();
        };
        // Focus or a press anywhere else. A press on the definitions' own text
        // focuses the nearest focusable ancestor (<main tabindex="-1">), so
        // focus on something that holds the panel has not left it.
        const onElsewhere = (event: Event) => {
            const target = event.target as Node;
            if (!details.open || details.contains(target)) return;
            // Nor when it lands in the assistant: the chat takes focus after
            // every reply, and sits beside the panel or above it.
            if (event.type === 'focusin'
                && (target.contains(details) || (target as Element).closest('#assistant-panel'))) return;
            close();
        };
        document.addEventListener('keydown', onKey, true);
        document.addEventListener('focusin', onElsewhere);
        document.addEventListener('pointerdown', onElsewhere);
        return () => {
            document.removeEventListener('keydown', onKey, true);
            document.removeEventListener('focusin', onElsewhere);
            document.removeEventListener('pointerdown', onElsewhere);
        };
    }, []);
    return (
        <details ref={box} className="how-ranking-works how-ranking-works--inline job-match-legend" data-testid="job-match-legend">
            <summary ref={link} className="how-ranking-works-summary">What these labels mean</summary>
            <div className="how-ranking-works-content">
                <dl className="ranking-definitions mb-0">
                    {[MATCH_TERMS.averageRating, MATCH_TERMS.fit, MATCH_TERMS.prioritiesMet, MATCH_TERMS.requirementCoverage].map((term) => (
                        <React.Fragment key={term.label}>
                            <dt>{term.label}</dt>
                            <dd>{LEGEND_WHERE[term.label] ? `${LEGEND_WHERE[term.label]} ` : ''}{term.meaning}</dd>
                        </React.Fragment>
                    ))}
                    <dt>Requirement chips</dt>
                    <dd>
                        {/* Each mark is followed by its word; the mark alone is
                            decoration for assistive technology. */}
                        <ul className="evidence-legend list-unstyled mb-0" data-testid="requirement-mark-legend">
                            {LEGEND_MARKS.map((key) => (
                                <li key={key}>
                                    <span className="evidence-badge">
                                        <span className="evidence-badge-marker" aria-hidden="true">{REQUIREMENT_MARKS[key].marker}</span>
                                        {' '}{REQUIREMENT_MARKS[key].label}
                                    </span>: {REQUIREMENT_MARKS[key].meaning}
                                </li>
                            ))}
                        </ul>
                    </dd>
                    <dt>Evidence behind a requirement</dt>
                    <dd>
                        <ul className="evidence-legend list-unstyled mb-0">
                            {LEGEND_STATUSES.map((status) => (
                                <li key={status}><EvidenceBadge status={status}/>: {EVIDENCE_STATUS_META[status].meaning}</li>
                            ))}
                            <li><span className="evidence-badge">{MATCH_TERMS.sourced.label}</span>: {MATCH_TERMS.sourced.meaning}</li>
                            <li>
                                <span className="evidence-badge">
                                    <span className="evidence-badge-marker" aria-hidden="true">{EVIDENCE_CHANGED_MARKER}</span>
                                    {' '}{MATCH_TERMS.changed.label}
                                </span>: {MATCH_TERMS.changed.meaning}
                            </li>
                            <li><span className="evidence-badge">{MATCH_TERMS.unqualified.label}</span>: {MATCH_TERMS.unqualified.meaning}</li>
                        </ul>
                    </dd>
                </dl>
            </div>
        </details>
    );
}

type ReloadHandler = (event: React.MouseEvent<HTMLElement>) => void;

/** The one alert box above the results (issue #485). `aria-disabled` and the
 * spinner mark a read in flight; the label never changes, so the control keeps
 * its size and its focus. */
function ReloadButton({label, testid, running, onReload, extraClass}: {
    label: string; testid: string; running: boolean; onReload: ReloadHandler; extraClass?: string;
}) {
    return (
        <button type="button" className={`btn btn-sm btn-outline-light job-match-stale-refresh${extraClass ? ` ${extraClass}` : ''}`} onClick={onReload}
                aria-disabled={running || undefined} data-testid={testid}>
            <Icon name={running ? 'spinner' : 'refresh-cw'} className="me-1" />{label}
        </button>
    );
}

function NoticeBox({tone, testid, icon, children, button, folded}: {
    tone: 'warning' | 'info';
    testid: string;
    icon: string;
    children: React.ReactNode;
    button?: React.ReactNode;
    folded?: React.ReactNode;
}) {
    return (
        <div className={`alert alert-${tone} py-2 small mb-3`} role="status" aria-live="polite" data-testid={testid}>
            <div className={`job-match-stale-banner${button ? '' : ' job-match-stale-banner--plain'}${folded ? ' job-match-stale-banner--folded' : ''}`}>
                <Icon name={icon} className="job-match-stale-icon" />
                <span className="job-match-stale-message">
                    {children}
                    {folded && <span className="job-match-notice-folded d-block text-muted mt-1" data-testid="notice-folded">{folded}</span>}
                </span>
                {button}
            </div>
        </div>
    );
}

const STALE_SENTENCE = 'Newer data or priorities exist.';
const STALE_FOLDED_SENTENCE = 'The results below were computed before your latest priorities or data.';

/** Exactly one alert box, whatever is true (issue #485). Priority: a failed
 * refresh, degraded coverage, stale results, a crawl in flight. The box
 * carries its own sentence and control; at most one other condition is folded
 * into a single muted line inside it. A crawl is never folded, and a stale
 * flag is not folded under a failed refresh (its sentence gives the age). */
function NoticeStack({emptyState, failed, stale, pending, running, onReload}: {
    emptyState: EmptyStatePayload;
    failed: {since: string | null; lastChecked: string | null; countOnly: boolean} | null;
    stale: boolean;
    pending: boolean;
    running: boolean;
    onReload: ReloadHandler;
}) {
    const coverage = emptyState.state === 'partial_coverage' ? emptyState.coverage : undefined;
    const allFailing = !!coverage && coverage.failing_sources >= coverage.enabled_sources;
    if (failed) {
        const folded = !coverage ? null : allFailing
            ? 'No job source is returning listings right now.'
            : `${coverage.failing_sources} of ${coverage.enabled_sources} job sources aren’t returning listings.`;
        return (
            <NoticeBox tone="warning" testid="refresh-failed-notice" icon="alert-triangle" folded={folded}
                       button={<ReloadButton label="Try again" testid="refresh-failed-retry" running={running} onReload={onReload} />}>
                {failed.lastChecked === null ? <strong>Couldn’t load your matches.</strong> : (
                    <>
                        <strong>Couldn’t refresh.</strong>{' '}
                        {failed.since
                            ? (failed.countOnly ? `This count is from ${failed.since}.` : `Showing results from ${failed.since}.`)
                            : `Last checked ${failed.lastChecked}.`}
                    </>
                )}
            </NoticeBox>
        );
    }
    if (coverage) {
        return (
            <NoticeBox tone="warning" testid="coverage-notice" icon="database"
                       folded={stale ? STALE_SENTENCE : null}>
                {allFailing
                    ? 'No job source is returning listings right now. These are the last results we have, so some openings may be missing.'
                    : `Coverage is limited: ${coverage.failing_sources} of ${coverage.enabled_sources} job sources aren’t returning listings right now, so some openings may be missing.`}
                {emptyState.inventory && (
                    <span className="d-block text-muted mt-1">{inventoryText(emptyState.inventory)}</span>
                )}
            </NoticeBox>
        );
    }
    if (stale) {
        // `pending` says a recompute is switched on, not that one is running:
        // nothing for the reader to press, and nothing promised.
        return pending ? (
            <NoticeBox tone="warning" testid="stale-notice" icon="clock">
                {STALE_SENTENCE} These results are waiting to be updated.
            </NoticeBox>
        ) : (
            <NoticeBox tone="warning" testid="stale-notice" icon="clock"
                       button={<ReloadButton label="Check again" testid="stale-refresh" running={running} onReload={onReload} />}>
                {STALE_SENTENCE}
            </NoticeBox>
        );
    }
    if (emptyState.refreshing) {
        return (
            <NoticeBox tone="info" testid="refresh-notice" icon="spinner">
                Job listings are being gathered right now. These are your current results.
            </NoticeBox>
        );
    }
    return null;
}

/** Criteria matching cannot evaluate, as one muted line under the timestamp
 * and the inventory line (issue #485). It arrives with the results and is not
 * a change to announce, so it has no role and no live region. Field paths are
 * mapped to human labels (requirementLabel) so an internal name like
 * ``minimum_total_compensation`` never reaches the DOM. */
function UnsupportedNotice({unsupported}: {unsupported?: string[]}) {
    if (!unsupported || unsupported.length === 0) {
        return null;
    }
    return (
        <p className="text-muted small mb-3" data-testid="unsupported-notice">
            Not used in these matches: {unsupported.map(requirementLabel).join(', ')}.
        </p>
    );
}

function formatWhen(iso: string | null | undefined): string | null {
    if (!iso) {
        return null;
    }
    const d = new Date(iso);
    return isNaN(d.getTime()) ? null : d.toLocaleString(undefined, {dateStyle: 'medium', timeStyle: 'short'});
}

/** The `ok` inventory line sits directly under the timestamp (issue #485). */
function InventoryAge({emptyState, paired = false}: {emptyState: EmptyStatePayload; paired?: boolean}) {
    if (emptyState.state !== 'ok' || !emptyState.inventory) {
        return null;
    }
    // `paired`: the unsupported-criteria line follows.
    return (
        <p className={`text-muted small ${paired ? 'mb-1' : 'mb-3'}`} data-testid="inventory-age">
            {inventoryText(emptyState.inventory)}
        </p>
    );
}

const hasInventoryAge = (emptyState: EmptyStatePayload): boolean => emptyState.state === 'ok' && !!emptyState.inventory;

/** Results-generated timestamp (issue #467 round-2): a visible, readable
 * <time> line shown in both healthy and stale views so the user can see when
 * the matches were computed. */
function ResultTimestamp({revision, paired = false, updated = 'off'}: {
    revision?: RevisionBlock | null;
    paired?: boolean;
    /** An idle auto-apply just replaced the list: mark it until the reader acts
     * ('seen' keeps the mark's box, hidden, so its line never re-wraps under a press). */
    updated?: 'off' | 'on' | 'seen';
}) {
    const iso = revision?.generated_at;
    const when = formatWhen(iso);
    if (!iso || !when) {
        return null;
    }
    // `paired`: another muted line follows, so the lines read as one group.
    return (
        <p className={`text-muted small ${paired ? 'mb-1' : 'mb-3'}`} data-testid="results-timestamp">
            Results generated at{' '}
            <time dateTime={iso}>{when}</time>
            {updated !== 'off' && (
                <span className={`badge text-bg-info ms-2${updated === 'seen' ? ' invisible' : ''}`}
                      data-testid={updated === 'on' ? 'results-updated-badge' : 'results-updated-badge-seen'}
                      aria-hidden={updated === 'seen' || undefined}>Updated</span>
            )}
        </p>
    );
}

function inventoryText(inventory: NonNullable<EmptyStatePayload['inventory']>): string {
    const parts: string[] = [`${inventory.active_listings} active listing${inventory.active_listings === 1 ? '' : 's'} checked`];
    if (inventory.last_success_at) {
        const refreshed = new Date(inventory.last_success_at);
        if (!isNaN(refreshed.getTime())) {
            parts.push(`inventory last refreshed ${refreshed.toLocaleDateString(undefined, {dateStyle: 'medium'})}`);
        } else if (inventory.age_hours !== null && inventory.age_hours !== undefined) {
            parts.push(`inventory last refreshed ${inventory.age_hours}h ago`);
        }
    }
    return parts.join(' · ');
}

export interface JobMatchPanelProps {
    // Hydrated server-side (issue #465): /chat/ is now reachable by
    // anonymous visitors, and every /api/job-matches/* endpoint below is
    // @login_required, so an anonymous fetch would 302 to the login page
    // and this panel's res.json() would throw on the returned HTML. Gate
    // the fetch entirely instead of surfacing that as a generic error.
    isAuthenticated?: boolean;
    signInUrl?: string;
}

// The preferences revision the user is looking at: the one this tab last saved
// (>= the stored rows' revision), else the stored rows' own while they are
// current. Stale rows with no known edit report nothing rather than a lagging value.
function currentPreferenceRevision(
    revision: {preference_revision?: number | null; stale?: boolean} | null,
): number | undefined {
    const stored = typeof revision?.preference_revision === 'number' ? revision.preference_revision : undefined;
    const saved = getWorkspaceSnapshot().prioritiesRevision;
    if (saved !== null && (stored === undefined || saved >= stored)) {
        return saved;
    }
    return revision?.stale === true ? undefined : stored;
}

const JobMatchPanel: React.FC<JobMatchPanelProps> = ({isAuthenticated = true, signInUrl = '/accounts/login/'}) => {
    const [phase, setPhase] = React.useState<PanelPhase>('loading');
    const [emptyState, setEmptyState] = React.useState<EmptyStatePayload | null>(null);
    const [matchCount, setMatchCount] = React.useState<number>(0);
    const [rankedMatches, setRankedMatches] = React.useState<RankedMatchesPayload | null>(null);
    // Revision block of the persisted result list (/api/job-matches/), which is
    // the only surface that can flag a stale result (the ranked endpoint is
    // recomputed live and is never stale).
    const [storedRevision, setStoredRevision] = React.useState<RevisionBlock | null>(null);

    // Mirror the workspace assistant's open/closed state (issue #469
    // re-critique): while the panel is open the floating launcher leaves the
    // DOM, so the match-panel "chat" action relabels to a secondary
    // "Focus assistant" affordance instead of a redundant open action.
    const [assistantOpen, setAssistantOpen] = React.useState<boolean>(
        () => getWorkspaceSnapshot().visibility === 'open',
    );
    React.useEffect(() => subscribeWorkspace(() => {
        setAssistantOpen(getWorkspaceSnapshot().visibility === 'open');
    }), []);

    // Latest-request guard (issue #479): overlapping refreshes must never let
    // an older response overwrite a newer one, and a response whose
    // result_generation is lower than the one on screen is discarded.
    const guardRef = React.useRef(createLatestGuard());
    const shownGenerationRef = React.useRef<number | null>(null);
    // Issue #485: the generation on screen (for the notice), the newest one a
    // poll has seen, and whether an idle auto-apply is running (the notice
    // stays hidden while it does, so it never flashes).
    const [shownGeneration, setShownGeneration] = React.useState<number | null>(null);
    const [seenGeneration, setSeenGeneration] = React.useState<number | null>(null);
    const [autoApplying, setAutoApplying] = React.useState(false);
    // The interval the status read names: undefined before any read (and from
    // older servers) means the default, null is the off switch.
    const [pollSeconds, setPollSeconds] = React.useState<number | null | undefined>(undefined);
    // Why the newer results are still not on screen after a press (a failed
    // or mismatched read), shown inside the notice; and the "Updated" badge
    // that marks an idle auto-apply until the reader scrolls or presses.
    const [keptNote, setKeptNote] = React.useState<string | null>(null);
    const [updatedBadge, setUpdatedBadge] = React.useState<'off' | 'on' | 'seen'>('off');
    const keptNoteRef = React.useRef<string | null>(null);
    keptNoteRef.current = keptNote;
    // Set by a purge: no revision request is sent until a hydration that
    // observed the account (an `unobserved` one neither starts nor stops it).
    const [pollBlocked, setPollBlocked] = React.useState(false);
    const pollerRef = React.useRef<{start: () => void; stop: () => void} | null>(null);
    const anchorRef = React.useRef<ResultAnchor | null>(null);

    // Account this panel fetches for. Starts at the server-rendered value and
    // is re-resolved from the next `crank:auth-hydrated` after a cross-tab
    // private-state purge, so a tab whose session another tab just ended shows
    // the signed-out state instead of a job-match error that can never clear.
    const [authed, setAuthed] = React.useState(isAuthenticated);
    React.useEffect(() => setAuthed(isAuthenticated), [isAuthenticated]);
    // Signed in again: the "ended" wording is over.
    // A defensive reset that nothing can observe today: the purge and hydration
    // handlers repeat both statements. Removal or justification: issue #485.
    React.useEffect(() => {
        if (authed) {
            setSessionEnded(false);
            endedByPanelRef.current = false;
        }
    }, [authed]);
    const awaitingHydrationRef = React.useRef(false);

    // Issue #485: once a result set is on screen every later read is quiet. The
    // skeleton is only for a first load and the load after a purge; a failed
    // quiet read leaves the last-known results with a notice instead.
    const hasResultsRef = React.useRef(false);
    const [refreshFailed, setRefreshFailedState] = React.useState(false);
    const [refreshRunning, setRefreshRunningState] = React.useState(false);
    // Mirrors of the two flags for handlers that must read them synchronously:
    // a second press while a read runs sends nothing and aborts nothing.
    const refreshRunningRef = React.useRef(false);
    const refreshFailedRef = React.useRef(false);
    const setRefreshRunning = React.useCallback((value: boolean) => {
        refreshRunningRef.current = value;
        setRefreshRunningState(value);
    }, []);
    const setRefreshFailed = React.useCallback((value: boolean) => {
        refreshFailedRef.current = value;
        setRefreshFailedState(value);
    }, []);
    // One visually hidden status line: what the client knows (a read started,
    // a read ended). A first failure is announced by the failed notice itself.
    const [readNote, setReadNote] = React.useState('');
    // When the ranked list was last read: null until a ranked read succeeds.
    const [lastLoadedAt, setLastLoadedAt] = React.useState<string | null>(null);
    const listReadRef = React.useRef(false);
    // Priorities revision when the ranked list was last successfully read (#624).
    const listReadPrioritiesRevRef = React.useRef<number | null>(null);
    // Bumped whenever a read settles, so focus can be put back (below).
    const [settled, setSettled] = React.useState(0);
    // The session ended under a read (a redirect or a 401): the signed-out card
    // then says so, and focus follows a read that was started from the panel.
    const [sessionEnded, setSessionEnded] = React.useState(false);
    const endedFocusRef = React.useRef(false);
    // True while `authed` is false because this panel saw the session end, not
    // because the page was rendered signed out.
    const endedByPanelRef = React.useRef(false);
    // The control a read was started from, when that control is replaced by
    // the read's outcome (see the effect that moves focus).
    const refocusRef = React.useRef<HTMLElement | null>(null);

    const emptyStateRef = React.useRef<EmptyStatePayload | null>(null);
    emptyStateRef.current = emptyState;
    const matchCountRef = React.useRef(0);
    matchCountRef.current = matchCount;
    const rankedMatchesRef = React.useRef<RankedMatchesPayload | null>(null);
    rankedMatchesRef.current = rankedMatches;

    const resetShownState = React.useCallback(() => {
        hasResultsRef.current = false;
        shownGenerationRef.current = null;
        setShownGeneration(null);
        setSeenGeneration(null);
        setPollSeconds(undefined);
        setAutoApplying(false);
        setKeptNote(null);
        setUpdatedBadge('off');
        anchorRef.current = null;
        setRefreshFailed(false);
        setLastLoadedAt(null);
        listReadRef.current = false;
        listReadPrioritiesRevRef.current = null;
        setEmptyState(null);
        setMatchCount(0);
        setRankedMatches(null);
        setStoredRevision(null);
    }, [setRefreshFailed]);

    // Drop everything that belongs to the account that was signed in.
    const clearShownResults = React.useCallback(() => {
        refocusRef.current = null;
        setRefreshRunning(false);
        setReadNote('');
        resetShownState();
        setPhase('loading');
    }, [resetShownState, setRefreshRunning]);

    const loadStatus = React.useCallback(async (quietRequested: boolean, mode: LoadMode = 'read') => {
        if (!authed) return;
        const quiet = quietRequested || hasResultsRef.current;
        const request = guardRef.current.begin();
        // Focus on a panel control when the read starts: if the session ends
        // under it, focus is put on the heading rather than dropped to <body>.
        const fromPanel = !!document.activeElement?.closest('[data-testid="job-match-panel"]');
        if (!quiet) {
            setPhase('loading');
        } else {
            setRefreshRunning(true);
            setReadNote('Checking your job matches…');
        }
        setAutoApplying(mode === 'auto');
        // The kept sentence leaves with this press: hold the row through it.
        if (keptNoteRef.current !== null && hasResultsRef.current) {
            anchorRef.current = captureAnchor();
        }
        setKeptNote(null);
        const hasShownList = () => {
            const shown = rankedMatchesRef.current;
            return !!(shown && (
                (shown.job_matches && shown.job_matches.length > 0) ||
                (shown.organization_matches && shown.organization_matches.length > 0)
            ));
        };
        const hasShownCount = () => !hasShownList() && emptyStateRef.current?.state === 'ok' && matchCountRef.current > 0;
        const readAll = async () => {
            const [statusRes, matchRes, rankedRes] = await Promise.all([
                fetch('/api/job-matches/status/', {signal: request.signal}),
                fetch('/api/job-matches/?page=1&page_size=1', {signal: request.signal}),
                // A dropped ranked read is a failed one, not a failed load:
                // the status still decides what the panel says (#609).
                fetch('/api/job-matches/ranked/?limit=10', {signal: request.signal})
                    .catch(() => ({ok: false}) as Response),
            ]);
            if ([statusRes, matchRes, rankedRes].some((res) => sessionExpired(res, signInUrl))) {
                throw new SessionExpiredError();
            }
            if (!statusRes.ok) {
                // Never expose raw implementation details (issue #467 round-2):
                // an HTTP status code reads as an internal error to a user, so
                // it is rewritten to actionable copy with a labelled retry.
                throw new Error(hasResultsRef.current ? REFRESH_FAILED_MESSAGE : LOAD_FAILED_MESSAGE);
            }
            const statusData: EmptyStatePayload = await parseJson(statusRes);
            // A failed ranked read says nothing about whether matches exist:
            // never present it as "No matches" or a count-only view (#609).
            // If results (or a verified count/no-matches view) are already on
            // screen, keep them and apply the fresh status under the notice;
            // if a prerequisite state was shown and prerequisites are now met,
            // leave the stale prerequisite text for the error card (#624).
            if (!rankedRes.ok) {
                if (mode !== 'read' && hasResultsRef.current) {
                    throw new Error(REFRESH_FAILED_MESSAGE);
                }
                const canKeepOnScreen = hasResultsRef.current
                    ? (hasShownList()
                        || (hasShownCount() && (statusData.state === 'ok' || PREREQUISITE_STATES.has(statusData.state)))
                        || PREREQUISITE_STATES.has(statusData.state)
                        || (emptyStateRef.current?.state === statusData.state
                            && listReadRef.current
                            && listReadPrioritiesRevRef.current === getWorkspaceSnapshot().prioritiesRevision))
                    : PREREQUISITE_STATES.has(statusData.state);
                if (!canKeepOnScreen) {
                    if (request.isLatest()) {
                        resetShownState();
                    }
                    throw new Error(LOAD_FAILED_MESSAGE);
                }
            }
            let matchData: {count?: number; results?: RankedJobMatch[]} | null = null;
            if (matchRes.ok) {
                matchData = await parseJson<{count?: number; results?: RankedJobMatch[]}>(matchRes);
            }
            const rankedData: RankedMatchesPayload | null = rankedRes.ok
                ? await parseJson<RankedMatchesPayload>(rankedRes)
                : null;
            return {statusData, matchData, rankedData};
        };
        try {
            let {statusData, matchData, rankedData} = await readAll();
            if (!request.isLatest()) {
                return;
            }
            if (rankedData === null && hasResultsRef.current) {
                setEmptyState(statusData);
                setPollSeconds(statusData.poll_after_seconds);
                if (hasShownCount() && PREREQUISITE_STATES.has(statusData.state)) {
                    setMatchCount(0);
                    setStoredRevision(null);
                }
                const again = listReadRef.current ? 'refresh' : 'load';
                setReadNote(refreshFailedRef.current ? `Couldn’t ${again} your job matches again.` : '');
                setRefreshFailed(true);
                setRefreshRunning(false);
                setAutoApplying(false);
                setSettled((n) => n + 1);
                setPhase('ready');
                return;
            }
            const agree = () => readsAgree(
                rankedData, matchData?.results?.[0]?.revision?.result_generation ?? null,
                statusData.result_generation ?? null);
            if (mode !== 'read' && !agree()) {
                // The three reads straddled a publish: one more try, then keep
                // what is shown (issue #485, AC 11).
                ({statusData, matchData, rankedData} = await readAll());
                if (!request.isLatest()) {
                    return;
                }
            }
            const revision = matchData?.results?.[0]?.revision ?? null;
            if (!acceptsGeneration(shownGenerationRef.current, rankedData, revision?.result_generation ?? null,
                                   statusData.result_generation ?? null)
                || (shownGenerationRef.current !== null && !agree())) {
                // Older, unverifiable or endpoint-mismatched result set:
                // keep what is shown (and the notice, when it is up).
                setRefreshRunning(false);
                setRefreshFailed(false);
                setAutoApplying(false);
                if (mode !== 'read') {
                    // The sentence grows the notice above the list: hold the row.
                    if (hasResultsRef.current) {
                        anchorRef.current = captureAnchor();
                    }
                    setKeptNote(KEPT_SENTENCE);
                }
                // The notice announces its own added sentence: say it once.
                setReadNote(mode === 'read' ? 'Finished checking your job matches.' : '');
                setSettled((n) => n + 1);
                setPhase('ready');
                return;
            }
            if (mode === 'auto' && !panelIsIdle(true)) {
                // The reader scrolled or focused something in the panel while
                // the reads were out: show the notice instead and change
                // nothing (issue #485, the idle rule at the moment it lands).
                anchorRef.current = captureAnchor();
                setAutoApplying(false);
                setRefreshRunning(false);
                setReadNote('');
                setSettled((n) => n + 1);
                setPhase('ready');
                return;
            }
            const generation = displayedGeneration(
                rankedData, revision?.result_generation ?? null, statusData.result_generation ?? null);
            setEmptyState(statusData);
            setPollSeconds(statusData.poll_after_seconds);
            if (matchData) {
                setMatchCount(matchData.count || 0);
                setStoredRevision(revision);
            }
            const changed = generation !== null && shownGenerationRef.current !== null
                && generation > shownGenerationRef.current;
            if (generation !== null) {
                shownGenerationRef.current = generation;
                setShownGeneration(generation);
            }
            // Every quiet read that replaces a set on screen holds the row
            // being read: the notice, the stale box and the header all go with
            // it, so the row would move whichever control asked.
            if (hasResultsRef.current) {
                anchorRef.current = captureAnchor();
            }
            // After the capture: a hidden mark's box leaving is held like the rest.
            setUpdatedBadge(mode === 'auto' && changed ? 'on' : 'off');
            setAutoApplying(false);
            setRankedMatches(rankedData);
            // Issue #484: the server compares these with its own revisions to
            // tell the assistant when the user's view is outdated. The revision
            // is the CURRENT preferences revision, not the one the stored rows
            // were computed for: those lag every edit while recompute is off.
            const reported: {resultGeneration?: number; preferenceRevision?: number} = {};
            if (generation !== null) {
                reported.resultGeneration = generation;
            }
            const preferenceRevision = currentPreferenceRevision(revision);
            if (preferenceRevision !== undefined) {
                reported.preferenceRevision = preferenceRevision;
            }
            if (Object.keys(reported).length > 0) {
                setWorkspaceContext(reported);
            }
            hasResultsRef.current = true;
            if (rankedData !== null) {
                setLastLoadedAt(new Date().toISOString());
                listReadRef.current = true;
                listReadPrioritiesRevRef.current = getWorkspaceSnapshot().prioritiesRevision;
            }
            setRefreshRunning(false);
            // Only a prerequisite state gets here without a ranked answer: the
            // status is shown, and the notice says the list could not be read.
            setRefreshFailed(rankedData === null);
            setReadNote(changed ? 'Showing updated results.' : quiet ? 'Finished checking your job matches.' : '');
            setSettled((n) => n + 1);
            setPhase('ready');
            // A poller that ended (a null answer, a sign-in redirect) starts
            // again with the next load that succeeds; a running one is untouched.
            pollerRef.current?.start();
        } catch (e) {
            if (!request.isLatest()) {
                return;
            }
            setRefreshRunning(false);
            setAutoApplying(false);
            setSettled((n) => n + 1);
            if (e instanceof SessionExpiredError) {
                // The session ended: show the signed-out card and nothing of
                // the account that was signed in (issue #485).
                clearShownResults();
                endedFocusRef.current = fromPanel;
                setSessionEnded(true);
                endedByPanelRef.current = true;
                setAuthed(false);
                return;
            }
            if (hasResultsRef.current) {
                // The first failure is announced by the notice that appears;
                // a "Try again" that fails again would otherwise be silent.
                const again = listReadRef.current ? 'refresh' : 'load';
                setReadNote(refreshFailedRef.current ? `Couldn’t ${again} your job matches again.` : '');
                setRefreshFailed(true);
                return;
            }
            // Only the panel's own sentences are shown; a dropped connection
            // would otherwise print the browser's wording.
            setReadNote('');
            setPhase('error');
        }
    }, [authed, clearShownResults, resetShownState, setRefreshFailed, setRefreshRunning, signInUrl]);
    const fetchStatus = React.useCallback(() => loadStatus(false), [loadStatus]);
    // A press on a control that starts a read while a read or a re-check runs
    // sends nothing: it would abort the read in flight. (A priorities change
    // calls fetchStatus directly, and the newest read still wins.)
    const pressRefresh = React.useCallback(() => {
        if (refreshRunningRef.current || recheckRunningRef.current) return;
        void loadStatus(false);
    }, [loadStatus]);

    React.useEffect(() => {
        fetchStatus();
    }, [fetchStatus]);

    // A notice's Refresh unmounts with the list it reloads; focus goes to the
    // panel heading once the reload settles instead of dropping to <body>.
    // A refresh does not move focus: the heading takes it only when the control
    // that was pressed left the page and focus was lost with it. A reader who
    // has moved on (a field, the composer) is left where they are.
    React.useEffect(() => {
        if (phase === 'loading' || !refocusRef.current) return;
        const control = refocusRef.current;
        refocusRef.current = null;
        if (!control.isConnected && document.activeElement === document.body) {
            // Every phase renders the heading, so it is always there to take focus.
            // preventScroll: the anchor restore has put the reader's row back,
            // and focusing the heading must not scroll it away again.
            document.getElementById('job-match-panel-title')!.focus({preventScroll: true});
        }
    }, [phase, settled]);
    // Press a control that is replaced when its read brings results: remember
    // it, so focus can follow it to the heading.
    const reloadFrom = React.useCallback((control: HTMLElement) => {
        if (refreshRunningRef.current || recheckRunningRef.current) return;
        refocusRef.current = control;
        void fetchStatus();
    }, [fetchStatus]);
    const reloadFromNotice = React.useCallback(
        (event: React.MouseEvent<HTMLElement>) => reloadFrom(event.currentTarget), [reloadFrom]);
    // Issue #485: "Refresh results" is one quiet read; the notice (and the
    // button) leave with it, so focus follows to the heading.
    const acceptFromNotice = React.useCallback((event: React.MouseEvent<HTMLElement>) => {
        if (refreshRunningRef.current || recheckRunningRef.current) return;
        refocusRef.current = event.currentTarget;
        void loadStatus(true, 'accept');
    }, [loadStatus]);
    const noticeUp = seenGeneration !== null && shownGeneration !== null && seenGeneration > shownGeneration;
    // The "Updated" mark goes at the reader's next scroll, press or key: their
    // own input only (the panel's hold and scroll anchoring scroll the page
    // too), and it keeps its box so nothing moves under the press.
    React.useEffect(() => {
        if (updatedBadge !== 'on') return undefined;
        // Input in the Assistant (typing in the composer, a tap in the phone
        // sheet) is not about the list: it leaves the mark up.
        const clear = (event: Event) => {
            if ((event.target as Element | null)?.closest?.('#assistant-panel')) return;
            setUpdatedBadge('seen');
        };
        const events = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
        events.forEach((name) => window.addEventListener(name, clear, {passive: true}));
        return () => events.forEach((name) => window.removeEventListener(name, clear));
    }, [updatedBadge]);
    // A poll answered with a generation above the one on screen: say so, and
    // apply it only in the idle state (see `shouldAutoApplyRefresh`).
    const onPolled = (answer: RevisionAnswer, info: {afterReturn: boolean}) => {
        const generation = answer.result_generation;
        const shown = shownGenerationRef.current;
        if (generation === null || shown === null || generation <= shown) return;
        // The notice is about to appear above the list: keep the row being
        // read where it is (the layout effect below puts it back).
        if (!noticeUp) {
            anchorRef.current = captureAnchor();
        }
        setSeenGeneration((seen) => Math.max(seen ?? 0, generation));
        if (refreshRunningRef.current || recheckRunningRef.current) return;
        if (panelIsIdle(info.afterReturn)) {
            void loadStatus(true, 'auto');
        }
    };
    const pollSecondsRef = React.useRef(pollSeconds);
    pollSecondsRef.current = pollSeconds;
    const onPolledRef = React.useRef(onPolled);
    onPolledRef.current = onPolled;
    const pollingActive = authed && !pollBlocked && phase === 'ready' && shownGeneration !== null
        && pollSeconds !== null;
    React.useEffect(() => {
        if (!pollingActive) return undefined;
        const poller = createPoller<RevisionAnswer>({
            request: requestRevision,
            onResult: (value, info) => onPolledRef.current(value, info),
            intervalSeconds: pollSecondsRef.current ?? DEFAULT_POLL_SECONDS,
        });
        pollerRef.current = poller;
        poller.start();
        return () => {
            poller.stop();
            pollerRef.current = null;
        };
    }, [pollingActive]);
    // Stored matches that cite replaced evidence are only resolved by a
    // recompute, so this asks for one and acts on the answer (issue #473).
    // The list stays on screen while it runs; only an answer that can have
    // changed the results is followed by a re-read.
    const [recheck, setRecheck] = React.useState<RecheckState>(RECHECK_IDLE);
    const [recheckAnnouncement, setRecheckAnnouncement] = React.useState('');
    const [recheckFocus, setRecheckFocus] = React.useState<{control: HTMLElement} | null>(null);
    // After newer results are applied, a notice appears or leaves, or a re-check
    // changes the notice's sentence, the first listed result that is still there
    // goes back to the offset it had.
    React.useLayoutEffect(() => {
        const anchor = anchorRef.current;
        if (!anchor) return;
        anchorRef.current = null;
        restoreAnchor(anchor);
    }, [rankedMatches, shownGeneration, seenGeneration, recheck, keptNote, autoApplying]);
    const recheckRunningRef = React.useRef(false);
    // Bumped by a private-state purge: an answer that arrives for an earlier
    // account is dropped without a re-read, a message or a focus move.
    const recheckEpochRef = React.useRef(0);
    const runRecheck = React.useCallback(async (control: HTMLElement, alwaysReread: boolean) => {
        // Single flight: a second press while one is running sends nothing.
        if (recheckRunningRef.current || refreshRunningRef.current) return;
        recheckRunningRef.current = true;
        const epoch = recheckEpochRef.current;
        // The notice's sentence changes with each step: hold the row through them.
        anchorRef.current = captureAnchor();
        setRecheck((current) => ({kind: 'running', wasPaused: current.kind === 'paused'}));
        setRecheckAnnouncement('');
        const answer = await requestRecheck();
        if (epoch !== recheckEpochRef.current) return;
        if (answer.reread || alwaysReread) {
            await loadStatus(true);
            if (epoch !== recheckEpochRef.current) return;
        }
        recheckRunningRef.current = false;
        anchorRef.current = captureAnchor();
        setRecheck(answer.state);
        setRecheckAnnouncement(answer.announcement);
        // The pressed control keeps focus unless the outcome removed it (the
        // notice clears, or its button goes while re-checking is paused);
        // focus then goes to the heading instead of dropping to <body>.
        setRecheckFocus({control});
    }, [loadStatus]);
    // The notice's button re-reads only after an answer that can have changed
    // the results. The header's refresh always re-reads, so the panel can
    // still be refreshed while re-checking is paused, too soon or failing.
    const recheckMatches = React.useCallback(
        (event: React.MouseEvent<HTMLElement>) => runRecheck(event.currentTarget, false), [runRecheck]);
    const recheckAndReload = React.useCallback(
        (event: React.MouseEvent<HTMLElement>) => runRecheck(event.currentTarget, true), [runRecheck]);
    React.useEffect(() => {
        if (!recheckFocus) return;
        if (!recheckFocus.control.isConnected && document.activeElement === document.body) {
            document.getElementById('job-match-panel-title')!.focus({preventScroll: true});
        }
    }, [recheckFocus]);
    // A read with no changed evidence closes the episode, so a later change
    // starts from the first sentence again.
    React.useEffect(() => {
        const shown = [...(rankedMatches?.job_matches || []), ...(rankedMatches?.organization_matches || [])];
        if (phase === 'ready' && !anyEvidenceChanged(shown)) {
            // A re-check that is still out keeps its state until it answers.
            setRecheck((current) => (current.kind === 'running' ? current : RECHECK_IDLE));
        }
    }, [phase, rankedMatches]);

    // Issue #480: a priorities write anywhere on the page refetches matches once.
    const seenPrioritiesRevision = React.useRef(getWorkspaceSnapshot().prioritiesRevision);
    React.useEffect(() => subscribeWorkspace(() => {
        const revision = getWorkspaceSnapshot().prioritiesRevision;
        if (revision === null) {
            seenPrioritiesRevision.current = null;
        } else if (revision !== seenPrioritiesRevision.current) {
            seenPrioritiesRevision.current = revision;
            // Report the new revision now, not after the refetch, so a turn sent
            // in between is not judged against the pre-edit view.
            setWorkspaceContext({preferenceRevision: revision});
            void fetchStatus();
        }
    }), [fetchStatus]);

    React.useEffect(() => () => guardRef.current.cancel(), []);

    // Issue #479: report the jobs surface, track/restore the Back-navigation
    // scroll position, and drop everything on a private-state purge (sign-out
    // or account switch) so no match data outlives the account.
    React.useEffect(() => {
        setWorkspaceContext({surface: 'jobs'});
        return installPositionTracking(() => null);
    }, []);
    const restoredPositionRef = React.useRef(false);
    React.useEffect(() => {
        if (phase === 'ready' && !restoredPositionRef.current) {
            restoredPositionRef.current = true;
            restoreResultPosition(() => null);
        }
    }, [phase]);
    React.useEffect(() => {
        if (!authed && endedFocusRef.current) {
            endedFocusRef.current = false;
            // Only if it was lost: the reader may have moved on during the read.
            if (document.activeElement === document.body) {
                document.getElementById('job-match-panel-title')!.focus();
            }
        }
    }, [authed, sessionEnded]);
    React.useEffect(() => {
        const handlePurged = () => {
            // Nothing is asked, and an answer on its way is dropped, until a
            // hydration that observed the account (issue #485, AC 14).
            pollerRef.current?.stop();
            setPollBlocked(true);
            guardRef.current.cancel();
            setSessionEnded(false);
            endedFocusRef.current = false;
            shownGenerationRef.current = null;
            // The re-check state belongs to the account that asked (#473).
            recheckEpochRef.current += 1;
            recheckRunningRef.current = false;
            setRecheck(RECHECK_IDLE);
            setRecheckAnnouncement('');
            setRecheckFocus(null);
            clearShownResults();
            // Private re-fetches wait for the post-change hydration, which is
            // the first point the account the cookie belongs to is known.
            awaitingHydrationRef.current = true;
        };
        const handleHydrated = (event: Event) => {
            const detail = (event as CustomEvent).detail as
                {authenticated?: boolean; unobserved?: boolean} | undefined;
            if (detail && !detail.unobserved) {
                // An observed account lets polling run again, and starts a
                // poller that ended on a sign-in redirect; an `unobserved`
                // hydration says nothing about the account, so it neither
                // starts nor stops polling (#527).
                setPollBlocked(false);
                if (detail.authenticated) pollerRef.current?.start();
            }
            if (!awaitingHydrationRef.current) return;
            awaitingHydrationRef.current = false;
            // A failed whoami says nothing about the account: keep the last
            // known one and retry the fetch. When the panel itself ended the
            // session, the last known account is the page's own: read again,
            // and the ended card comes back if the session is still gone.
            const panelEnded = endedByPanelRef.current;
            endedByPanelRef.current = false;
            const next = detail && !detail.unobserved ? !!detail.authenticated : (panelEnded ? isAuthenticated : authed);
            if (next === authed) {
                void fetchStatus();
            } else {
                setAuthed(next);
            }
        };
        document.addEventListener('crank:private-state-purged', handlePurged);
        document.addEventListener('crank:auth-hydrated', handleHydrated);
        return () => {
            document.removeEventListener('crank:private-state-purged', handlePurged);
            document.removeEventListener('crank:auth-hydrated', handleHydrated);
        };
    }, [fetchStatus, authed, clearShownResults, isAuthenticated]);

    const handleAction = React.useCallback((action: string, control: HTMLElement) => {
        switch (action) {
            case 'retry':
                // The button goes when the read brings results: focus follows
                // it to the heading (it stays while the empty state stays).
                reloadFrom(control);
                break;
            case 'suggest_company': {
                window.dispatchEvent(new CustomEvent('crank:suggest-company'));
                break;
            }
            case 'help':
                window.location.href = '/help/';
                break;
            case 'chat': {
                window.dispatchEvent(new CustomEvent('crank:assistant-open', {
                    detail: {surface: 'jobs'},
                }));
                // Explicit focus request (issue #469 review): when the panel
                // is already open this action degrades to "Focus assistant"
                // and must move keyboard focus to the assistant, not merely
                // re-notify its unchanged open state.
                window.dispatchEvent(new CustomEvent('crank:assistant-focus'));
                break;
            }
            case 'complete_profile': {
                window.dispatchEvent(new CustomEvent('crank:assistant-open', {
                    detail: {surface: 'jobs'},
                }));
                break;
            }
            case 'explore_companies': {
                window.location.href = '/';
                break;
            }
            case 'edit_priorities':
                setPrioritiesEditorOpen('main');
                break;
            default:
                break;
        }
    }, [reloadFrom]);

    if (!authed) {
        return (
            <section className="card bg-dark mb-3" data-bs-theme="dark" data-testid="job-match-panel"
                     aria-labelledby="job-match-panel-title">
                <div className="card-header">
                    <h2 id="job-match-panel-title" className="job-match-panel-title mb-0" tabIndex={-1}>Your Job Matches</h2>
                </div>
                <div className="card-body">
                    <p className="text-muted mb-2" data-testid="job-match-signed-out">
                        {sessionEnded
                            ? 'Your session has ended. Sign in again to see your job matches.'
                            : 'Sign in to see personalized job matches based on your saved preferences.'}
                    </p>
                    {/* A page rendered signed out has its own sign-in button. */}
                    {(isAuthenticated || sessionEnded) && (
                        <a href={signInUrl} className="btn btn-primary btn-sm" data-testid="job-match-sign-in-cta">
                            {sessionEnded ? 'Sign in again' : 'Sign in to save your search'}
                        </a>
                    )}
                </div>
            </section>
        );
    }

    // Last child of the section in every signed-in branch (after the header
    // and the body), so it is one node that stays mounted across them: a
    // re-check that clears the notice,
    // or leaves no matches at all, is still announced. Silent while the
    // notice is showing, which then says where things stand itself.
    const shownMatches = [...(rankedMatches?.job_matches || []), ...(rankedMatches?.organization_matches || [])];
    const recheckAnnouncer = (
        <span className="visually-hidden" aria-live="polite" aria-atomic="true"
              data-testid="recheck-announcement">
            {phase === 'ready' && anyEvidenceChanged(shownMatches) ? '' : recheckAnnouncement}
        </span>
    );

    const readAnnouncer = (
        <span className="visually-hidden" aria-live="polite" aria-atomic="true"
              data-testid="read-announcement">
            {readNote}
        </span>
    );

    // One notice above the list when a poll has seen a newer generation than
    // the one on screen. Nothing else on the page changes until it is pressed.
    // When the shown results are also flagged stale, the notice carries that
    // as its one muted line and the stale box and its button stand down: the
    // newer results are the answer to both.
    const showUpdatedNotice = noticeUp && !autoApplying;
    const updatedNoticeFor = (staleShown: boolean) => {
        if (!showUpdatedNotice) return null;
        const folded = [keptNote, staleShown ? STALE_FOLDED_SENTENCE : null].filter(Boolean).join(' ') || null;
        return (
            <NoticeBox tone="info" testid="updated-results-notice" icon="info" folded={folded}
                       button={<ReloadButton label="Refresh results" testid="updated-results-refresh"
                                             running={refreshRunning} onReload={acceptFromNotice}
                                             extraClass="job-match-updated-refresh" />}>
                <strong>Updated results available.</strong>
            </NoticeBox>
        );
    };
    const updatedNotice = updatedNoticeFor(false);

    if (phase === 'loading') {
        return (
            <section className="card bg-dark mb-3" data-bs-theme="dark" data-testid="job-match-panel"
                     aria-labelledby="job-match-panel-title">
                <div className="card-header d-flex justify-content-between align-items-center">
                    <h2 id="job-match-panel-title" className="job-match-panel-title mb-0" tabIndex={-1}>Your Job Matches</h2>
                    {/* Kept in every state so the header never changes height;
                        inert while the first read is in flight, but not
                        `disabled`, which would drop focus to <body>. */}
                    <button type="button" className="btn btn-sm btn-outline-light job-match-refresh-loading"
                            aria-disabled="true" aria-busy="true"
                            aria-label="Refresh match status" title="Refresh match status"
                            data-testid="job-match-refresh">
                        <Icon name="spinner" />
                    </button>
                </div>
                <div className="card-body">
                    <div role="status" aria-live="polite" data-testid="job-match-loading">
                        <div className="job-match-loading-label mb-2" aria-hidden="true">Loading your match status…</div>
                        <div className="job-match-skeleton" aria-hidden="true">
                            <div className="job-match-skeleton-row" />
                            <div className="job-match-skeleton-row" />
                            <div className="job-match-skeleton-row" />
                        </div>
                        <span className="visually-hidden">Loading your match status…</span>
                    </div>
                </div>
                {readAnnouncer}
                {recheckAnnouncer}
            </section>
        );
    }

    if (phase === 'error') {
        return (
            <section className="card bg-dark mb-3" data-bs-theme="dark" data-testid="job-match-panel"
                     aria-labelledby="job-match-panel-title">
                <div className="card-header d-flex justify-content-between align-items-center">
                    <h2 id="job-match-panel-title" className="job-match-panel-title mb-0" tabIndex={-1}>Your Job Matches</h2>
                    <button type="button" className="btn btn-sm btn-outline-light" onClick={fetchStatus}
                            aria-label="Refresh match status" title="Refresh match status"
                            data-testid="job-match-refresh">
                        <Icon name="refresh-cw" />
                    </button>
                </div>
                <div className="card-body">
                    <div className="alert alert-danger job-match-error-alert d-flex align-items-start gap-2"
                         role="alert" data-testid="job-match-error">
                        <Icon name="alert-triangle" size={20} className="job-match-error-icon" />
                        <div>
                            <h3 className="job-match-error-heading mb-1">Couldn’t load your matches</h3>
                            <p className="job-match-error-body mb-0">This doesn’t affect your saved requirements.</p>
                        </div>
                    </div>
                    <button type="button" className="btn btn-sm btn-primary job-match-error-retry"
                            onClick={reloadFromNotice}>
                        <Icon name="refresh-cw" />Try again
                    </button>
                </div>
                {readAnnouncer}
                {recheckAnnouncer}
            </section>
        );
    }

    // The failed notice names the time of what is on screen: the revision the
    // "Results generated at" line prints in that view (the last successful read
    // when the rows carry no time). With nothing listed it only says when the
    // last successful read was, and never "Showing results". If the list was
    // never read it gives no time and says it could not be loaded.
    // The count-only view lists nothing, so it says "This count is from".
    const failedFor = (shownRevision: RevisionBlock | null | undefined, shown: 'listed' | 'count' | 'nothing') => {
        if (!refreshFailed) {
            return null;
        }
        const lastChecked = formatWhen(lastLoadedAt);
        return {
            since: shown === 'nothing' ? null : formatWhen(shownRevision?.generated_at) ?? lastChecked,
            lastChecked,
            countOnly: shown === 'count',
        };
    };

    // Ready phase: show ranked matches if available, else empty state or match count
    const hasRankedMatches = rankedMatches && (
        (rankedMatches.job_matches && rankedMatches.job_matches.length > 0) ||
        (rankedMatches.organization_matches && rankedMatches.organization_matches.length > 0)
    );
    const hasMatches = emptyState && emptyState.state === 'ok' && matchCount > 0;

    if (hasRankedMatches) {
        const jobs = rankedMatches!.job_matches || [];
        const orgs = rankedMatches!.organization_matches || [];
        const orderNote = orgOrderNote(orgs);
        const jobShared = sharedFigures(jobs.map(jobFigures));
        const orgShared = sharedFigures(orgs.map(orgFigures));
        // One consolidated stale flag and one generated-at timestamp for the
        // whole result set (a single computation stamps every row).
        const staleResults = [...jobs, ...orgs].some((m) => m.revision?.stale);
        const pendingResults = [...jobs, ...orgs].some((m) => m.revision?.pending);
        const resultRevision = jobs[0]?.revision || orgs[0]?.revision || null;
        // An evidence change also makes the stored results stale; one notice
        // (the one naming the cause) is shown, never both.
        const evidenceChangedResults = anyEvidenceChanged([...jobs, ...orgs]);
        const canRecheck = recheck.kind !== 'paused' && !(recheck.kind === 'running' && recheck.wasPaused);
        const inventoryPaired = hasInventoryAge(emptyState!);
        const unsupported = jobs[0]?.unsupported || orgs[0]?.unsupported || [];
        return (
            <section className="card bg-dark mb-3" data-bs-theme="dark" data-testid="job-match-panel"
                     aria-labelledby="job-match-panel-title">
                <div className="card-header d-flex justify-content-between align-items-center">
                    <h2 id="job-match-panel-title" className="job-match-panel-title mb-0" tabIndex={-1}
                        aria-describedby={evidenceChangedResults ? 'job-match-notice' : undefined}>Your Job Matches</h2>
                    {/* With the notice showing, this asks for the same re-check
                        as the notice's button and then always re-reads. */}
                    <button type="button" className="btn btn-sm btn-outline-light"
                            onClick={evidenceChangedResults ? recheckAndReload : pressRefresh}
                            aria-label="Refresh match status"
                            aria-disabled={recheck.kind === 'running' || refreshRunning || undefined}
                            data-testid="job-match-refresh">
                        <Icon name={refreshRunning ? 'spinner' : 'refresh-cw'} />
                    </button>
                </div>
                <div className="card-body" aria-busy={refreshRunning || undefined}>
                    {updatedNoticeFor(staleResults && !evidenceChangedResults)}
                    <NoticeStack emptyState={emptyState!} failed={failedFor(resultRevision, 'listed')}
                                 stale={staleResults && !evidenceChangedResults && !showUpdatedNotice} pending={pendingResults}
                                 running={refreshRunning || recheck.kind === 'running'} onReload={reloadFromNotice} />
                    <EvidenceChangedNotice matches={[...jobs, ...orgs]} recheck={recheck} stale={staleResults}
                                           held={showUpdatedNotice} onRefresh={recheckMatches} />
                    <div className="job-match-meta-row">
                        <div className="job-match-meta-lines">
                            <ResultTimestamp revision={resultRevision} paired={inventoryPaired || unsupported.length > 0}
                                             updated={updatedBadge} />
                            <InventoryAge emptyState={emptyState!} paired={unsupported.length > 0} />
                            <UnsupportedNotice unsupported={unsupported} />
                        </div>
                        <MatchLegend />
                    </div>
                    {jobs.length > 0 && (
                        <div data-testid="ranked-job-matches" className="job-match-list mb-3">
                            <div className="job-match-list-head">
                                <h3 className="job-match-section-heading mb-2">Ranked Job Listings</h3>
                                <SharedFigures figures={jobShared} lead="Every listing" testid="shared-job-figures" />
                            </div>
                            <ListColumns first="Job" rows={jobs.map(jobFigures)} shared={jobShared} />
                            {jobs.map((match) => {
                                const listing = safeHttpUrl(match.canonical_url);
                                const place = placeLine(match.location_text, match.is_remote);
                                return (
                                <div key={match.listing_id} className="job-match-card"
                                     data-testid={`ranked-job-${match.listing_id}`}>
                                    <div className="job-match-main">
                                        <div className="job-match-names">
                                            {listing ? (
                                                <a href={listing} target="_blank" rel="noopener noreferrer"
                                                   className="job-match-title fw-bold job-match-name"
                                                   aria-label={`Open listing for ${match.title} (opens in a new tab)`}>
                                                    {match.title}
                                                    <i className="fa-solid fa-arrow-up-right-from-square job-match-title-out" aria-hidden="true"></i>
                                                </a>
                                            ) : (
                                                <span className="job-match-title fw-bold text-break">{match.title}</span>
                                            )}
                                        </div>
                                        <small className="job-match-place text-muted text-break">
                                            <CompanyName id={match.organization_id} name={match.employer_name}
                                                         className="job-match-company" />
                                            {place && <> · {place}</>}
                                        </small>
                                    </div>
                                    <RowExtras testid={`job-reasons-${match.listing_id}`}
                                               reasons={unrepeatedReasons(match.reasons, place)}
                                               requirements={match.requirements} currency={match.currency}
                                               place={match.location_text || ''} canRecheck={canRecheck} />
                                    <RowFigures scope={`job-${match.listing_id}`} figures={jobFigures(match)} shared={jobShared} />
                                    {match.organization_id != null && (
                                        <SuggestCorrectionButton organizationId={match.organization_id}
                                                                 companyName={match.organization_name || match.employer_name} />
                                    )}
                                </div>
                                );
                            })}
                        </div>
                    )}
                    {orgs.length > 0 && (
                        <div data-testid="ranked-org-matches" className="job-match-list">
                            <div className="job-match-list-head">
                                <h3 className="job-match-section-heading mb-2">Ranked Organizations</h3>
                                <SharedFigures figures={orgShared} lead="Every company" testid="shared-org-figures" />
                            </div>
                            {orderNote && (
                                <p className="text-muted small mb-2" data-testid="ranked-org-order-note">
                                    {orderNote}
                                </p>
                            )}
                            <ListColumns first="Company" rows={orgs.map(orgFigures)} shared={orgShared} />
                            {orgs.map((org) => {
                                const website = safeHttpUrl(org.url);
                                const details = `${fundingRoundLabel(org.funding_round, 'Unknown')} · ${rtoPolicyLabel(org.rto_policy, 'Unknown')}`;
                                return (
                                <div key={org.organization_id} className="job-match-card"
                                     data-testid={`ranked-org-${org.organization_id}`}>
                                    <div className="job-match-main">
                                        <div className="job-match-names">
                                            <CompanyName id={org.organization_id} name={org.name}
                                                         className="job-match-title fw-bold" />
                                            {website && (
                                                <a href={website} target="_blank" rel="noopener noreferrer"
                                                   className="job-match-website job-match-name"
                                                   aria-label={`Website of ${org.name} (opens in a new tab)`}>
                                                    Website<i className="fa-solid fa-arrow-up-right-from-square ms-1" aria-hidden="true"></i>
                                                </a>
                                            )}
                                        </div>
                                        <small className="job-match-place text-muted text-break">{details}</small>
                                    </div>
                                    <RowExtras testid={`org-reasons-${org.organization_id}`}
                                               reasons={unrepeatedReasons(org.reasons, details)}
                                               requirements={org.requirements} canRecheck={canRecheck} />
                                    <RowFigures scope={`org-${org.organization_id}`} figures={orgFigures(org)} shared={orgShared} />
                                    <SuggestCorrectionButton organizationId={org.organization_id} companyName={org.name} />
                                </div>
                                );
                            })}
                        </div>
                    )}
                </div>
                {readAnnouncer}
                {recheckAnnouncer}
            </section>
        );
    }

    if (hasMatches) {
        return (
            <section className="card bg-dark mb-3" data-bs-theme="dark" data-testid="job-match-panel"
                     aria-labelledby="job-match-panel-title">
                <div className="card-header d-flex justify-content-between align-items-center">
                    <h2 id="job-match-panel-title" className="job-match-panel-title mb-0" tabIndex={-1}>Your Job Matches</h2>
                    <button type="button" className="btn btn-sm btn-outline-light"
                            onClick={pressRefresh} aria-label="Refresh match status"
                            aria-disabled={refreshRunning || recheck.kind === 'running' || undefined}
                            data-testid="job-match-refresh">
                        <Icon name={refreshRunning ? 'spinner' : 'refresh-cw'} />
                    </button>
                </div>
                <div className="card-body" aria-busy={refreshRunning || undefined}>
                    {updatedNoticeFor(!!storedRevision?.stale)}
                    <NoticeStack emptyState={emptyState!} failed={failedFor(storedRevision, 'count')}
                                 stale={!!storedRevision?.stale && !showUpdatedNotice} pending={!!storedRevision?.pending}
                                 running={refreshRunning || recheck.kind === 'running'} onReload={reloadFromNotice} />
                    <ResultTimestamp revision={storedRevision} paired={hasInventoryAge(emptyState!)} updated={updatedBadge} />
                    <InventoryAge emptyState={emptyState!} />
                    <p className="mb-0" role="status" aria-live="polite">
                        <Icon name="check-circle" className="text-success me-1" />
                        You have <strong>{matchCount}</strong> job match{matchCount === 1 ? '' : 'es'} ready to review.
                    </p>
                </div>
                {readAnnouncer}
                {recheckAnnouncer}
            </section>
        );
    }

    // Empty state
    const state = emptyState!;

    return (
        <section className="card bg-dark mb-3" data-bs-theme="dark" data-testid="job-match-panel"
                 aria-labelledby="job-match-panel-title">
            <div className="card-header d-flex justify-content-between align-items-center">
                <h2 id="job-match-panel-title" className="job-match-panel-title mb-0" tabIndex={-1}>Your Job Matches</h2>
                <button type="button" className="btn btn-sm btn-outline-light"
                        onClick={pressRefresh} aria-label="Refresh match status"
                        aria-disabled={refreshRunning || recheck.kind === 'running' || undefined}
                        data-testid="job-match-refresh">
                    <Icon name={refreshRunning ? 'spinner' : 'refresh-cw'} />
                </button>
            </div>
            <div className="card-body" aria-busy={refreshRunning || undefined}>
                {updatedNotice}
                <NoticeStack emptyState={state} failed={failedFor(null, 'nothing')} stale={false} pending={false}
                             running={refreshRunning || recheck.kind === 'running'} onReload={reloadFromNotice} />
                <InventoryAge emptyState={state} />
                {/* Single-item message: plain block, no list-bullet marker or
                    leading icon indent (round-2 critique). */}
                <div role="status" aria-live="polite"
                     data-testid={`empty-state-${state.state}`}>
                    <h3 className="job-match-section-heading mb-1">{state.title}</h3>
                    <p className="text-muted small mb-0">{state.message}</p>
                        {state.staff_detail && (
                            <p className="text-muted small mt-2 mb-0" data-testid="staff-detail">
                                <Icon name="shield" className="me-1" />
                                {state.staff_detail}
                            </p>
                        )}
                        {state.inventory && (
                            <p className="text-muted small mt-2 mb-0" data-testid="inventory-facts">
                                <Icon name="package" className="me-1" />
                                {inventoryText(state.inventory)}
                            </p>
                        )}
                        {state.relaxation_preview && (
                            <div className="alert alert-info small mt-2 mb-0" role="status" aria-live="polite"
                                 data-testid="relaxation-preview">
                                <div className="d-flex align-items-start gap-2">
                                    <Icon name="zap" className="flex-shrink-0 mt-1" />
                                    <span className="flex-grow-1">
                                        {state.relaxation_preview.label} would surface
                                        {' '}<strong>{state.relaxation_preview.added_count}</strong> more
                                        listing{state.relaxation_preview.added_count === 1 ? '' : 's'}.
                                    </span>
                                </div>
                            </div>
                        )}
                </div>
                {state.actions.length > 0 && (
                    <div className="job-match-actions" role="group"
                         aria-label="Recovery actions">
                        {state.actions.map((action, idx) => {
                            // While the assistant panel is open (issue #469
                            // re-critique) the "chat" action is no longer an
                            // open affordance — the launcher is gone from the
                            // DOM — so it degrades to a secondary
                            // "Focus assistant" action with a subtle
                            // blue-outline treatment (still a >=44px
                            // target via the .job-match-actions .btn rule).
                            const focusAssistant = action === 'chat' && assistantOpen;
                            const label = focusAssistant
                                ? 'Focus assistant'
                                : (ACTION_LABELS[action] || action);
                            // Nothing matching has one main action; the chat
                            // beside it is a link (issue #619).
                            const quiet = state.state === 'no_matches' && action === 'chat';
                            const className = quiet
                                ? `btn btn-link job-match-action-link${focusAssistant ? ' job-match-focus-assistant' : ''}`
                                : focusAssistant
                                    ? 'btn btn-outline-primary job-match-focus-assistant'
                                    : `btn ${idx === 0 ? 'btn-primary' : 'btn-outline-primary'}`;
                            return (
                                <button key={action} type="button"
                                        className={className}
                                        onClick={(event) => handleAction(action, event.currentTarget)}
                                        aria-disabled={(action === 'retry' && (refreshRunning || recheck.kind === 'running')) || undefined}
                                        data-testid={`action-${action}`}
                                        aria-label={label}>
                                    <Icon name={action === 'retry' && refreshRunning ? 'spinner' : ACTION_ICONS[action] || 'arrow-right'} className="me-1" />
                                    {label}
                                </button>
                            );
                        })}
                    </div>
                )}
            </div>
            {readAnnouncer}
            {recheckAnnouncer}
        </section>
    );
};

export default JobMatchPanel;
