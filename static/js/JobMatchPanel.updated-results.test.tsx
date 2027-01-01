// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
//
// Issue #485 (485b): the panel learns that newer results exist by polling the
// revision read, says so, and applies them on request or when idle.
import '@testing-library/jest-dom';
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react';
import * as React from 'react';

import JobMatchPanel, {shouldAutoApplyRefresh} from './JobMatchPanel';
import {getWorkspaceSnapshot, resetWorkspaceForTests} from './workspace/store';

const POLL = 60_000;

function job(id: number, title: string, generation: number, extras: RowExtras = {}) {
    return {
        listing_id: id,
        title,
        employer_name: 'Acme Corp',
        organization_id: 7,
        organization_name: 'Acme Corp',
        canonical_url: `https://jobs.example.test/${id}`,
        location_text: 'Remote',
        is_remote: true,
        score: 80,
        reasons: ['Remote'],
        requirements: extras.requirements ?? [],
        revision: {result_generation: generation, generated_at: '2026-10-14T11:00:00Z', ...extras.revision},
    };
}

// What a test adds to every row: revision flags and requirement outcomes.
interface RowExtras {
    revision?: Record<string, unknown>;
    requirements?: unknown[];
}

// What the server holds: a generation, the jobs it ranks, and what each read
// says. `statusGeneration` / `matchGeneration` override one read to simulate a
// publish landing between the three.
interface Server {
    generation: number | null;
    jobs: Record<number, Array<[number, string]>>;
    statusGeneration?: (call: number) => number | null | undefined;
    matchGeneration?: (call: number) => number | null | undefined;
    revision: () => Response | Promise<Response>;
    loads: number;
    extras?: RowExtras;
    // What the status read names as the interval (absent: an older server).
    pollSeconds?: number | null;
}

const json = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), {
    status, headers: {'Content-Type': 'application/json'},
});

function revisionAnswer(generation: number | null, seconds: number | null = 60) {
    return json({
        result_generation: generation, pending: false, stale: false, preference_revision: 1,
        generated_at: null, poll_after_seconds: seconds,
    });
}

function makeServer(generation: number | null = 1): Server {
    const server: Server = {
        generation,
        jobs: {1: [[1, 'Alpha'], [2, 'Bravo']], 2: [[3, 'Newest'], [1, 'Alpha'], [2, 'Bravo']], 3: [[4, 'Later'], [1, 'Alpha']]},
        revision: () => revisionAnswer(server.generation),
        loads: 0,
    };
    return server;
}

function install(server: Server) {
    global.fetch = jest.fn().mockImplementation((url: string) => {
        if (url.includes('/api/job-matches/revision/')) {
            return Promise.resolve(server.revision());
        }
        const generation = server.generation;
        if (url.includes('/api/job-matches/status/')) {
            server.loads += 1;
            const stamped = server.statusGeneration?.(server.loads);
            return Promise.resolve(json({
                state: 'ok', title: 'OK', message: 'OK', actions: [],
                result_generation: stamped === undefined ? generation : stamped,
                ...(server.pollSeconds === undefined ? {} : {poll_after_seconds: server.pollSeconds}),
            }));
        }
        const rows = generation === null ? [] : (server.jobs[generation] ?? []);
        if (url.includes('/api/job-matches/ranked/')) {
            return Promise.resolve(json({
                job_matches: rows.map(([id, title]) => job(id, title, generation!, server.extras)),
                organization_matches: [],
            }));
        }
        const stamped = server.matchGeneration?.(server.loads);
        const matchGeneration = stamped === undefined ? generation : stamped;
        return Promise.resolve(json({
            count: rows.length, next: null, previous: null,
            results: rows.slice(0, 1).map(([id, title]) => job(id, title, matchGeneration!, server.extras)),
        }));
    });
}

const calls = (fragment: string) =>
    (global.fetch as jest.Mock).mock.calls.filter(([url]) => String(url).includes(fragment)).length;

let visibility: 'visible' | 'hidden' = 'visible';
function setVisibility(next: 'visible' | 'hidden') {
    visibility = next;
    act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
    });
}

const advance = async (ms: number) => {
    await act(async () => {
        await jest.advanceTimersByTimeAsync(ms);
    });
};

async function mount(server: Server, props: {isAuthenticated?: boolean} = {}) {
    install(server);
    const view = render(<JobMatchPanel {...props}/>);
    await screen.findByTestId('ranked-job-1');
    return view;
}

const notice = () => screen.queryByTestId('updated-results-notice');
const press = async () => {
    await act(async () => {
        fireEvent.click(screen.getByTestId('updated-results-refresh'));
    });
    await advance(0);
};

beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-10-14T12:00:00Z'));
    visibility = 'visible';
    Object.defineProperty(document, 'visibilityState', {configurable: true, get: () => visibility});
    window.scrollTo = jest.fn();
    Object.defineProperty(window, 'scrollY', {configurable: true, writable: true, value: 0});
});

afterEach(() => {
    cleanup();
    jest.useRealTimers();
    jest.restoreAllMocks();
    resetWorkspaceForTests();
    window.history.replaceState(null, '', '/');
});

describe('shouldAutoApplyRefresh (the idle rule)', () => {
    const cases: Array<[boolean, number, boolean, boolean]> = [];
    for (const returned of [true, false]) {
        for (const scrollY of [0, 1, 600]) {
            for (const focus of [true, false]) {
                cases.push([returned, scrollY, focus, returned && scrollY === 0 && !focus]);
            }
        }
    }
    test.each(cases)('returned=%s scrollY=%s focusInside=%s → %s', (returned, scrollY, focus, expected) => {
        expect(shouldAutoApplyRefresh({
            foundOnFirstCheckAfterReturn: returned, scrollY, focusInsidePanel: focus,
        })).toBe(expected);
    });
});

