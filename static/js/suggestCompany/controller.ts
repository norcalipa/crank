// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
//
// Cross-bundle "Suggest a company" controller (issue #471). The app renders
// three independent React roots from three separate webpack bundles (main,
// jobsearch, jobmatch), so a module-level store here is duplicated per
// bundle and cannot by itself be the cross-root channel. The existing
// `crank:suggest-company` window event is that channel: every trigger either
// calls `openSuggestCompany` directly (same-bundle callers, e.g.
// OrganizationList) or dispatches the window event (cross-bundle callers,
// e.g. JobMatchPanel), and `installSuggestCompanyBridge` — mounted once by
// the single host in the `main` bundle — is the one listener that turns the
// event into controller state.

import {isCorrectableFieldKey} from '../labels';

export type SuggestCompanySource =
    'rankings' | 'rankings_empty' | 'company_details' | 'company_evidence' | 'job_results' | 'assistant';

export type SuggestCompanyKind = 'company' | 'correction';

export interface SuggestCompanyContext {
    source: SuggestCompanySource;
    companyName?: string;
    searchTerm?: string;
    page?: number;
    organizationId?: number;
    // 'correction' opens the contextual correction form (issue #477) instead
    // of the "Suggest a company" form; anything else is 'company'.
    kind?: SuggestCompanyKind;
    fieldKey?: string;
}

export interface SuggestCompanyState {
    open: boolean;
    context: SuggestCompanyContext | null;
    // How many account changes have discarded the dialogs (issue #626);
    // absent until the first one.
    purgeCount?: number;
}

export const SUGGEST_COMPANY_EVENT = 'crank:suggest-company';
// Asks the company list to reopen a company's details dialog (issue #477
// "Back to <Company>").
export const COMPANY_OPEN_EVENT = 'crank:company-open';

// Caps a hostile or malformed `CustomEvent.detail` from inflating the
// prefilled form; the API itself never sees these values (they are not part
// of the submit payload).
const MAX_STRING_LENGTH = 200;

const VALID_SOURCES: readonly SuggestCompanySource[] = [
    'rankings', 'rankings_empty', 'company_details', 'company_evidence', 'job_results', 'assistant',
];

let state: SuggestCompanyState = {open: false, context: null};
const listeners = new Set<() => void>();

function notify(): void {
    for (const listener of listeners) {
        listener();
    }
}

function normalizeSource(value: unknown): SuggestCompanySource {
    return typeof value === 'string' && (VALID_SOURCES as readonly string[]).includes(value)
        ? (value as SuggestCompanySource)
        : 'assistant';
}

function normalizeString(value: unknown): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    return value.length > MAX_STRING_LENGTH ? value.slice(0, MAX_STRING_LENGTH) : value;
}

function normalizeInteger(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isInteger(value) ? value : undefined;
}

// Normalizes an untyped `CustomEvent.detail` (or a typed caller's partial
// context) into a well-formed context: a missing or non-object detail yields
// `{source: 'assistant'}` (AC-4), unknown keys are dropped, non-integer
// `page`/`organizationId` are dropped, and strings are length-capped.
export function normalizeSuggestCompanyContext(detail: unknown): SuggestCompanyContext {
    if (typeof detail !== 'object' || detail === null) {
        return {source: 'assistant'};
    }
    const raw = detail as Record<string, unknown>;
    const context: SuggestCompanyContext = {source: normalizeSource(raw.source)};

    const companyName = normalizeString(raw.companyName);
    if (companyName !== undefined) {
        context.companyName = companyName;
    }
    const searchTerm = normalizeString(raw.searchTerm);
    if (searchTerm !== undefined) {
        context.searchTerm = searchTerm;
    }
    const page = normalizeInteger(raw.page);
    if (page !== undefined) {
        context.page = page;
    }
    const organizationId = normalizeInteger(raw.organizationId);
    if (organizationId !== undefined) {
        context.organizationId = organizationId;
    }
    if (raw.kind === 'correction') {
        context.kind = 'correction';
        if (isCorrectableFieldKey(raw.fieldKey)) {
            context.fieldKey = raw.fieldKey;
        }
    }
    return context;
}

export function openSuggestCompany(context?: Partial<SuggestCompanyContext>): void {
    state = {...state, open: true, context: normalizeSuggestCompanyContext(context ?? {source: 'assistant'})};
    notify();
}

export function closeSuggestCompany(): void {
    if (!state.open) {
        return;
    }
    state = {...state, open: false};
    notify();
}

export function subscribeSuggestCompany(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function getSuggestCompanySnapshot(): SuggestCompanyState {
    return state;
}

function handleSuggestCompanyWindowEvent(event: Event): void {
    const detail = (event as CustomEvent).detail;
    openSuggestCompany(normalizeSuggestCompanyContext(detail));
}

// A sign-out or account switch (issue #626): nothing the previous person was
// given or typed may stay. The context goes too (it can carry their search
// term), and the count tells the dialogs to discard their own fields, open or
// not.
function handlePrivateStatePurged(): void {
    state = {open: false, context: null, purgeCount: getSuggestCompanyPurgeCount() + 1};
    notify();
}

export function getSuggestCompanyPurgeCount(): number {
    return state.purgeCount ?? 0;
}

// Attaches the cross-bundle window-event listener and the account-change
// listener; returns a teardown that removes them. Safe to call once per host
// mount (the host is a module-level singleton per page, see mount.tsx).
export function installSuggestCompanyBridge(): () => void {
    window.addEventListener(SUGGEST_COMPANY_EVENT, handleSuggestCompanyWindowEvent);
    document.addEventListener('crank:private-state-purged', handlePrivateStatePurged);
    return () => {
        document.removeEventListener('crank:private-state-purged', handlePrivateStatePurged);
        window.removeEventListener(SUGGEST_COMPANY_EVENT, handleSuggestCompanyWindowEvent);
    };
}
