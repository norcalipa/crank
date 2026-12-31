// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
// "Updated results available" against a server that really stores matches
// (issue #485, 485b). Nothing is stubbed: a generation is published behind
// the open page (the fixture's `settle`), the page's poller finds it, and the
// button applies it. Time is simulated with `page.clock` (installed before
// navigation) and visibility is driven from the test; no spec waits for a
// real interval. The fixture's throwaway account is armed before each test
// and always disarmed after it.
import {execFileSync} from 'child_process';

import {expect, Page, test} from '@playwright/test';

import {DJANGO_STORED_BASE_URL, djangoServerEnv} from './server-env';
import {
    countRankingsRequests,
    openRankings,
    orgTop,
    placeRankingsReader,
    POLL_INTERVAL_MS,
    raiseGamma,
    ReaderPosition,
    readingOrg,
    rankingsFixture,
    rowNames,
    rowTops,
    setTabVisibility,
} from './rankings-fixture';
import {E2E_PASSWORD, expectNoHorizontalOverflow, login, requireDjangoTier} from './support';

requireDjangoTier();

const USERNAME = 'e2e_refresh_user';
const INTERVAL_MS = 60_000;

function fixture(action: 'arm' | 'settle' | 'disarm'): void {
    execFileSync(
        'python3',
        ['manage.py', 'shell', '-c', "exec(open('e2e/django/match_refresh_fixture.py').read())"],
        {env: {...process.env, ...djangoServerEnv(), ACTION: action, E2E_PASSWORD}, stdio: 'pipe'},
    );
}

async function setVisibility(page: Page, state: 'visible' | 'hidden'): Promise<void> {
    await page.evaluate((next) => {
        (window as any).__visibility = next;
        document.dispatchEvent(new Event('visibilitychange'));
    }, state);
}

// Counts requests to the revision read; the status read must never be polled.
function countRequests(page: Page) {
    const seen = {revision: 0, revisionDone: 0, status: 0};
    page.on('request', (request) => {
        if (request.url().includes('/api/job-matches/revision/')) seen.revision += 1;
        if (request.url().includes('/api/job-matches/status/')) seen.status += 1;
    });
    page.on('requestfinished', (request) => {
        if (request.url().includes('/api/job-matches/revision/')) seen.revisionDone += 1;
    });
    return seen;
}

async function open(page: Page) {
    // Visibility is the test's to drive; the clock is installed before anything loads.
    await page.addInitScript(() => {
        (window as any).__visibility = 'visible';
        Object.defineProperty(document, 'visibilityState', {configurable: true, get: () => (window as any).__visibility});
    });
    await page.clock.install({time: new Date()});
    await page.goto(`${DJANGO_STORED_BASE_URL}/accounts/login/`);
    await page.locator('input[name="login"]').fill(USERNAME);
    await page.locator('input[name="password"]').fill(E2E_PASSWORD);
    await page.getByRole('button', {name: 'Sign In'}).click();
    await page.waitForURL((url) => url.pathname === '/');
    await page.goto(`${DJANGO_STORED_BASE_URL}/chat/`);
    await expect(page.getByTestId('assistant-panel')).toBeVisible();
    await expect(page.getByTestId('chat-loading')).toHaveCount(0);
    const back = page.locator('.assistant-panel--sheet [data-testid="assistant-close"]');
    if (await back.isVisible()) await back.click();
    await expect(page.getByTestId('ranked-job-matches')).toBeVisible();
}

// The generation each of the three reads of one load carries (in-page fetch:
// it shares the session cookie).
async function generations(page: Page) {
    return page.evaluate(async () => {
        const read = async (url: string) => (await fetch(url)).json();
        const [status, matches, ranked] = await Promise.all([
            read('/api/job-matches/status/'),
            read('/api/job-matches/?page=1&page_size=1'),
            read('/api/job-matches/ranked/?limit=10'),
        ]);
        return {
            status: status.result_generation as number | null,
            matches: matches.results?.[0]?.revision?.result_generation as number | null,
            ranked: ranked.job_matches?.[0]?.revision?.result_generation as number | null,
        };
    });
}

// The result card being read: the first one that starts in view, below the
// phone's sticky bar (the panel's own rule; a card mostly above the screen is
// only the fallback), and where it sits in the viewport. The notice and the stale box come and go above the list, so
// "nothing moved" is measured on the row, not on scrollY (scroll anchoring
// hides a push from scrollY in Chrome and does not exist in Safari).
async function readingRow(page: Page) {
    return page.evaluate(() => {
        // Job and company rows alike, as the panel holds either.
        const cards = Array.from(document.querySelectorAll<HTMLElement>('.job-match-card'));
        const bar = document.querySelector<HTMLElement>('.app-mobile-topbar');
        const visibleTop = bar ? Math.max(0, bar.getBoundingClientRect().bottom) : 0;
        const inView = cards.filter((c) => {
            const rect = c.getBoundingClientRect();
            return rect.bottom > 0 && rect.top < window.innerHeight;
        });
        const card = inView.find((c) => c.getBoundingClientRect().top >= visibleTop) ?? inView[0];
        return card ? {id: card.dataset.testid!, top: card.getBoundingClientRect().top} : null;
    });
}
const rowTop = (page: Page, id: string) =>
    page.evaluate((testid) => document.querySelector(`[data-testid="${testid}"]`)?.getBoundingClientRect().top ?? null, id);

type Position = 'heading-at-top' | 'mid-list';
async function placeReader(page: Page, position: Position) {
    await page.evaluate((where) => {
        const heading = document.getElementById('job-match-panel-title')!;
        const max = document.documentElement.scrollHeight - window.innerHeight;
        const top = where === 'heading-at-top'
            // 72 px: below the sticky top bar, so no control is scrolled into view by the test's own press.
            ? window.scrollY + heading.getBoundingClientRect().top - 72
            : Math.min(max, window.scrollY + heading.getBoundingClientRect().top + 220);
        window.scrollTo({top, left: 0, behavior: 'instant'});
    }, position);
}

const chip = (page: Page) =>
    page.getByTestId('ranked-job-matches').getByTestId('requirement-work_location.modes').first();