describe('polling and the notice', () => {
    test('asks once per interval and says nothing while the generation is the one shown', async () => {
        const server = makeServer(1);
        await mount(server);
        expect(calls('/revision/')).toBe(0);
        await advance(POLL);
        expect(calls('/revision/')).toBe(1);
        await advance(POLL);
        expect(calls('/revision/')).toBe(2);
        expect(notice()).not.toBeInTheDocument();
    });

    test('a lower generation than the one shown is ignored', async () => {
        const server = makeServer(2);
        await mount(server);
        server.generation = 1;
        await advance(POLL);
        expect(calls('/revision/')).toBe(1);
        expect(notice()).not.toBeInTheDocument();
    });

    test('a higher generation shows one notice and changes nothing else', async () => {
        const server = makeServer(1);
        await mount(server);
        const alpha = screen.getByTestId('ranked-job-1');
        const loadsBefore = calls('/status/');
        server.generation = 2;
        await advance(POLL);
        const banner = await screen.findByTestId('updated-results-notice');
        expect(banner).toHaveAttribute('role', 'status');
        expect(banner).toHaveTextContent('Updated results available.');
        expect(screen.getByRole('button', {name: 'Refresh results'})).toBeInTheDocument();
        // Same nodes, same list, nothing re-read, nothing scrolled or focused.
        expect(screen.getByTestId('ranked-job-1')).toBe(alpha);
        expect(screen.queryByTestId('ranked-job-3')).not.toBeInTheDocument();
        expect(calls('/status/')).toBe(loadsBefore);
        expect(window.scrollTo).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(document.body);
    });

    test('the notice is announced once: later polls keep the same node and text', async () => {
        const server = makeServer(1);
        await mount(server);
        server.generation = 2;
        await advance(POLL);
        const banner = await screen.findByTestId('updated-results-notice');
        const text = banner.textContent;
        server.generation = 3;
        await advance(POLL);
        await advance(POLL);
        expect(screen.getAllByTestId('updated-results-notice')).toHaveLength(1);
        expect(screen.getByTestId('updated-results-notice')).toBe(banner);
        expect(banner.textContent).toBe(text);
        expect(banner.querySelectorAll('[aria-live="assertive"]')).toHaveLength(0);
    });

    test('an answer with no generation (the read gate went off) says nothing', async () => {
        const server = makeServer(1);
        server.revision = () => revisionAnswer(null, 60);
        await mount(server);
        await advance(POLL);
        expect(calls('/revision/')).toBe(1);
        expect(notice()).not.toBeInTheDocument();
    });

    test('a hidden tab sends nothing, and one check follows the return', async () => {
        const server = makeServer(1);
        await mount(server);
        setVisibility('hidden');
        await advance(10 * 60_000);
        expect(calls('/revision/')).toBe(0);
        setVisibility('visible');
        await advance(0);
        expect(calls('/revision/')).toBe(1);
    });

    test('live results with no generation start no polling at all', async () => {
        const server = makeServer(null);
        install(server);
        render(<JobMatchPanel/>);
        await advance(0);
        await advance(10 * 60_000);
        expect(calls('/revision/')).toBe(0);
    });

    test('a null poll_after_seconds ends polling after that answer', async () => {
        const server = makeServer(1);
        server.revision = () => revisionAnswer(1, null);
        await mount(server);
        await advance(POLL);
        await advance(10 * 60_000);
        expect(calls('/revision/')).toBe(1);
    });

    test('a failed poll shows nothing and backs off', async () => {
        const server = makeServer(1);
        server.revision = () => json({}, 500);
        await mount(server);
        await advance(POLL);
        expect(calls('/revision/')).toBe(1);
        await advance(POLL);
        expect(calls('/revision/')).toBe(1);
        await advance(POLL);
        expect(calls('/revision/')).toBe(2);
        expect(notice()).not.toBeInTheDocument();
        expect(screen.queryByTestId('refresh-failed-notice')).not.toBeInTheDocument();
        expect(screen.queryByTestId('job-match-error')).not.toBeInTheDocument();
    });

    test('a redirect stops polling and shows nothing; the next observed hydration starts it again', async () => {
        const server = makeServer(1);
        server.revision = () => ({
            redirected: true, ok: true, status: 200, url: '/accounts/login/?next=x', json: () => Promise.resolve({}),
        } as unknown as Response);
        await mount(server);
        await advance(POLL);
        await advance(10 * 60_000);
        expect(calls('/revision/')).toBe(1);
        expect(screen.queryByTestId('job-match-error')).not.toBeInTheDocument();
        expect(screen.queryByTestId('job-match-signed-out')).not.toBeInTheDocument();
        expect(screen.getByTestId('ranked-job-1')).toBeInTheDocument();
        // An unobserved hydration does not start it again.
        act(() => {
            document.dispatchEvent(new CustomEvent('crank:auth-hydrated', {detail: {unobserved: true}}));
        });
        await advance(POLL);
        expect(calls('/revision/')).toBe(1);
        server.revision = () => revisionAnswer(1);
        act(() => {
            document.dispatchEvent(new CustomEvent('crank:auth-hydrated', {detail: {authenticated: true, username: 'a'}}));
        });
        await advance(POLL);
        expect(calls('/revision/')).toBe(2);
    });

    test('a 401 stops polling as well', async () => {
        const server = makeServer(1);
        server.revision = () => json({}, 401);
        await mount(server);
        await advance(POLL);
        await advance(10 * 60_000);
        expect(calls('/revision/')).toBe(1);
    });

    test('an unobserved hydration with no purge neither starts nor stops polling', async () => {
        const server = makeServer(1);
        await mount(server);
        await advance(POLL);
        act(() => {
            document.dispatchEvent(new CustomEvent('crank:auth-hydrated', {detail: {unobserved: true}}));
        });
        await advance(POLL);
        expect(calls('/revision/')).toBe(2);
    });

    test('no timer or revision request survives unmount', async () => {
        const server = makeServer(1);
        const view = await mount(server);
        await advance(POLL);
        view.unmount();
        expect(jest.getTimerCount()).toBe(0);
        await advance(10 * 60_000);
        expect(calls('/revision/')).toBe(1);
    });
});

