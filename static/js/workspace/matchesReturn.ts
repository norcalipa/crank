// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
//
// The way back from a company page to the job matches on /chat/ (issue #619).

const ARRIVAL_KEY = 'crankFromMatches';
// Where to go when there is no matches entry behind the company's: the hash
// asks the phone layout to leave the assistant closed, off the matches.
export const MATCHES_HASH = '#job-matches';
const MATCHES_URL = `/chat/${MATCHES_HASH}`;

/**
 * Marks the history entry of a company page that was loaded from /chat/, so a
 * reload or a later return still knows. `back`: the matches are the entry
 * behind this one; `open`: this tab has no entry behind it (a new tab).
 */
export function markArrivalFromMatches(): void {
    if (!document.referrer) return;
    const from = new URL(document.referrer);
    if (from.origin !== window.location.origin || from.pathname !== '/chat/') return;
    window.history.replaceState(
        {...window.history.state, [ARRIVAL_KEY]: window.history.length > 1 ? 'back' : 'open'}, '');
}

export function cameFromMatches(): boolean {
    return Boolean(window.history.state?.[ARRIVAL_KEY]);
}

export function returnToMatches(): void {
    if (window.history.state?.[ARRIVAL_KEY] === 'back') {
        window.history.back();
    } else {
        window.location.assign(MATCHES_URL);
    }
}

/** `state` without the arrival mark, for an entry that no longer shows the company. */
export function withoutArrivalMark(state: Record<string, unknown> | null): Record<string, unknown> {
    const {[ARRIVAL_KEY]: _arrival, ...kept} = state ?? {};
    return kept;
}