test.describe('Updated results available (stored results)', () => {
    test.beforeEach(() => fixture('arm'));
    test.afterEach(() => fixture('disarm'));

    for (const [width, height] of [[1280, 800], [375, 800]] as const) {
        test(`a generation published behind the page shows a notice, changes nothing, and Refresh results applies it at ${width}px`, async ({page}) => {
            await page.setViewportSize({width, height});
            const seen = countRequests(page);
            await open(page);
            const before = await generations(page);
            expect(before.status).not.toBeNull();
            expect(new Set([before.status, before.matches, before.ranked]).size).toBe(1);
            await expect(chip(page)).toHaveAttribute('data-evidence-state', 'missing');
            await page.evaluate(() => {
                (document.querySelector('[data-testid^="ranked-job-"]:not([data-testid="ranked-job-matches"])') as any).__marker = 'same-node';
            });
            await placeReader(page, 'heading-at-top');
            const reading = (await readingRow(page))!;
            expect(reading).not.toBeNull();
            const statusBefore = seen.status;

            fixture('settle');
            await page.clock.runFor(INTERVAL_MS + 1000);
            const notice = page.getByTestId('updated-results-notice');
            await expect(notice).toBeVisible();
            await expect(notice).toHaveAttribute('role', 'status');
            await expect(notice).toContainText('Updated results available.');
            expect(seen.revision).toBe(1);
            // Nothing else moved: the row being read is where it was (the
            // notice's arrival is held), same node, old content, no status read.
            expect(Math.abs((await rowTop(page, reading.id))! - reading.top)).toBeLessThanOrEqual(2);
            expect(await page.evaluate(() =>
                (document.querySelector('[data-testid^="ranked-job-"]:not([data-testid="ranked-job-matches"])') as any).__marker)).toBe('same-node');
            await expect(chip(page)).toHaveAttribute('data-evidence-state', 'missing');
            expect(seen.status).toBe(statusBefore);
            const button = notice.getByRole('button', {name: 'Refresh results'});
            expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
            await expectNoHorizontalOverflow(page);

            await button.focus();
            await page.keyboard.press('Enter');
            await expect(notice).toHaveCount(0);
            await expect.poll(async () => Math.abs((await rowTop(page, reading.id))! - reading.top)).toBeLessThanOrEqual(2);
            await expect(chip(page)).toHaveAttribute('data-evidence-state', 'sourced');
            await expect(page.getByRole('heading', {name: 'Your Job Matches'})).toBeFocused();
            const after = await generations(page);
            expect(after.status).toBeGreaterThan(before.status!);
            expect(new Set([after.status, after.matches, after.ranked]).size).toBe(1);
            expect(await page.evaluate(() =>
                (document.querySelector('[data-testid^="ranked-job-"]:not([data-testid="ranked-job-matches"])') as any).__marker)).toBe('same-node');
            await expectNoHorizontalOverflow(page);
        });
    }

    for (const [width, height] of [[1280, 800], [375, 800]] as const) {
        for (const anchoring of ['on', 'off'] as const) {
            for (const position of ['heading-at-top', 'mid-list'] as const) {
                test(`the row being read does not move when the notice arrives or is applied: ${position}, scroll anchoring ${anchoring}, ${width}px`, async ({page}) => {
                    await page.setViewportSize({width, height});
                    await open(page);
                    if (anchoring === 'off') {
                        // Safari has no scroll anchoring: stand in for it.
                        await page.addStyleTag({content: '*, *::before, *::after { overflow-anchor: none !important; }'});
                    }
                    await placeReader(page, position);
                    const reading = (await readingRow(page))!;
                    expect(reading).not.toBeNull();

                    fixture('settle');
                    await page.clock.runFor(INTERVAL_MS + 1000);
                    const notice = page.getByTestId('updated-results-notice');
                    await expect(notice).toBeVisible();
                    expect(Math.abs((await rowTop(page, reading.id))! - reading.top)).toBeLessThanOrEqual(2);

                    // Pressed from off screen (browse-mode activation): the page does not jump to the heading.
                    await notice.getByRole('button', {name: 'Refresh results'}).dispatchEvent('click');
                    await expect(notice).toHaveCount(0);
                    await expect.poll(async () => Math.abs((await rowTop(page, reading.id))! - reading.top)).toBeLessThanOrEqual(2);
                    await expectNoHorizontalOverflow(page);
                });
            }
        }

        test(`the header refresh with the notice up holds the row, and the evidence box offers no second refresh, ${width}px`, async ({page}) => {
            await page.setViewportSize({width, height});
            await open(page);
            await placeReader(page, 'heading-at-top');
            const reading = (await readingRow(page))!;
            fixture('settle');
            await page.clock.runFor(INTERVAL_MS + 1000);
            await expect(page.getByTestId('updated-results-notice')).toBeVisible();
            expect(Math.abs((await rowTop(page, reading.id))! - reading.top)).toBeLessThanOrEqual(2);
            // One message, one button: "Refresh matches" waits until the newer results are in.
            await expect(page.getByTestId('evidence-changed-notice')).toBeVisible();
            await expect(page.getByTestId('evidence-changed-refresh')).toHaveCount(0);
            await expect(page.getByTestId('stale-notice')).toHaveCount(0);
            // dispatchEvent: a real press would scroll the control into view first, which moves the row on its own.
            await page.getByTestId('job-match-refresh').dispatchEvent('click');
            await expect(page.getByTestId('updated-results-notice')).toHaveCount(0);
            await expect.poll(async () => Math.abs((await rowTop(page, reading.id))! - reading.top)).toBeLessThanOrEqual(2);
        });
    }

    test('a refresh that cannot be applied says so in the notice and keeps the old set', async ({page}) => {
        await open(page);
        fixture('settle');
        await page.clock.runFor(INTERVAL_MS + 1000);
        const notice = page.getByTestId('updated-results-notice');
        await expect(notice).toBeVisible();
        // The three reads of the press disagree: the status read reports another generation.
        // In the page (the server's host name only resolves in the browser).
        await page.evaluate(() => {
            const original = window.fetch.bind(window);
            (window as any).__realFetch = original;
            window.fetch = async (input, init) => {
                const response = await original(input, init);
                const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
                if (!url.includes('/api/job-matches/status/')) return response;
                const body = await response.clone().json();
                return new Response(JSON.stringify({...body, result_generation: (body.result_generation ?? 0) + 7}),
                    {status: 200, headers: {'Content-Type': 'application/json'}});
            };
        });
        await notice.getByRole('button', {name: 'Refresh results'}).click();
        await expect(page.getByTestId('notice-folded')).toContainText('Still showing the results you had');
        // Announced once: by the notice's own live region, not by the panel's announcer as well.
        await expect(page.getByTestId('read-announcement')).not.toContainText('weren’t ready');
        await expect(notice).toHaveAttribute('role', 'status');
        await expect(notice).toBeVisible();
        await expect(notice.getByRole('button', {name: 'Refresh results'})).not.toHaveAttribute('aria-disabled', 'true');
        await expect(chip(page)).toHaveAttribute('data-evidence-state', 'missing');
        await page.evaluate(() => { window.fetch = (window as any).__realFetch; });
        await notice.getByRole('button', {name: 'Refresh results'}).click();
        await expect(notice).toHaveCount(0);
        await expect(chip(page)).toHaveAttribute('data-evidence-state', 'sourced');
    });

    for (const [width, height] of [[1280, 800], [375, 667]] as const) {
        test(`the kept sentence and every later press hold the row at ${width}px`, async ({page}) => {
            await page.setViewportSize({width, height});
            await open(page);
            fixture('settle');
            await page.clock.runFor(INTERVAL_MS + 1000);
            const notice = page.getByTestId('updated-results-notice');
            await expect(notice).toBeVisible();
            await placeReader(page, 'heading-at-top');
            const reading = (await readingRow(page))!;
            await page.evaluate(() => {
                const original = window.fetch.bind(window);
                (window as any).__realFetch = original;
                window.fetch = async (input, init) => {
                    const response = await original(input, init);
                    const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
                    if (!url.includes('/api/job-matches/status/')) return response;
                    const body = await response.clone().json();
                    return new Response(JSON.stringify({...body, result_generation: (body.result_generation ?? 0) + 7}),
                        {status: 200, headers: {'Content-Type': 'application/json'}});
                };
            });
            const held = () => expect.poll(async () => Math.abs((await rowTop(page, reading.id))! - reading.top)).toBeLessThanOrEqual(2);
            // dispatchEvent: a real press would scroll the control into view first.
            await notice.getByRole('button', {name: 'Refresh results'}).dispatchEvent('click');
            await expect(page.getByTestId('notice-folded')).toContainText('Still showing the results you had');
            await held();
            // The next press takes the sentence away and brings it back: the row stays put through both.
            await notice.getByRole('button', {name: 'Refresh results'}).dispatchEvent('click');
            await held();
            await expect(page.getByTestId('notice-folded')).toContainText('Still showing the results you had');
            await held();
            // The reason is read before the button.
            expect(await page.evaluate(() => {
                const folded = document.querySelector('[data-testid="notice-folded"]')!;
                const button = document.querySelector('[data-testid="updated-results-refresh"]')!;
                return !!(folded.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING);
            })).toBe(true);
            await page.evaluate(() => { window.fetch = (window as any).__realFetch; });
            await notice.getByRole('button', {name: 'Refresh results'}).dispatchEvent('click');
            await expect(notice).toHaveCount(0);
            // The notice and the stale box both leave. On a phone they can be taller than what is left
            // to scroll above the row: the page then stops at its top and the row moves up by the rest.
            // However far it moves, the row being read stays clear of the sticky top bar.
            await expect.poll(async () => {
                const top = (await rowTop(page, reading.id))!;
                const moved = top - reading.top;
                const barBottom = await page.evaluate(() => Math.max(0,
                    document.querySelector('.app-mobile-topbar')?.getBoundingClientRect().bottom ?? 0));
                return top >= barBottom
                    && (Math.abs(moved) <= 2 || (moved < 0 && await page.evaluate(() => window.scrollY) === 0));
            }).toBe(true);
        });
    }

    test('a hidden tab sends no revision request; the return sends one', async ({page}) => {
        const seen = countRequests(page);
        await open(page);
        await setVisibility(page, 'hidden');
        await page.clock.runFor(10 * 60_000);
        expect(seen.revision).toBe(0);
        await setVisibility(page, 'visible');
        await expect.poll(() => seen.revision).toBe(1);
        // Visible again: at most one a minute.
        await page.clock.runFor(10 * 60_000);
        expect(seen.revision).toBeLessThanOrEqual(11);
    });

    test('found on the first check after a return, at the top with nothing focused, it is applied without asking', async ({page}) => {
        await open(page);
        await expect(chip(page)).toHaveAttribute('data-evidence-state', 'missing');
        await page.evaluate(() => {
            window.scrollTo({top: 0, left: 0, behavior: 'instant'});
            (document.activeElement as HTMLElement | null)?.blur();
        });
        await setVisibility(page, 'hidden');
        await page.clock.runFor(5 * 60_000);
        fixture('settle');
        await setVisibility(page, 'visible');
        await expect(chip(page)).toHaveAttribute('data-evidence-state', 'sourced');
        await expect(page.getByTestId('updated-results-notice')).toHaveCount(0);
        // The list changed under a reader who was away: it says so until they act.
        await expect(page.getByTestId('results-updated-badge')).toBeVisible();
        await expect(page.getByTestId('read-announcement')).toHaveText('Showing updated results.');
        await page.mouse.wheel(0, 40);
        await expect(page.getByTestId('results-updated-badge')).toHaveCount(0);
    });

    test('typing in the composer does not clear the mark of an idle auto-apply', async ({page}) => {
        await page.setViewportSize({width: 1280, height: 800});
        await open(page);
        await expect(chip(page)).toHaveAttribute('data-evidence-state', 'missing');
        await page.evaluate(() => window.scrollTo({top: 0, left: 0, behavior: 'instant'}));
        const composer = page.getByTestId('assistant-composer');
        await composer.focus();
        await composer.pressSequentially('which of these');
        await setVisibility(page, 'hidden');
        await page.clock.runFor(5 * 60_000);
        fixture('settle');
        await setVisibility(page, 'visible');
        await expect(chip(page)).toHaveAttribute('data-evidence-state', 'sourced');
        await expect(page.getByTestId('results-updated-badge')).toBeVisible();
        // The reader goes on typing: that is not about the list.
        await composer.pressSequentially(' is best');
        await expect(composer).toHaveValue('which of these is best');
        await expect(page.getByTestId('results-updated-badge')).toBeVisible();
        await page.mouse.wheel(0, 40);
        await expect(page.getByTestId('results-updated-badge')).toHaveCount(0);
    });

    test('a reader who keeps switching tabs sends at most one early check per interval (AC 9 as amended 2026-10-17)', async ({page}) => {
        const seen = countRequests(page);
        await open(page);
        const start = seen.revision;
        // Away 1 s, back 10 s, for 10 simulated minutes.
        for (let elapsed = 0; elapsed < 10 * 60_000; elapsed += 11_000) {
            await setVisibility(page, 'hidden');
            await page.clock.runFor(1_000);
            await setVisibility(page, 'visible');
            await page.clock.runFor(10_000);
            // Let the answer land (the clock is simulated, the network is not):
            // a request still out would hide the rate the poller allows.
            await expect.poll(() => seen.revisionDone).toBe(seen.revision);
        }
        // One timer check and at most one early check per 60 s interval.
        expect(seen.revision - start).toBeLessThanOrEqual(20);
    });

    // The mark wraps the timestamp line on phones: it must be painted, and its
    // box must stay when it goes, or the first tap lands on the row below.
    test.describe('on phones', () => {
        test.use({hasTouch: true});
        for (const [width, height] of [[375, 667], [390, 844]] as const) {
            test(`the idle auto-apply's mark is seen and the first tap on a job title opens the listing at ${width}x${height}`, async ({page}) => {
                await page.setViewportSize({width, height});
                await open(page);
                await page.evaluate(() => {
                    window.scrollTo({top: 0, left: 0, behavior: 'instant'});
                    (document.activeElement as HTMLElement | null)?.blur();
                });
                await setVisibility(page, 'hidden');
                await page.clock.runFor(5 * 60_000);
                fixture('settle');
                await setVisibility(page, 'visible');
                await expect(chip(page)).toHaveAttribute('data-evidence-state', 'sourced');
                // Still there after the panel's own hold has scrolled the page.
                await expect(page.getByTestId('results-updated-badge')).toBeVisible();
                const title = page.getByTestId('ranked-job-matches').locator('a[target="_blank"]').first();
                // Scrolled into reach only when it is not already (a scroll event is the old clearing path:
                // the first input must be the tap). Centred, not under the sticky top bar.
                const reach = (await title.boundingBox())!;
                if (reach.y < 60 || reach.y + reach.height > height - 60) {
                    await title.evaluate((el) => el.scrollIntoView({block: 'center', behavior: 'instant'}));
                }
                // The tap is the reader's first input: the mark leaves, its box does not.
                const before = (await title.boundingBox())!;
                const popup = page.waitForEvent('popup', {timeout: 5000});
                await page.touchscreen.tap(before.x + before.width / 2, before.y + before.height / 2);
                await popup;
                await expect(page.getByTestId('results-updated-badge')).toHaveCount(0);
                expect(Math.abs((await title.boundingBox())!.y - before.y)).toBeLessThanOrEqual(1);
            });
        }
    });

    test('after a return, with focus inside the panel, only the notice appears', async ({page}) => {
        await open(page);
        // The evidence notice has its own refresh button, so the header's is
        // hidden here (issue #619): focus a listing link instead.
        const inside = page.getByTestId('ranked-job-matches').locator('a[target="_blank"]').first();
        await inside.focus();
        await expect(inside).toBeFocused();
        await setVisibility(page, 'hidden');
        await page.clock.runFor(5 * 60_000);
        fixture('settle');
        await setVisibility(page, 'visible');
        await expect(page.getByTestId('updated-results-notice')).toBeVisible();
        await expect(chip(page)).toHaveAttribute('data-evidence-state', 'missing');
    });

    test('a quick return does not make the next scheduled check an idle apply, even with the reader typing', async ({page}) => {
        const seen = countRequests(page);
        await open(page);
        await page.clock.runFor(INTERVAL_MS + 1000);
        expect(seen.revision).toBe(1);
        await page.evaluate(() => {
            window.scrollTo({top: 0, left: 0, behavior: 'instant'});
            (document.activeElement as HTMLElement | null)?.blur();
        });
        // Away for 5 s: the return waits for the scheduled check.
        await page.clock.runFor(2000);
        await setVisibility(page, 'hidden');
        await page.clock.runFor(5000);
        await setVisibility(page, 'visible');
        await page.clock.runFor(100);
        expect(seen.revision).toBe(1);
        const composer = page.getByTestId('assistant-composer');
        await composer.fill('half a sentence');
        fixture('settle');
        await page.clock.runFor(INTERVAL_MS);
        await expect(page.getByTestId('updated-results-notice')).toBeVisible();
        await expect(chip(page)).toHaveAttribute('data-evidence-state', 'missing');
        await expect(page.getByTestId('results-updated-badge')).toHaveCount(0);
        await expect(composer).toBeFocused();
        await expect(composer).toHaveValue('half a sentence');
    });

    test('a draft in the composer survives the notice and Refresh results', async ({page}) => {
        await open(page);
        const composer = page.getByTestId('assistant-composer');
        await composer.fill('a half-written question');
        fixture('settle');
        await page.clock.runFor(INTERVAL_MS + 1000);
        const notice = page.getByTestId('updated-results-notice');
        await expect(notice).toBeVisible();
        await expect(composer).toHaveValue('a half-written question');
        await notice.getByRole('button', {name: 'Refresh results'}).click();
        await expect(notice).toHaveCount(0);
        await expect(composer).toHaveValue('a half-written question');
    });
});