describe('Refresh results', () => {
    async function withNotice(server = makeServer(1)) {
        await mount(server);
        server.generation = 2;
        await advance(POLL);
        await screen.findByTestId('updated-results-notice');
        return server;
    }

    test('one quiet read switches the list, the count and the context together and focuses the heading', async () => {
        const server = await withNotice();
        const alpha = screen.getByTestId('ranked-job-1');
        const before = (global.fetch as jest.Mock).mock.calls.length;
        await press();
        expect((global.fetch as jest.Mock).mock.calls.length - before).toBe(3);
        expect(await screen.findByTestId('ranked-job-3')).toBeInTheDocument();
        expect(notice()).not.toBeInTheDocument();
        expect(screen.getByTestId('ranked-job-1')).toBe(alpha);
        expect(screen.queryByTestId('job-match-loading')).not.toBeInTheDocument();
        expect(getWorkspaceSnapshot().context?.resultGeneration).toBe(2);
        expect(document.activeElement).toBe(document.getElementById('job-match-panel-title'));
        expect(server.generation).toBe(2);
        // The next poll compares against the new generation: no notice again.
        await advance(POLL);
        expect(notice()).not.toBeInTheDocument();
    });

    test('a poll that fires while a read is running neither aborts it nor is aborted by it', async () => {
        const server = makeServer(1);
        await mount(server);
        const original = global.fetch as jest.Mock;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const signals: AbortSignal[] = [];
        global.fetch = jest.fn().mockImplementation((url: string, init?: RequestInit) => {
            if (String(url).includes('/revision/')) return original(url, init);
            signals.push(init!.signal!);
            return gate.then(() => original(url, init));
        });
        server.generation = 2;
        await act(async () => {
            fireEvent.click(screen.getByTestId('job-match-refresh'));
            await jest.advanceTimersByTimeAsync(0);
        });
        await advance(POLL);
        expect(calls('/revision/')).toBe(1);
        expect(signals.every((signal) => !signal.aborted)).toBe(true);
        await act(async () => {
            release();
            await jest.advanceTimersByTimeAsync(0);
        });
        expect(await screen.findByTestId('ranked-job-3')).toBeInTheDocument();
    });

    test('a double press while the read runs sends one read', async () => {
        await withNotice();
        const before = calls('/status/');
        await act(async () => {
            fireEvent.click(screen.getByTestId('updated-results-refresh'));
            fireEvent.click(screen.getByTestId('updated-results-refresh'));
        });
        await advance(0);
        expect(calls('/status/') - before).toBe(1);
    });

    test('three reads that disagree are tried once more and then the old set stays with the notice', async () => {
        const server = await withNotice();
        server.statusGeneration = () => 3;
        const before = (global.fetch as jest.Mock).mock.calls.length;
        await press();
        expect((global.fetch as jest.Mock).mock.calls.length - before).toBe(6);
        expect(screen.queryByTestId('ranked-job-3')).not.toBeInTheDocument();
        expect(screen.getByTestId('ranked-job-1')).toBeInTheDocument();
        expect(notice()).toBeInTheDocument();
        expect(getWorkspaceSnapshot().context?.resultGeneration).toBe(1);
        expect(document.activeElement).not.toBe(document.getElementById('job-match-panel-title'));
        // Announced once: by the notice's own live region, not also by the
        // panel's announcer (issue #485 review).
        expect(notice()).toHaveTextContent('weren’t ready');
        expect(screen.getByTestId('read-announcement')).not.toHaveTextContent('weren’t ready');
        expect(screen.getAllByText(/weren’t ready/)).toHaveLength(1);
        await press();
        expect(screen.getAllByText(/weren’t ready/)).toHaveLength(1);
    });

    test('a disagreement that clears on the retry is applied', async () => {
        const server = await withNotice();
        // The first accept read (status call 2) straddles a publish; the retry does not.
        server.matchGeneration = (call) => (call === 2 ? 1 : 2);
        const before = (global.fetch as jest.Mock).mock.calls.length;
        await press();
        expect((global.fetch as jest.Mock).mock.calls.length - before).toBe(6);
        expect(await screen.findByTestId('ranked-job-3')).toBeInTheDocument();
        expect(notice()).not.toBeInTheDocument();
    });

    test('a purge during the retry leaves nothing of the old account and applies nothing', async () => {
        const server = await withNotice();
        server.statusGeneration = () => 3;
        const original = global.fetch as jest.Mock;
        let reads = 0;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        global.fetch = jest.fn().mockImplementation((url: string, init?: RequestInit) => {
            if (String(url).includes('/status/')) reads += 1;
            // The second attempt (reads 2 onward of this press) waits.
            return reads >= 2 ? gate.then(() => original(url, init)) : original(url, init);
        });
        await act(async () => {
            fireEvent.click(screen.getByTestId('updated-results-refresh'));
            await jest.advanceTimersByTimeAsync(0);
        });
        act(() => {
            document.dispatchEvent(new CustomEvent('crank:private-state-purged'));
        });
        await act(async () => {
            release();
            await jest.advanceTimersByTimeAsync(0);
        });
        expect(screen.queryByTestId('ranked-job-3')).not.toBeInTheDocument();
        expect(notice()).not.toBeInTheDocument();
    });

    test('a read that fails keeps the list, shows the failed notice and keeps the notice', async () => {
        const server = await withNotice();
        const original = global.fetch as jest.Mock;
        global.fetch = jest.fn().mockImplementation((url: string, init?: RequestInit) =>
            (String(url).includes('/revision/') ? original(url, init) : Promise.reject(new Error('down'))));
        await press();
        expect(await screen.findByTestId('refresh-failed-notice')).toBeInTheDocument();
        expect(notice()).toBeInTheDocument();
        expect(screen.getByTestId('ranked-job-1')).toBeInTheDocument();
        expect(server.generation).toBe(2);
    });

    test('while the read runs the button is disabled and the notice stays', async () => {
        await withNotice();
        const original = global.fetch as jest.Mock;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        global.fetch = jest.fn().mockImplementation((url: string, init?: RequestInit) =>
            gate.then(() => original(url, init)));
        await act(async () => {
            fireEvent.click(screen.getByTestId('updated-results-refresh'));
        });
        expect(screen.getByTestId('updated-results-refresh')).toHaveAttribute('aria-disabled', 'true');
        expect(notice()).toBeInTheDocument();
        await act(async () => {
            release();
            await jest.advanceTimersByTimeAsync(0);
        });
        expect(notice()).not.toBeInTheDocument();
    });

    test('accepting sends no assistant turn and leaves a draft in the composer alone', async () => {
        const server = makeServer(1);
        install(server);
        render(<><JobMatchPanel/><textarea data-testid="composer" defaultValue="" /></>);
        await screen.findByTestId('ranked-job-1');
        fireEvent.change(screen.getByTestId('composer'), {target: {value: 'half a thought'}});
        server.generation = 2;
        await advance(POLL);
        await screen.findByTestId('updated-results-notice');
        await press();
        await screen.findByTestId('ranked-job-3');
        expect(calls('/api/agent/')).toBe(0);
        expect(screen.getByTestId('composer')).toHaveValue('half a thought');
        // The assistant is told which generation the reader now sees, so a
        // reply to a turn already in flight carries its "earlier view" note.
        expect(getWorkspaceSnapshot().context?.resultGeneration).toBe(2);
    });

    test('puts the first result present in both sets back at its offset', async () => {
        const server = makeServer(1);
        await mount(server);
        // Alpha sits at 120 px; once the newer list is on screen (a new row
        // above it, the notice gone) it sits at 200 px.
        jest.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
            const id = (this as HTMLElement).dataset?.testid ?? '';
            const newer = !!document.querySelector('[data-testid="ranked-job-3"]');
            const top = id === 'ranked-job-1' ? (newer ? 200 : 120) : id === 'ranked-job-2' ? 300 : 0;
            return {top, bottom: top + 100, left: 0, right: 10, width: 10, height: 100, x: 0, y: top, toJSON: () => ({})} as DOMRect;
        });
        const scrollBy = jest.fn();
        window.scrollBy = scrollBy as unknown as typeof window.scrollBy;
        server.generation = 2;
        await advance(POLL);
        await screen.findByTestId('updated-results-notice');
        await press();
        await screen.findByTestId('ranked-job-3');
        expect(scrollBy).toHaveBeenCalledWith({top: 80, left: 0, behavior: 'instant'});
    });
});

describe('the idle rule in the panel', () => {
    async function foundAfterReturn(prepare: () => void = () => undefined) {
        const server = makeServer(1);
        await mount(server);
        prepare();
        setVisibility('hidden');
        await advance(5 * 60_000);
        server.generation = 2;
        setVisibility('visible');
        await advance(0);
        return server;
    }

    test('applies on its own when found on the first check after the return, at the top, with no focus in the panel', async () => {
        await foundAfterReturn();
        expect(await screen.findByTestId('ranked-job-3')).toBeInTheDocument();
        expect(notice()).not.toBeInTheDocument();
        // Idle apply never moves focus.
        expect(document.activeElement).toBe(document.body);
    });

    test('shows only the notice when the page is scrolled', async () => {
        await foundAfterReturn(() => { (window as any).scrollY = 40; });
        expect(await screen.findByTestId('updated-results-notice')).toBeInTheDocument();
        expect(screen.queryByTestId('ranked-job-3')).not.toBeInTheDocument();
    });

    test('shows only the notice when something in the panel has focus', async () => {
        await foundAfterReturn(() => screen.getByTestId('job-match-refresh').focus());
        expect(await screen.findByTestId('updated-results-notice')).toBeInTheDocument();
        expect(screen.queryByTestId('ranked-job-3')).not.toBeInTheDocument();
        expect(document.activeElement).toBe(screen.getByTestId('job-match-refresh'));
    });

    test('a document with no active element counts as no focus in the panel', async () => {
        jest.spyOn(document, 'activeElement', 'get').mockReturnValue(null);
        await foundAfterReturn();
        expect(await screen.findByTestId('ranked-job-3')).toBeInTheDocument();
    });

    test('shows only the notice when it was not found on the first check after a return', async () => {
        const server = makeServer(1);
        await mount(server);
        server.generation = 2;
        await advance(POLL);
        expect(await screen.findByTestId('updated-results-notice')).toBeInTheDocument();
        expect(screen.queryByTestId('ranked-job-3')).not.toBeInTheDocument();
    });

    test('a failed idle apply leaves the notice up', async () => {
        const server = makeServer(1);
        await mount(server);
        setVisibility('hidden');
        await advance(5 * 60_000);
        server.generation = 2;
        server.statusGeneration = () => 3;
        setVisibility('visible');
        await advance(0);
        expect(await screen.findByTestId('updated-results-notice')).toBeInTheDocument();
        expect(screen.queryByTestId('ranked-job-3')).not.toBeInTheDocument();
    });

    test('does not start a second read while one is running', async () => {
        const server = makeServer(1);
        await mount(server);
        setVisibility('hidden');
        await advance(5 * 60_000);
        server.generation = 2;
        const original = global.fetch as jest.Mock;
        global.fetch = jest.fn().mockImplementation((url: string, init?: RequestInit) =>
            (String(url).includes('/revision/') ? original(url, init) : new Promise(() => undefined)));
        await act(async () => {
            fireEvent.click(screen.getByTestId('job-match-refresh'));
        });
        const reads = calls('/status/');
        setVisibility('visible');
        await advance(0);
        expect(calls('/status/')).toBe(reads);
    });
});