// The company rankings against the main server (issue #485c). A score is
// raised through the real write path behind the open page; the page's poller
// finds it within one simulated interval, offers it, and changes nothing until
// the reader presses Refresh results (or the idle rule applies it).
const SEEDED_ORDER = ['E2E Alpha Corp', 'E2E Beta Labs', 'E2E Gamma Works'];
const RAISED_ORDER = ['E2E Gamma Works', 'E2E Alpha Corp', 'E2E Beta Labs'];

test.describe('Updated rankings available (company rankings)', () => {
    test.afterEach(() => {
        rankingsFixture('unpad');
        rankingsFixture('restore');
    });

    const notice = (page: Page) => page.getByTestId('rankings-updated-notice');
    const firstThree = async (page: Page) => (await rowNames(page)).slice(0, 3);

    // The count line stays inside its toolbar, by text extents (Range rects; a
    // box can be narrower than its text): nothing past .rankings-toolbar-count
    // (+1px), no two of the count, the coverage and the loading words overlap,
    // and the coverage is a whole "N of M" on one line or gone. (An inline box's
    // clientWidth is 0, so scrollWidth <= clientWidth says nothing about it.)
    const expectCountContained = async (page: Page) => {
        const edges = await page.evaluate(() => {
            const boxesOf = (range: Range) => Array.from(range.getClientRects()).filter((r) => r.width > 0);
            const extent = (boxes: DOMRect[]) => boxes.length ? {
                left: Math.min(...boxes.map((r) => r.left)), right: Math.max(...boxes.map((r) => r.right)),
                top: Math.min(...boxes.map((r) => r.top)), bottom: Math.max(...boxes.map((r) => r.bottom)),
            } : null;
            const contents = (el: Element | null) => {
                if (!el || getComputedStyle(el).display === 'none') return null;
                const range = document.createRange();
                range.selectNodeContents(el);
                return extent(boxesOf(range));
            };
            const countEl = document.querySelector('.organization-results-count')!;
            const own = document.createRange();
            const text = Array.from(countEl.childNodes).find((n) => n.nodeType === 3)!;
            own.selectNodeContents(text);
            const toolbar = document.querySelector('.rankings-toolbar-count')!.getBoundingClientRect();
            const coverage = document.querySelector('.organization-common-coverage');
            const value = coverage?.querySelector('.organization-common-coverage-value') as HTMLElement | null;
            const shown = !!coverage && getComputedStyle(coverage).display !== 'none';
            const items = {count: extent(boxesOf(own)), coverage: contents(coverage), loading: contents(document.querySelector('.choices-status-text'))};
            const present = Object.entries(items).filter(([, r]) => r) as Array<[string, {left: number; right: number; top: number; bottom: number}]>;
            const overlap = present.flatMap(([n1, a], i) => present.slice(i + 1)
                .filter(([, b]) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > .5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > .5)
                .map(([n2]) => `${n1}/${n2}`));
            return {
                toolbarLeft: toolbar.left, toolbarRight: toolbar.right, extents: present.map(([name, r]) => ({name, left: r.left, right: r.right})), overlap,
                shown, valueText: shown ? value?.textContent ?? null : null,
                valueLines: shown && value ? value.getClientRects().length : null,
            };
        });
        for (const item of edges.extents) {
            expect(item.right, `${item.name} right edge`).toBeLessThanOrEqual(edges.toolbarRight + 1);
            expect(item.left, `${item.name} left edge`).toBeGreaterThanOrEqual(edges.toolbarLeft - 1);
        }
        expect(edges.overlap).toEqual([]);
        if (edges.shown) {
            expect(edges.valueText).toMatch(/^\d+ of \d+$/);
            expect(edges.valueLines).toBe(1);
        }
    };

    // The count line keeps one height while the labels load: a font wider than
    // the runner's (letter-spacing stands in) must not wrap "most rated on" onto
    // a second line when the labels land after the reader's row was held.
    for (const position of ['top', 'mid-list'] as ReaderPosition[]) {
        test(`the row being read does not move when the labels land after the notice, wide text: ${position}, 375px`, async ({page}) => {
            await page.setViewportSize({width: 375, height: 667});
            rankingsFixture('pad');
            let release: () => void = () => {};
            const gate = new Promise<void>((resolve) => { release = resolve; });
            await page.route(/\/api\/(funding-round|rto-policy)-choices\//, async (route) => {
                await gate;
                await route.continue();
            });
            await openRankings(page);
            await page.addStyleTag({content: '.rankings-toolbar-count-text { letter-spacing: .7px; }'});
            await placeRankingsReader(page, position);
            const reading = (await readingOrg(page))!;
            const count = page.locator('.rankings-toolbar-count-text');
            const lineHeight = (await count.boundingBox())!.height;
            await expectCountContained(page);
            raiseGamma();
            await page.clock.runFor(POLL_INTERVAL_MS + 1000);
            await expect(notice(page)).toBeVisible();
            await expect.poll(async () => Math.abs((await orgTop(page, reading.id))! - reading.top)).toBeLessThanOrEqual(2);
            release();
            await expect(page.getByTestId('choices-status-loading')).toHaveCount(0);
            expect(Math.abs((await count.boundingBox())!.height - lineHeight)).toBeLessThanOrEqual(1);
            await expectCountContained(page);
            await expect.poll(async () => Math.abs((await orgTop(page, reading.id))! - reading.top)).toBeLessThanOrEqual(2);
        });
    }

    // Production-like count line: 43 companies, every one rated on "10 of 10"
    // (the page's embedded data is rewritten; the seeded rows carry fewer
    // dimensions), at the widths where the line shares the toolbar with nothing
    // else, in a wide-text font, on both pages, with the labels loading and loaded.
    for (const width of [360, 375, 575]) {
        for (const pageNumber of [1, 2]) {
            test(`the count line stays inside the toolbar with "10 of 10", 43 companies, page ${pageNumber}, wide text, ${width}px`, async ({page}) => {
                await page.setViewportSize({width, height: 800});
                rankingsFixture('pad', {COUNT: '39'});
                // The page parses its embedded company data with JSON.parse; the rows
                // are rewritten there (route.fetch cannot reach local.crank.fyi, which
                // only the browser's host-resolver rule maps).
                await page.addInitScript(() => {
                    const parse = JSON.parse;
                    JSON.parse = function (text: string, reviver?: (key: string, value: any) => any) {
                        const value = parse(text, reviver);
                        if (Array.isArray(value) && value.length > 0 && value[0] && 'rating_dimensions_total' in value[0]) {
                            for (const org of value) { org.rating_dimensions_total = 10; org.rating_dimensions_covered = 10; }
                        }
                        return value;
                    };
                });
                let release: () => void = () => {};
                const gate = new Promise<void>((resolve) => { release = resolve; });
                await page.route(/\/api\/(funding-round|rto-policy)-choices\//, async (route) => {
                    await gate;
                    await route.continue();
                });
                await openRankings(page);
                await page.addStyleTag({content: '.rankings-toolbar-count-text { letter-spacing: .7px; }'});
                if (pageNumber === 2) {
                    await page.locator('.rankings-pager-bottom').getByRole('link', {name: 'Next page'}).click();
                }
                await expect(page.locator('.organization-results-count')).toContainText(pageNumber === 1 ? 'Showing 1–15 of 43 companies' : 'Showing 16–30 of 43 companies');
                const loadingHeight = (await page.locator('.rankings-toolbar-count-text').boundingBox())!.height;
                await expectCountContained(page);
                release();
                await expect(page.getByTestId('choices-status-loading')).toHaveCount(0);
                await expect(page.getByTestId('organization-common-coverage')).toBeAttached();
                expect(Math.abs((await page.locator('.rankings-toolbar-count-text').boundingBox())!.height - loadingHeight)).toBeLessThanOrEqual(1);
                await expectCountContained(page);
            });
        }
    }

    for (const [width, height] of [[1280, 800], [375, 800]] as const) {
        test(`a score raised behind the page shows a notice, changes nothing, and Refresh results applies it at ${width}px`, async ({page}) => {
            await page.setViewportSize({width, height});
            const seen = countRankingsRequests(page);
            await openRankings(page);
            expect(await firstThree(page)).toEqual(SEEDED_ORDER);
            await expect(page.getByText('Showing 1–4 of 4 companies')).toBeVisible();

            raiseGamma();
            await page.clock.runFor(POLL_INTERVAL_MS + 1000);
            await expect(notice(page)).toBeVisible();
            await expect(notice(page)).toContainText('Updated results available.');
            expect(seen.revision).toBe(1);
            expect(seen.list).toBe(0);
            // Nothing else changed: same order, same count, one polite region.
            expect(await firstThree(page)).toEqual(SEEDED_ORDER);
            await expect(page.getByText('Showing 1–4 of 4 companies')).toBeVisible();
            await expect(page.getByTestId('rankings-announcement')).toHaveText('Updated results available.');
            expect(await page.locator('[aria-live="polite"]:has([data-testid="rankings-announcement"])').count()).toBe(1);
            const button = notice(page).getByRole('button', {name: 'Refresh results'});
            expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
            await expectNoHorizontalOverflow(page);

            await button.focus();
            await page.keyboard.press('Enter');
            await expect(notice(page)).toHaveCount(0);
            expect(seen.list).toBe(1);
            await expect.poll(() => firstThree(page)).toEqual(RAISED_ORDER);
            // Focus goes to the row that was held, or to the heading when none was; either way it is on screen.
            await expect.poll(() => page.evaluate(() => {
                const active = document.activeElement as HTMLElement | null;
                const rect = active?.getBoundingClientRect();
                const held = !!active && (active.id === 'rankings-heading' || active.hasAttribute('data-organization-id'));
                return held && rect!.height > 0 && rect!.bottom > 0 && rect!.top < window.innerHeight;
            })).toBe(true);
            await expect(page.getByTestId('rankings-announcement')).toHaveText('Showing updated rankings.');
            await expectNoHorizontalOverflow(page);
            // The page a reader would reload to shows the same order.
            await page.reload();
            expect(await firstThree(page)).toEqual(RAISED_ORDER);
        });
    }

    test('a signed-in reader gets the same notice, and the same endpoints answer', async ({page}) => {
        await login(page);
        const seen = countRankingsRequests(page);
        await openRankings(page);
        raiseGamma();
        await page.clock.runFor(POLL_INTERVAL_MS + 1000);
        await expect(notice(page)).toBeVisible();
        expect(seen.revision).toBe(1);
        await notice(page).getByRole('button', {name: 'Refresh results'}).click();
        await expect.poll(() => firstThree(page)).toEqual(RAISED_ORDER);
        // The in-page answers carry no account and are never stored.
        const answer = await page.evaluate(async () => {
            const id = document.getElementById('organization-list-config')!.dataset.currentAlgorithmId;
            const res = await fetch(`/api/rankings/${id}/revision/`);
            return {status: res.status, cache: res.headers.get('cache-control'), body: await res.json()};
        });
        expect(answer.status).toBe(200);
        expect(answer.cache).toContain('no-store');
        expect(Object.keys(answer.body).sort()).toEqual(['poll_after_seconds', 'revision']);
    });

    for (const [width, height] of [[1280, 800], [375, 667]] as const) {
        for (const anchoring of ['on', 'off'] as const) {
            for (const position of ['top', 'heading-at-top', 'mid-list'] as ReaderPosition[]) {
                test(`the row being read does not move when the notice arrives or is applied: ${position}, scroll anchoring ${anchoring}, ${width}px`, async ({page}) => {
                    await page.setViewportSize({width, height});
                    // Sixteen rows: a page long enough to scroll to mid-list and to lose a
                    // notice's height without the document running out below the reader.
                    rankingsFixture('pad');
                    await openRankings(page);
                    if (anchoring === 'off') {
                        // Safari has no scroll anchoring: stand in for it.
                        await page.addStyleTag({content: '*, *::before, *::after { overflow-anchor: none !important; }'});
                    }
                    await placeRankingsReader(page, position);
                    const reading = (await readingOrg(page))!;
                    expect(reading).not.toBeNull();
                    // A row that starts under the phone's Assistant button is not being read:
                    // nothing is held for it, and the page must not move for it either.
                    const underDock = await page.evaluate((top) => {
                        const dock = document.querySelector<HTMLElement>('.assistant-dock');
                        const rect = dock?.getBoundingClientRect();
                        return !!rect && rect.height > 0 && top >= rect.top - 48;
                    }, reading.top);
                    const scrolled = await page.evaluate(() => window.scrollY);

                    raiseGamma();
                    await page.clock.runFor(POLL_INTERVAL_MS + 1000);
                    await expect(notice(page)).toBeVisible();
                    if (underDock) {
                        expect(await page.evaluate(() => window.scrollY)).toBe(scrolled);
                    } else {
                        await expect.poll(async () => Math.abs((await orgTop(page, reading.id))! - reading.top)).toBeLessThanOrEqual(2);
                    }

                    // Pressed from off screen (browse-mode activation): the page does not jump to the heading.
                    const before = await rowTops(page);
                    await notice(page).getByRole('button', {name: 'Refresh results'}).dispatchEvent('click');
                    await expect(notice(page)).toHaveCount(0);
                    await expect.poll(() => firstThree(page)).toEqual(RAISED_ORDER);
                    // The row held is a row that kept its place in the list, not the first row in
                    // view (which moved up the list): it is the one that has focus, and it stays put.
                    const held = await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset?.organizationId ?? null);
                    if (held) {
                        await expect.poll(async () => Math.abs((await rowTops(page))[held] - before[held])).toBeLessThanOrEqual(2);
                    } else {
                        // Nothing was in view to hold: the heading has focus, on screen.
                        await expect(page.locator('#rankings-heading')).toBeFocused();
                        expect(await page.evaluate(() => {
                            const rect = document.getElementById('rankings-heading')!.getBoundingClientRect();
                            return rect.bottom > 0 && rect.top < window.innerHeight;
                        })).toBe(true);
                    }
                    await expectNoHorizontalOverflow(page);
                });
            }
        }
    }

    for (const [width, height] of [[1280, 800], [375, 667]] as const) {
        test(`the company at the top of the screen falling down the list is not followed: the rows around it stay put at ${width}px`, async ({page}) => {
            await page.setViewportSize({width, height});
            rankingsFixture('pad');
            await openRankings(page);
            const alphaId = await page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('[data-organization-id]'))
                .find((row) => row.getBoundingClientRect().height > 0 && /E2E Alpha Corp/.test(row.textContent ?? ''))!.dataset.organizationId!);
            // Read the list as a reader does: with the first rows filling the screen, not
            // with one card peeking above the phone's Assistant button (the compact rows
            // of issue #617 leave the first screen to the header on a phone).
            await page.evaluate(() => {
                const first = document.querySelector<HTMLElement>('article.organization-row')!;
                window.scrollTo({top: window.scrollY + first.getBoundingClientRect().top - 100, behavior: 'instant' as ScrollBehavior});
            });
            // Alpha, rank 1, falls below the other seeded companies (the padding rows score lower
            // but the fall must stay on page 1).
            rankingsFixture('set', {ORG: 'E2E Alpha Corp', VALUE: '2.0'});
            await page.clock.runFor(POLL_INTERVAL_MS + 1000);
            await expect(notice(page)).toBeVisible();
            const before = await rowTops(page);
            const scrolledBefore = await page.evaluate(() => window.scrollY);
            await notice(page).getByRole('button', {name: 'Refresh results'}).dispatchEvent('click');
            await expect(notice(page)).toHaveCount(0);
            await expect.poll(async () => (await rowNames(page))[0]).not.toBe('E2E Alpha Corp');
            // The page never carries the reader down the list after the company that fell.
            expect(await page.evaluate(() => window.scrollY)).toBeLessThanOrEqual(scrolledBefore);
            expect(await rowNames(page)).toContain('E2E Alpha Corp');
            const held = await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset?.organizationId ?? null);
            // The held row is a neighbour that moved one place, never the company that jumped.
            expect(held).not.toBe(alphaId);
            if (held) {
                // The row holds still, unless the page is already at its top and cannot scroll further up.
                await expect.poll(async () => (await page.evaluate(() => window.scrollY)) === 0
                    || Math.abs((await rowTops(page))[held] - before[held]) <= 2).toBe(true);
            }
        });
    }

    test('a hidden tab sends nothing, and a return finds the change', async ({page}) => {
        const seen = countRankingsRequests(page);
        // Sixteen compact rows: the page is long enough to scroll away from the top.
        rankingsFixture('pad');
        await openRankings(page);
        await setTabVisibility(page, 'hidden');
        await page.clock.runFor(10 * 60_000);
        expect(seen.revision).toBe(0);
        raiseGamma();
        await page.evaluate(() => {
            window.scrollTo({top: 200, left: 0, behavior: 'instant'});
        });
        await setTabVisibility(page, 'visible');
        await expect(notice(page)).toBeVisible();
        expect(seen.revision).toBe(1);
        // Scrolled, so the idle rule does not apply it.
        expect(await firstThree(page)).toEqual(SEEDED_ORDER);
    });

    test('over 10 simulated visible minutes the page sends at most 10 polls', async ({page}) => {
        const seen = countRankingsRequests(page);
        await openRankings(page);
        // Each answer arms the next ask, so the minutes are stepped, not jumped.
        for (let minute = 1; minute <= 10; minute += 1) {
            await page.clock.runFor(POLL_INTERVAL_MS);
            await expect.poll(() => seen.revisionDone).toBe(minute);
        }
        expect(seen.revision).toBeLessThanOrEqual(10);
        await expect(notice(page)).toHaveCount(0);
    });

    for (const [width, height] of [[1280, 800], [375, 667]] as const) {
        test(`a list shorter than the screen keeps its row still when the notice arrives and when it goes at ${width}px`, async ({page}) => {
            await page.setViewportSize({width, height});
            await openRankings(page, '/?search=Gamma');
            expect(await rowNames(page)).toEqual(['E2E Gamma Works']);
            const reading = (await readingOrg(page))!;
            expect(reading).not.toBeNull();
            // A card that shows less than a line above the phone's Assistant button is not being read.
            const sliver = await page.evaluate((top) => {
                const rect = document.querySelector<HTMLElement>('.assistant-dock')?.getBoundingClientRect();
                return !!rect && rect.height > 0 && top >= rect.top - 48;
            }, reading.top);
            const scrolled = await page.evaluate(() => window.scrollY);
            raiseGamma();
            await page.clock.runFor(POLL_INTERVAL_MS + 1000);
            await expect(notice(page)).toBeVisible();
            if (sliver) {
                expect(await page.evaluate(() => window.scrollY)).toBe(scrolled);
            } else {
                await expect.poll(async () => Math.abs((await orgTop(page, reading.id))! - reading.top)).toBeLessThanOrEqual(2);
            }
            await notice(page).getByRole('button', {name: 'Refresh results'}).dispatchEvent('click');
            await expect(notice(page)).toHaveCount(0);
            if (!sliver) {
                await expect.poll(async () => Math.abs((await orgTop(page, reading.id))! - reading.top)).toBeLessThanOrEqual(2);
            }
            await expectNoHorizontalOverflow(page);
        });
    }

    test('idle at the top after a return: the rows are swapped without a press and an "Updated" mark follows the reader\u2019s input', async ({page}) => {
        await openRankings(page);
        await page.evaluate(() => {
            window.scrollTo({top: 0, left: 0, behavior: 'instant'});
            (document.activeElement as HTMLElement | null)?.blur();
        });
        await setTabVisibility(page, 'hidden');
        await page.clock.runFor(5 * 60_000);
        raiseGamma();
        await setTabVisibility(page, 'visible');
        await expect.poll(() => firstThree(page)).toEqual(RAISED_ORDER);
        // The page stays at the top: the heading is where it was.
        expect(await page.evaluate(() => window.scrollY)).toBe(0);
        await expect(notice(page)).toHaveCount(0);
        await expect(page.getByTestId('rankings-updated-badge')).toBeVisible();
        const count = (await page.locator('.organization-results-count').boundingBox())!;
        await page.mouse.wheel(0, 40);
        await expect(page.getByTestId('rankings-updated-badge')).toHaveCount(0);
        // Its box stays, so the count line does not reflow.
        expect(Math.abs((await page.locator('.organization-results-count').boundingBox())!.height - count.height)).toBeLessThanOrEqual(1);
    });

    // Away, then back at the top with nothing focused: the first check finds the change.
    const returnIdle = async (page: Page) => {
        await page.evaluate(() => {
            window.scrollTo({top: 0, left: 0, behavior: 'instant'});
            (document.activeElement as HTMLElement | null)?.blur();
        });
        await setTabVisibility(page, 'hidden');
        await page.clock.runFor(5 * 60_000);
        raiseGamma();
    };

    // A three-digit total (4 seeded + 122 padding = 126 organizations) is what made the
    // count long enough to meet the mark; the short 16-row list fits on the old CSS as well.
    for (const [width, height] of [[320, 640], [375, 667], [412, 915]] as const) {
        for (const [path, count] of [
            ['/', 'Showing 1–15 of 126 companies'],
            ['/?page=8', 'Showing 106–120 of 126 companies'],
        ] as const) {
            test(`the "Updated" mark sits under a long count on a phone without moving the toolbar at ${width}px, ${count}`, async ({page}) => {
                await page.setViewportSize({width, height});
                rankingsFixture('pad', {COUNT: '122'});
                await openRankings(page, path);
                await expect(page.getByText(count)).toBeVisible();
                // The labels have loaded: the status line is empty, so the mark takes the reserved line.
                await expect(page.locator('.rankings-toolbar-count .choices-status-slot')).toBeEmpty();
                const toolbarHeight = () => page.locator('.rankings-toolbar-count').evaluate((node) => node.getBoundingClientRect().height);
                const before = await toolbarHeight();
                await returnIdle(page);
                await setTabVisibility(page, 'visible');
                const badge = page.getByTestId('rankings-updated-badge');
                await expect(badge).toBeVisible();
                const geometry = await page.evaluate(() => {
                    const count = document.querySelector<HTMLElement>('.organization-results-count')!;
                    const mark = count.querySelector<HTMLElement>('.badge')!;
                    const range = document.createRange();
                    range.selectNodeContents(count);
                    range.setEndBefore(mark);
                    const text = Array.from(range.getClientRects()).filter((rect) => rect.width > 0);
                    const box = mark.getBoundingClientRect();
                    const overlaps = text.some((rect) => box.left < rect.right && box.right > rect.left
                        && box.top < rect.bottom && box.bottom > rect.top);
                    return {
                        box: {left: box.left, right: box.right, top: box.top, bottom: box.bottom},
                        textRects: text.length,
                        overlaps,
                        viewport: {width: window.innerWidth, height: window.innerHeight},
                    };
                });
                expect(geometry.textRects).toBeGreaterThan(0);
                expect(geometry.overlaps).toBe(false);
                expect(geometry.box.left).toBeGreaterThanOrEqual(0);
                expect(geometry.box.right).toBeLessThanOrEqual(geometry.viewport.width);
                expect(geometry.box.top).toBeGreaterThanOrEqual(0);
                expect(geometry.box.bottom).toBeLessThanOrEqual(geometry.viewport.height);
                // Its arrival and its going move nothing.
                expect(Math.abs((await toolbarHeight()) - before)).toBeLessThanOrEqual(1);
                await page.mouse.wheel(0, 40);
                await expect(badge).toHaveCount(0);
                expect(Math.abs((await toolbarHeight()) - before)).toBeLessThanOrEqual(1);
                await expectNoHorizontalOverflow(page);
            });
        }
    }

    for (const [width, height] of [[1280, 800], [375, 667]] as const) {
        test(`a scroll while the idle read is out gets the notice, and no row moves at ${width}px`, async ({page}) => {
            await page.setViewportSize({width, height});
            rankingsFixture('pad');
            await openRankings(page);
            let release!: () => void;
            const held = new Promise<void>((resolve) => { release = resolve; });
            await page.route(/\/api\/rankings\/\d+\/$/, async (route) => {
                await held;
                await route.continue();
            });
            const seen = countRankingsRequests(page);
            await returnIdle(page);
            await setTabVisibility(page, 'visible');
            // The poll answered at the top of an untouched page and the list read is out.
            await expect.poll(() => seen.list).toBe(1);
            await page.mouse.wheel(0, 180);
            await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
            const before = await rowTops(page);
            const names = await rowNames(page);
            release();
            await expect(notice(page)).toBeVisible();
            expect(await rowNames(page)).toEqual(names);
            await expect(page.getByTestId('rankings-updated-badge')).toHaveCount(0);
            // The notice is above the rows and the page makes up for its height: the rows stay put.
            await expect.poll(async () => {
                const after = await rowTops(page);
                return Math.max(...Object.keys(before).map((id) => Math.abs(after[id] - before[id])));
            }).toBeLessThanOrEqual(2);
        });
    }

    test('a press on Refresh results while an idle read is out is answered by that read', async ({page}) => {
        await openRankings(page);
        // A timed check at the top finds the change: the notice is up.
        raiseGamma();
        await page.clock.runFor(POLL_INTERVAL_MS + 1000);
        await expect(notice(page)).toBeVisible();
        let release!: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        await page.route(/\/api\/rankings\/\d+\/$/, async (route) => {
            await held;
            await route.continue();
        });
        const seen = countRankingsRequests(page);
        // Away and back, idle: the first check starts an idle read with the notice still on screen.
        await returnIdle(page);
        await setTabVisibility(page, 'visible');
        await expect.poll(() => seen.list).toBe(1);
        await notice(page).getByRole('button', {name: 'Refresh results'}).click();
        await expect(notice(page)).toHaveAttribute('aria-busy', 'true');
        expect(await firstThree(page)).toEqual(SEEDED_ORDER);
        release();
        await expect.poll(() => firstThree(page)).toEqual(RAISED_ORDER);
        expect(seen.list).toBe(1);
        await expect(notice(page)).toHaveCount(0);
        await expect(page.getByTestId('rankings-updated-badge')).toHaveCount(0);
        await expect(page.getByTestId('rankings-announcement')).toHaveText('Showing updated rankings.');
        // A press moves focus onto the row that was held.
        await expect(page.locator('.organization-row:focus, #rankings-heading:focus')).toHaveCount(1);
    });

    test('a list on page 2 that shrinks to one page lands on page 1 and the URL says so', async ({page}) => {
        rankingsFixture('pad');
        await openRankings(page, '/?page=2');
        await expect(page.getByText('Showing 16–16 of 16 companies')).toBeVisible();
        rankingsFixture('unpad');
        await page.clock.runFor(POLL_INTERVAL_MS + 1000);
        await expect(notice(page)).toBeVisible();
        await notice(page).getByRole('button', {name: 'Refresh results'}).click();
        await expect(page.getByText('Showing 1–4 of 4 companies')).toBeVisible();
        expect(new URL(page.url()).searchParams.get('page')).toBe('1');
        // A stale ?page=2 would be a 404 on reload.
        const reloaded = await page.reload();
        expect(reloaded!.status()).toBe(200);
    });

    test('with a company open nothing is applied; the notice is waiting after Back to results', async ({page}) => {
        await openRankings(page);
        await page.locator('.organization-row').filter({visible: true}).first().click();
        await expect(page.getByTestId('company-view')).toBeVisible();
        raiseGamma();
        await page.clock.runFor(POLL_INTERVAL_MS + 1000);
        await expect(notice(page)).toBeHidden();
        await page.getByRole('button', {name: 'Back to results'}).click();
        await expect(notice(page)).toBeVisible();
        expect(await firstThree(page)).toEqual(SEEDED_ORDER);
    });
});