describe('holding the reader\u2019s row and one message (visual review, round 1)', () => {
    // Result 1 sits 78 px lower while the notice is up, and 100 px lower
    // again once the newer list's extra row is above it.
    function mockRows() {
        jest.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
            const id = (this as HTMLElement).dataset?.testid ?? '';
            const noticeUp = !!document.querySelector('[data-testid="updated-results-notice"]');
            const newer = !!document.querySelector('[data-testid="ranked-job-3"]');
            const top = id === 'ranked-job-1' ? 120 + (noticeUp ? 78 : 0) + (newer ? 100 : 0) : id === 'ranked-job-2' ? 400 : 0;
            return {top, bottom: top + 100, left: 0, right: 10, width: 10, height: 100, x: 0, y: top, toJSON: () => ({})} as DOMRect;
        });
        const scrollBy = jest.fn();
        window.scrollBy = scrollBy as unknown as typeof window.scrollBy;
        return scrollBy;
    }
    async function withNotice(server = makeServer(1)) {
        await mount(server);
        server.generation = 2;
        await advance(POLL);
        await screen.findByTestId('updated-results-notice');
        return server;
    }

    test('the notice\u2019s arrival puts the row being read back where it was, once', async () => {
        const server = makeServer(1);
        await mount(server);
        const scrollBy = mockRows();
        server.generation = 2;
        await advance(POLL);
        await screen.findByTestId('updated-results-notice');
        expect(scrollBy).toHaveBeenCalledTimes(1);
        expect(scrollBy).toHaveBeenCalledWith({top: 78, left: 0, behavior: 'instant'});
        // A still newer generation changes nothing on screen: nothing to hold.
        server.generation = 3;
        await advance(POLL);
        expect(scrollBy).toHaveBeenCalledTimes(1);
    });

    test('a failed header refresh does not hold a stale scroll position for a later poll (#624)', async () => {
        const server = await withNotice();
        const scrollBy = mockRows();
        const origFetch = global.fetch as jest.Mock;
        const impl = origFetch.getMockImplementation()!;
        origFetch.mockImplementation((url: string) => (url.includes('/api/job-matches/ranked/')
            ? Promise.resolve(json({}, 503))
            : impl(url)));
        await act(async () => {
            fireEvent.click(screen.getByTestId('job-match-refresh'));
        });
        await advance(0);
        expect(await screen.findByTestId('refresh-failed-notice')).toBeInTheDocument();
        scrollBy.mockClear();

        const rows = (Element.prototype.getBoundingClientRect as jest.Mock).getMockImplementation()!;
        jest.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
            const rect = rows.call(this);
            return {...rect, top: rect.top - 150, bottom: rect.bottom - 150} as DOMRect;
        });

        server.generation = 3;
        await advance(POLL);
        expect(scrollBy).not.toHaveBeenCalled();
    });

    test('Refresh results keeps the shown list with a refresh-failed notice when the retry ranked read fails (#624)', async () => {
        const server = await withNotice();
        // First read straddles a publish (status disagrees with ranked); second ranked read fails with 503.
        server.statusGeneration = (n) => (n === 2 ? 99 : undefined);
        let rankedCalls = 0;
        const origFetch = global.fetch as jest.Mock;
        const impl = origFetch.getMockImplementation()!;
        origFetch.mockImplementation((url: string) => {
            if (url.includes('/api/job-matches/ranked/')) {
                rankedCalls += 1;
                if (rankedCalls === 2) {
                    return Promise.resolve(json({}, 503));
                }
            }
            return impl(url);
        });
        await press();
        expect(rankedCalls).toBe(2);
        expect(screen.getByTestId('refresh-failed-notice')).toBeInTheDocument();
        expect(screen.getByTestId('ranked-job-1')).toBeInTheDocument();
        expect(screen.queryByTestId('job-match-error')).toBeNull();
    });

    test('a background poll whose ranked read fails keeps no_matches instead of showing the error card (#624)', async () => {
        const server = makeServer(1);
        server.jobs[1] = [];
        let pollFailed = false;
        global.fetch = jest.fn().mockImplementation((url: string) => {
            if (url.includes('/api/job-matches/revision/')) {
                return Promise.resolve(server.revision());
            }
            if (url.includes('/api/job-matches/status/')) {
                return Promise.resolve(json({
                    state: pollFailed ? 'ok' : 'no_matches',
                    title: 'Test', message: 'Test', actions: [],
                    result_generation: server.generation,
                    poll_after_seconds: 60,
                }));
            }
            if (url.includes('/api/job-matches/ranked/')) {
                return Promise.resolve(pollFailed
                    ? json({}, 503)
                    : json({job_matches: [], organization_matches: []}));
            }
            return Promise.resolve(json({count: 0, next: null, previous: null, results: []}));
        });
        render(<JobMatchPanel/>);
        await advance(0);
        expect(screen.getByTestId('empty-state-no_matches')).toBeInTheDocument();

        // Trigger a background poll (mode='auto') via tab return with a newer generation.
        visibility = 'hidden';
        act(() => { document.dispatchEvent(new Event('visibilitychange')); });
        await advance(15_000);
        pollFailed = true;
        server.generation = 2;
        visibility = 'visible';
        act(() => { document.dispatchEvent(new Event('visibilitychange')); });
        await advance(0);
        await advance(0);

        expect(screen.getByTestId('refresh-failed-notice')).toBeInTheDocument();
        expect(screen.getByTestId('empty-state-no_matches')).toBeInTheDocument();
        expect(screen.queryByTestId('job-match-error')).toBeNull();
    });

    test('the header refresh with the notice up holds the row too', async () => {
        await withNotice();
        const scrollBy = mockRows();
        await act(async () => {
            fireEvent.click(screen.getByTestId('job-match-refresh'));
        });
        await advance(0);
        await screen.findByTestId('ranked-job-3');
        expect(notice()).not.toBeInTheDocument();
        // 120 before the read (notice on top: 198) and 220 after it.
        expect(scrollBy).toHaveBeenCalledWith({top: 22, left: 0, behavior: 'instant'});
    });

    test('focusing the heading after Refresh results does not scroll', async () => {
        await withNotice();
        const focus = jest.spyOn(HTMLElement.prototype, 'focus');
        await press();
        await screen.findByTestId('ranked-job-3');
        const heading = document.getElementById('job-match-panel-title')!;
        const instances = focus.mock.instances as unknown as HTMLElement[];
        expect(instances).toContain(heading);
        expect(focus.mock.calls[instances.indexOf(heading)]).toEqual([{preventScroll: true}]);
    });

    test('a failed refresh says so inside the notice, and the next press clears it', async () => {
        const server = await withNotice();
        server.statusGeneration = () => 3;
        await press();
        expect(screen.getByTestId('notice-folded')).toHaveTextContent('The newer results weren\u2019t ready. Still showing the results you had.');
        expect(notice()).toContainElement(screen.getByTestId('notice-folded'));
        server.statusGeneration = undefined;
        await press();
        await screen.findByTestId('ranked-job-3');
        expect(screen.queryByTestId('notice-folded')).not.toBeInTheDocument();
    });

    test('the kept sentence and its leaving hold the row, and the reason comes before the button', async () => {
        const server = await withNotice();
        jest.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
            const id = (this as HTMLElement).dataset?.testid ?? '';
            const grown = !!document.querySelector('[data-testid="notice-folded"]');
            const top = id === 'ranked-job-1' ? 198 + (grown ? 25 : 0) : 0;
            return {top, bottom: top + 100, left: 0, right: 10, width: 10, height: 100, x: 0, y: top, toJSON: () => ({})} as DOMRect;
        });
        const scrollBy = jest.fn();
        window.scrollBy = scrollBy as unknown as typeof window.scrollBy;
        server.statusGeneration = () => 3;
        await press();
        const folded = screen.getByTestId('notice-folded');
        expect(scrollBy).toHaveBeenCalledWith({top: 25, left: 0, behavior: 'instant'});
        expect(folded.compareDocumentPosition(screen.getByTestId('updated-results-refresh')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        scrollBy.mockClear();
        server.statusGeneration = () => 3;
        await press();
        // The sentence goes at the start of the press and comes back after it.
        expect(scrollBy).toHaveBeenCalledWith({top: -25, left: 0, behavior: 'instant'});
    });

    test('the row held is the first card that starts in view, not one mostly above it', async () => {
        const server = makeServer(1);
        await mount(server);
        jest.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
            const id = (this as HTMLElement).dataset?.testid ?? '';
            const noticeUp = !!document.querySelector('[data-testid="updated-results-notice"]');
            // The first card is cut at the top and grows when the notice is up.
            const top = id === 'ranked-job-1' ? -18 + (noticeUp ? 110 : 0) : id === 'ranked-job-2' ? 300 + (noticeUp ? 78 : 0) : 0;
            return {top, bottom: top + 100, left: 0, right: 10, width: 10, height: 100, x: 0, y: top, toJSON: () => ({})} as DOMRect;
        });
        const topbar = document.createElement('div');
        topbar.className = 'app-mobile-topbar';
        document.body.appendChild(topbar);
        const scrollBy = jest.fn();
        window.scrollBy = scrollBy as unknown as typeof window.scrollBy;
        server.generation = 2;
        await advance(POLL);
        await screen.findByTestId('updated-results-notice');
        expect(scrollBy).toHaveBeenCalledWith({top: 78, left: 0, behavior: 'instant'});
        topbar.remove();
    });

    test('with stale results the notice carries the stale sentence and the stale box stands down', async () => {
        const server = makeServer(1);
        server.extras = {revision: {stale: true}};
        await withNotice(server);
        expect(screen.queryByTestId('stale-notice')).not.toBeInTheDocument();
        expect(screen.queryByTestId('stale-refresh')).not.toBeInTheDocument();
        expect(screen.getByTestId('notice-folded')).toHaveTextContent('computed before your latest priorities or data');
        // One message, one labelled button (the header icon is the icon-only control).
        expect(screen.getAllByRole('button', {name: /refresh|check again/i}).filter((b) => b.textContent !== '')).toHaveLength(1);
        server.extras = {revision: {stale: false}};
        await press();
        await screen.findByTestId('ranked-job-3');
        expect(screen.queryByTestId('stale-notice')).not.toBeInTheDocument();
    });

    test('a notice with a folded reason carries the class that keeps its icon on the sentence\u2019s line', async () => {
        const server = makeServer(1);
        await mount(server);
        server.generation = 2;
        await advance(POLL);
        const banner = await screen.findByTestId('updated-results-notice');
        expect(banner.querySelector('.job-match-stale-banner--folded')).toBeNull();
        server.statusGeneration = () => 3;
        await press();
        expect(banner.querySelector('.job-match-stale-banner--folded .job-match-stale-icon')).not.toBeNull();
    });

    test('a stale count-only view folds the same way', async () => {
        const server = makeServer(1);
        server.extras = {revision: {stale: true}};
        await mount(server);
        server.generation = 2;
        await advance(POLL);
        expect(await screen.findByTestId('notice-folded')).toHaveTextContent('computed before');
        expect(screen.queryByTestId('stale-notice')).not.toBeInTheDocument();
    });

    test('with changed evidence the second refresh button waits until the newer results are loaded', async () => {
        const server = makeServer(1);
        server.extras = {requirements: [{
            path: 'work_location.modes', status: 'match', source_kind: 'evidence', source_id: 9,
            evidence_status: {state: 'superseded'},
        }]};
        await mount(server);
        expect(screen.getByTestId('evidence-changed-refresh')).toBeInTheDocument();
        server.generation = 2;
        await advance(POLL);
        await screen.findByTestId('updated-results-notice');
        expect(screen.getByTestId('evidence-changed-notice')).toBeInTheDocument();
        expect(screen.getByTestId('evidence-changed-notice')).toHaveTextContent('Refresh results above');
        expect(screen.queryByTestId('evidence-changed-refresh')).not.toBeInTheDocument();
        await press();
        await screen.findByTestId('ranked-job-3');
        expect(screen.getByTestId('evidence-changed-refresh')).toBeInTheDocument();
    });

    test('the header refresh with changed evidence holds the row through the re-check\u2019s own sentence changes', async () => {
        const server = makeServer(1);
        server.extras = {requirements: [{
            path: 'work_location.modes', status: 'match', source_kind: 'evidence', source_id: 9,
            evidence_status: {state: 'superseded'},
        }]};
        await mount(server);
        // The evidence box's sentence is one line taller while the re-check
        // runs (21 px) and two lines taller once it has failed (40 px).
        jest.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
            const id = (this as HTMLElement).dataset?.testid ?? '';
            const kind = (document.querySelector('[data-testid="evidence-changed-notice"]') as HTMLElement | null)?.dataset.recheck;
            const top = id === 'ranked-job-1' ? 120 + (kind === 'running' ? 21 : kind === 'failed' ? 40 : 0) : id === 'ranked-job-2' ? 400 : 0;
            return {top, bottom: top + 100, left: 0, right: 10, width: 10, height: 100, x: 0, y: top, toJSON: () => ({})} as DOMRect;
        });
        const scrollBy = jest.fn();
        window.scrollBy = scrollBy as unknown as typeof window.scrollBy;
        await act(async () => {
            fireEvent.click(screen.getByTestId('job-match-refresh'));
        });
        await advance(0);
        expect(scrollBy).toHaveBeenCalledWith({top: 21, left: 0, behavior: 'instant'});
        expect(scrollBy).toHaveBeenCalledWith({top: 19, left: 0, behavior: 'instant'});
    });

    test('an idle auto-apply is announced and marked until the reader\u2019s own wheel input', async () => {
        const server = makeServer(1);
        await mount(server);
        setVisibility('hidden');
        await advance(5 * 60_000);
        server.generation = 2;
        setVisibility('visible');
        await advance(0);
        await screen.findByTestId('ranked-job-3');
        expect(screen.getByTestId('read-announcement')).toHaveTextContent('Showing updated results.');
        expect(screen.getByTestId('results-updated-badge')).toHaveTextContent('Updated');
        // The panel's own hold and scroll anchoring scroll the page: that is not the reader.
        act(() => {
            window.dispatchEvent(new Event('scroll'));
        });
        expect(screen.getByTestId('results-updated-badge')).toBeInTheDocument();
        act(() => {
            window.dispatchEvent(new Event('wheel'));
        });
        // The mark goes but keeps its box, hidden, so the line never re-wraps under a press.
        expect(screen.queryByTestId('results-updated-badge')).not.toBeInTheDocument();
        const seen = screen.getByTestId('results-updated-badge-seen');
        expect(seen).toHaveClass('invisible');
        expect(seen).toHaveAttribute('aria-hidden', 'true');
    });

    test('input in the Assistant leaves the mark up: typing in the composer, a tap in the phone sheet', async () => {
        const server = makeServer(1);
        await mount(server);
        const assistant = document.createElement('div');
        assistant.id = 'assistant-panel';
        const composer = document.createElement('textarea');
        assistant.appendChild(composer);
        document.body.appendChild(assistant);
        composer.focus();
        setVisibility('hidden');
        await advance(5 * 60_000);
        server.generation = 2;
        setVisibility('visible');
        await advance(0);
        await screen.findByTestId('results-updated-badge');
        act(() => {
            fireEvent.keyDown(composer, {key: 'a'});
            fireEvent.pointerDown(assistant);
            fireEvent.touchStart(assistant);
        });
        expect(screen.getByTestId('results-updated-badge')).toBeInTheDocument();
        // The reader's own input in the results, or a scroll, still clears it.
        act(() => {
            fireEvent.keyDown(document.body, {key: 'ArrowDown'});
        });
        expect(screen.queryByTestId('results-updated-badge')).not.toBeInTheDocument();
        assistant.remove();
    });

    test('the listeners of the mark are removed once it goes', async () => {
        const server = makeServer(1);
        await mount(server);
        setVisibility('hidden');
        await advance(5 * 60_000);
        server.generation = 2;
        setVisibility('visible');
        await advance(0);
        await screen.findByTestId('results-updated-badge');
        const removed = jest.spyOn(window, 'removeEventListener');
        act(() => {
            fireEvent.keyDown(document.body, {key: 'ArrowDown'});
        });
        expect(screen.queryByTestId('results-updated-badge')).not.toBeInTheDocument();
        const names = removed.mock.calls.map(([name]) => name);
        for (const name of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
            expect(names).toContain(name);
        }
        removed.mockRestore();
    });

    test('the mark also goes at the next press', async () => {
        const server = makeServer(1);
        await mount(server);
        setVisibility('hidden');
        await advance(5 * 60_000);
        server.generation = 2;
        setVisibility('visible');
        await advance(0);
        await screen.findByTestId('results-updated-badge');
        await act(async () => {
            fireEvent.pointerDown(screen.getByTestId('job-match-refresh'));
        });
        expect(screen.queryByTestId('results-updated-badge')).not.toBeInTheDocument();
        expect(screen.getByTestId('results-updated-badge-seen')).toHaveClass('invisible');
        // The next read's success takes the hidden box away (held with the rest).
        await act(async () => {
            fireEvent.click(screen.getByTestId('job-match-refresh'));
        });
        await advance(0);
        expect(screen.queryByTestId('results-updated-badge-seen')).not.toBeInTheDocument();
    });

    test('Refresh results announces that the results changed', async () => {
        await withNotice();
        await press();
        await screen.findByTestId('ranked-job-3');
        expect(screen.getByTestId('read-announcement')).toHaveTextContent('Showing updated results.');
        expect(screen.queryByTestId('results-updated-badge')).not.toBeInTheDocument();
    });

    test('a read that changes nothing keeps the ordinary announcement', async () => {
        await mount(makeServer(1));
        await act(async () => {
            fireEvent.click(screen.getByTestId('job-match-refresh'));
        });
        await advance(0);
        expect(screen.getByTestId('read-announcement')).toHaveTextContent('Finished checking your job matches.');
    });
});

describe('privacy (issue #485, AC 14)', () => {
    const purge = () => act(() => {
        document.dispatchEvent(new CustomEvent('crank:private-state-purged'));
    });
    const hydrate = (detail: Record<string, unknown>) => act(() => {
        document.dispatchEvent(new CustomEvent('crank:auth-hydrated', {detail}));
    });

    test('after a purge nothing is asked and the notice is gone, until an observed hydration', async () => {
        const server = makeServer(1);
        await mount(server);
        server.generation = 2;
        await advance(POLL);
        await screen.findByTestId('updated-results-notice');
        const asked = calls('/revision/');
        purge();
        expect(notice()).not.toBeInTheDocument();
        await advance(10 * 60_000);
        expect(calls('/revision/')).toBe(asked);
        hydrate({authenticated: true, username: 'alice'});
        await screen.findByTestId('ranked-job-3');
        await advance(POLL);
        expect(calls('/revision/')).toBe(asked + 1);
    });

    test('an answer that started before the purge is dropped', async () => {
        const server = makeServer(1);
        await mount(server);
        let answer!: () => void;
        server.revision = () => new Promise<Response>((resolve) => {
            answer = () => resolve(revisionAnswer(5));
        });
        await advance(POLL);
        expect(calls('/revision/')).toBe(1);
        purge();
        await act(async () => {
            answer();
            await jest.advanceTimersByTimeAsync(0);
        });
        expect(notice()).not.toBeInTheDocument();
        hydrate({authenticated: true, username: 'bob'});
        await act(async () => {
            await jest.advanceTimersByTimeAsync(0);
        });
        expect(notice()).not.toBeInTheDocument();
    });

    test('an unobserved hydration after a purge brings the results back but still sends no poll', async () => {
        const server = makeServer(1);
        await mount(server);
        const asked = calls('/revision/');
        purge();
        hydrate({authenticated: false, username: null, unobserved: true});
        await screen.findByTestId('ranked-job-1');
        await advance(10 * 60_000);
        expect(calls('/revision/')).toBe(asked);
        // The observed hydration that follows lets it run.
        hydrate({authenticated: true, username: 'alice'});
        await advance(POLL);
        expect(calls('/revision/')).toBe(asked + 1);
    });

    test('the session ending under a read stops polling with the rest of the account state', async () => {
        const server = makeServer(1);
        await mount(server);
        const asked = calls('/revision/');
        const original = global.fetch as jest.Mock;
        global.fetch = jest.fn().mockImplementation((url: string, init?: RequestInit) =>
            (String(url).includes('/status/') ? Promise.resolve(json({}, 401)) : original(url, init)));
        await act(async () => {
            fireEvent.click(screen.getByTestId('job-match-refresh'));
        });
        await advance(0);
        expect(screen.getByTestId('job-match-signed-out')).toBeInTheDocument();
        await advance(10 * 60_000);
        expect(calls('/revision/')).toBe(asked);
        expect(jest.getTimerCount()).toBe(0);
    });
});

describe('review round 1 (adversarial): empty generations, the idle rule at its moment, restarts', () => {
    const purge = () => act(() => {
        document.dispatchEvent(new CustomEvent('crank:private-state-purged'));
    });
    const hydrate = (detail: Record<string, unknown>) => act(() => {
        document.dispatchEvent(new CustomEvent('crank:auth-hydrated', {detail}));
    });
    // Holds every read except the revision one until released.
    function holdReads() {
        const original = global.fetch as jest.Mock;
        const held: Array<() => void> = [];
        global.fetch = jest.fn().mockImplementation((url: string, init?: RequestInit) => (String(url).includes('/revision/')
            ? original(url, init)
            : new Promise((resolve) => { held.push(() => resolve(original(url, init))); })));
        return async () => {
            global.fetch = original;
            await act(async () => {
                held.splice(0).forEach((go) => go());
                await jest.advanceTimersByTimeAsync(0);
            });
            await advance(0);
        };
    }
    async function returnWithNewerGeneration(server: Server) {
        setVisibility('hidden');
        await advance(5 * 60_000);
        server.generation = 2;
    }

    test('Refresh results onto a generation with no matches clears the notice', async () => {
        const server = makeServer(1);
        server.jobs[2] = [];
        await mount(server);
        server.generation = 2;
        await advance(POLL);
        await screen.findByTestId('updated-results-notice');
        await press();
        expect(screen.queryByTestId('ranked-job-1')).not.toBeInTheDocument();
        expect(notice()).not.toBeInTheDocument();
        expect(getWorkspaceSnapshot().context?.resultGeneration).toBe(2);
        expect(screen.getByTestId('read-announcement')).toHaveTextContent('Showing updated results.');
        // And the empty generation is the one on screen: no notice for it later.
        await advance(POLL);
        expect(notice()).not.toBeInTheDocument();
    });

    test('an older empty answer cannot replace newer results', async () => {
        const server = makeServer(2);
        await mount(server);
        server.jobs[1] = [];
        server.generation = 1;
        await act(async () => {
            fireEvent.click(screen.getByTestId('job-match-refresh'));
        });
        await advance(0);
        expect(screen.getByTestId('ranked-job-3')).toBeInTheDocument();
    });

    test('a panel whose generation has no matches still polls', async () => {
        const server = makeServer(1);
        server.jobs[1] = [];
        install(server);
        render(<JobMatchPanel/>);
        await advance(0);
        await advance(POLL);
        expect(calls('/revision/')).toBe(1);
        server.generation = 2;
        await advance(POLL);
        expect(await screen.findByTestId('updated-results-notice')).toBeInTheDocument();
    });

    test('a failed first check after the return does not let a later check auto-apply', async () => {
        const server = makeServer(1);
        await mount(server);
        await returnWithNewerGeneration(server);
        server.generation = 1;
        const ok = server.revision;
        server.revision = () => json({}, 503);
        setVisibility('visible');
        await advance(0);
        server.revision = ok;
        server.generation = 2;
        await advance(120_000);
        expect(screen.queryByTestId('ranked-job-3')).not.toBeInTheDocument();
        expect(notice()).toBeInTheDocument();
    });

    test('a check that is only the scheduled one after a quick return never auto-applies, whatever the reader is doing', async () => {
        const server = makeServer(1);
        await mount(server);
        await advance(POLL);
        // Away for 5 s, back; the reader goes on typing in the composer.
        await advance(2_000);
        setVisibility('hidden');
        await advance(5_000);
        setVisibility('visible');
        const composer = document.createElement('textarea');
        document.body.appendChild(composer);
        composer.focus();
        fireEvent.change(composer, {target: {value: 'half a sentence'}});
        server.generation = 2;
        await advance(POLL);
        expect(await screen.findByTestId('updated-results-notice')).toBeInTheDocument();
        expect(screen.queryByTestId('ranked-job-3')).not.toBeInTheDocument();
        expect(document.activeElement).toBe(composer);
        expect(composer).toHaveValue('half a sentence');
        expect(screen.queryByTestId('results-updated-badge')).not.toBeInTheDocument();
        composer.remove();
    });

    test('the idle apply keeps the notice when the reader scrolled before the read landed', async () => {
        const server = makeServer(1);
        await mount(server);
        await returnWithNewerGeneration(server);
        const release = holdReads();
        setVisibility('visible');
        await advance(0);
        (window as unknown as {scrollY: number}).scrollY = 400;
        await release();
        expect(screen.queryByTestId('ranked-job-3')).not.toBeInTheDocument();
        expect(notice()).toBeInTheDocument();
        // The backed-out check leaves nothing in the announcer.
        expect(screen.getByTestId('read-announcement')).not.toHaveTextContent('Checking');
        expect(screen.queryByTestId('results-updated-badge')).not.toBeInTheDocument();
        // Nothing is stuck: the notice still applies the newer results.
        (window as unknown as {scrollY: number}).scrollY = 0;
        await press();
        expect(await screen.findByTestId('ranked-job-3')).toBeInTheDocument();
    });

    test('the idle apply keeps the notice when focus entered the panel before the read landed', async () => {
        const server = makeServer(1);
        await mount(server);
        await returnWithNewerGeneration(server);
        const release = holdReads();
        setVisibility('visible');
        await advance(0);
        screen.getByTestId('job-match-refresh').focus();
        await release();
        expect(screen.queryByTestId('ranked-job-3')).not.toBeInTheDocument();
        expect(notice()).toBeInTheDocument();
        expect(document.activeElement).toBe(screen.getByTestId('job-match-refresh'));
    });

    test('an idle apply that backs out holds the row where the notice arrives', async () => {
        const server = makeServer(1);
        await mount(server);
        await returnWithNewerGeneration(server);
        const release = holdReads();
        setVisibility('visible');
        await advance(0);
        jest.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
            const id = (this as HTMLElement).dataset?.testid ?? '';
            const up = !!document.querySelector('[data-testid="updated-results-notice"]');
            const top = id === 'ranked-job-1' ? 120 + (up ? 78 : 0) : id === 'ranked-job-2' ? 400 : 0;
            return {top, bottom: top + 100, left: 0, right: 10, width: 10, height: 100, x: 0, y: top, toJSON: () => ({})} as DOMRect;
        });
        const scrollBy = jest.fn();
        window.scrollBy = scrollBy as unknown as typeof window.scrollBy;
        (window as unknown as {scrollY: number}).scrollY = 30;
        await release();
        expect(notice()).toBeInTheDocument();
        expect(scrollBy).toHaveBeenCalledWith({top: 78, left: 0, behavior: 'instant'});
    });

    test('the same generation found on the first check after a return reads nothing', async () => {
        const server = makeServer(1);
        await mount(server);
        const reads = calls('/status/');
        setVisibility('hidden');
        await advance(5 * 60_000);
        setVisibility('visible');
        await advance(0);
        expect(calls('/revision/')).toBe(1);
        expect(calls('/status/')).toBe(reads);
    });

    test('the notice never shows while an idle auto-apply is reading', async () => {
        const server = makeServer(1);
        await mount(server);
        await returnWithNewerGeneration(server);
        const release = holdReads();
        setVisibility('visible');
        await advance(0);
        expect(notice()).not.toBeInTheDocument();
        await release();
        await screen.findByTestId('ranked-job-3');
        expect(notice()).not.toBeInTheDocument();
    });

    test('nothing of the notice or the Updated mark reaches the next account', async () => {
        const server = makeServer(1);
        await mount(server);
        await returnWithNewerGeneration(server);
        setVisibility('visible');
        await advance(0);
        await screen.findByTestId('results-updated-badge');
        server.jobs[4] = [[4, 'Later'], [1, 'Alpha']];
        server.generation = 4;
        await advance(POLL);
        await screen.findByTestId('updated-results-notice');
        purge();
        server.generation = 1;
        server.jobs[1] = [[8, 'Bee one'], [9, 'Bee two']];
        hydrate({authenticated: true, username: 'bob'});
        await screen.findByTestId('ranked-job-8');
        expect(notice()).not.toBeInTheDocument();
        expect(screen.queryByTestId('results-updated-badge')).not.toBeInTheDocument();
        server.jobs[3] = [[10, 'Bee three']];
        server.generation = 3;
        await advance(POLL);
        await screen.findByTestId('updated-results-notice');
        expect(screen.queryByTestId('notice-folded')).not.toBeInTheDocument();
    });

    test('a redirect to the sign-in page (an HTML answer) stops polling', async () => {
        const server = makeServer(1);
        server.revision = () => ({
            redirected: true, ok: true, status: 200, url: '/accounts/login/?next=x',
            json: () => Promise.reject(new SyntaxError('Unexpected token <')),
        } as unknown as Response);
        await mount(server);
        await advance(POLL);
        await advance(30 * 60_000);
        expect(calls('/revision/')).toBe(1);
    });

    test('an observed hydration while a revision request is out sends no second one', async () => {
        const server = makeServer(1);
        await mount(server);
        server.revision = () => new Promise<Response>(() => undefined);
        await advance(POLL);
        hydrate({authenticated: true, username: 'alice'});
        await advance(5 * POLL);
        expect(calls('/revision/')).toBe(1);
    });

    test('the kept sentence is announced once, by the notice', async () => {
        const server = makeServer(1);
        await mount(server);
        server.generation = 2;
        await advance(POLL);
        await screen.findByTestId('updated-results-notice');
        server.statusGeneration = () => 3;
        await press();
        expect(screen.getAllByText(/weren’t ready/)).toHaveLength(1);
        expect(screen.getByTestId('read-announcement')).toHaveTextContent('');
    });

    test('polling that ended on a null answer starts again with the next load that succeeds', async () => {
        const server = makeServer(1);
        await mount(server);
        server.revision = () => revisionAnswer(1, null);
        await advance(POLL);
        await advance(10 * 60_000);
        expect(calls('/revision/')).toBe(1);
        server.revision = () => revisionAnswer(server.generation);
        server.generation = 2;
        await act(async () => {
            fireEvent.click(screen.getByTestId('job-match-refresh'));
        });
        await advance(0);
        await screen.findByTestId('ranked-job-3');
        server.generation = 3;
        await advance(POLL);
        expect(calls('/revision/')).toBe(2);
        expect(await screen.findByTestId('updated-results-notice')).toBeInTheDocument();
    });

    test('an observed hydration of a signed-out account does not restart a stopped poller', async () => {
        const server = makeServer(1);
        server.revision = () => revisionAnswer(1, null);
        await mount(server);
        await advance(POLL);
        expect(calls('/revision/')).toBe(1);
        server.revision = () => revisionAnswer(1);
        hydrate({authenticated: false, username: null});
        await advance(10 * 60_000);
        expect(calls('/revision/')).toBe(1);
    });

    test('a status read that names no interval (the off switch) never starts a poll', async () => {
        const server = makeServer(1);
        server.pollSeconds = null;
        await mount(server);
        await advance(30 * 60_000);
        expect(calls('/revision/')).toBe(0);
        expect(jest.getTimerCount()).toBe(0);
    });

    test('the interval the status read names is the first one used, clamped by the poller', async () => {
        const server = makeServer(1);
        server.pollSeconds = 120;
        await mount(server);
        await advance(POLL);
        expect(calls('/revision/')).toBe(0);
        await advance(POLL);
        expect(calls('/revision/')).toBe(1);
    });

    test('the hold through a re-check outcome that needs no re-read', async () => {
        const server = makeServer(1);
        server.extras = {requirements: [{
            path: 'work_location.modes', status: 'match', source_kind: 'evidence', source_id: 9,
            evidence_status: {state: 'superseded'},
        }]};
        await mount(server);
        const original = global.fetch as jest.Mock;
        global.fetch = jest.fn().mockImplementation((url: string, init?: RequestInit) => (String(url).includes('/api/job-matches/refresh/')
            ? Promise.resolve(json({status: 'disabled'}))
            : original(url, init)));
        jest.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
            const id = (this as HTMLElement).dataset?.testid ?? '';
            const kind = (document.querySelector('[data-testid="evidence-changed-notice"]') as HTMLElement | null)?.dataset.recheck;
            const top = id === 'ranked-job-1' ? 120 + (kind === 'running' ? 21 : kind === 'paused' ? 40 : 0) : id === 'ranked-job-2' ? 400 : 0;
            return {top, bottom: top + 100, left: 0, right: 10, width: 10, height: 100, x: 0, y: top, toJSON: () => ({})} as DOMRect;
        });
        const scrollBy = jest.fn();
        window.scrollBy = scrollBy as unknown as typeof window.scrollBy;
        await act(async () => {
            fireEvent.click(screen.getByTestId('evidence-changed-refresh'));
        });
        await advance(0);
        expect(screen.getByTestId('evidence-changed-notice')).toHaveAttribute('data-recheck', 'paused');
        expect(scrollBy).toHaveBeenCalledWith({top: 21, left: 0, behavior: 'instant'});
        expect(scrollBy).toHaveBeenCalledWith({top: 19, left: 0, behavior: 'instant'});
    });
});
