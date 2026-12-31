// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
// A failed ranked read is an error with Retry, never "No matches" (issue #609).
import {test, expect, Page} from '@playwright/test';

const FIXTURE = '/e2e/fixtures/job-match-panel.html?state=ranked_unavailable';

for (const [name, width, height] of [['desktop', 1280, 800], ['mobile', 375, 800]] as const) {
    test(`a failed ranked read shows the error card and Try again at ${name} width`, async ({page}) => {
        await page.setViewportSize({width, height});
        await page.goto(FIXTURE);
        const alert = page.getByTestId('job-match-error');
        await expect(alert).toBeVisible();
        await expect(alert).toHaveAttribute('role', 'alert');
        await expect(alert).toContainText('Couldn’t load your matches');
        await expect(alert).toContainText('This doesn’t affect your saved requirements.');
        // Try again sits below the alert, not inside it.
        const retry = page.getByRole('button', {name: 'Try again'});
        await expect(retry).toBeVisible();
        await expect(alert.getByRole('button')).toHaveCount(0);
        await expect(page.getByTestId('job-match-refresh')).toBeEnabled();
        await expect(page.getByText('No matches for your current requirements')).toHaveCount(0);
    });
}

// Visual review round 2: the Try again target, one spinner style, alert copy.
test('Try again is a padded 44px target that fills the width on mobile only', async ({page, browserName}) => {
    await page.setViewportSize({width: 1280, height: 800});
    await page.goto(FIXTURE);
    const retry = page.getByRole('button', {name: 'Try again'});
    await expect(retry).toBeVisible();
    const style = await retry.evaluate((el) => {
        const cs = getComputedStyle(el);
        const icon = getComputedStyle(el.querySelector('svg') as SVGElement);
        return {display: cs.display, gap: cs.columnGap, pad: cs.paddingTop + ' ' + cs.paddingLeft,
            height: el.getBoundingClientRect().height, iconW: icon.width, iconMargin: icon.marginRight};
    });
    expect(style.display).toBe('inline-flex');
    expect(style.gap).toBe('8px');
    expect(style.pad).toBe('8px 16px');
    expect(style.height).toBeGreaterThanOrEqual(44);
    expect(style.iconW).toBe('16px');
    expect(style.iconMargin).toBe('0px');
    const desktopWidth = (await retry.boundingBox())!.width;
    expect(desktopWidth).toBeLessThan(300);
    await page.setViewportSize({width: 375, height: 800});
    const body = page.getByTestId('job-match-error');
    const mobile = await retry.evaluate((el) => getComputedStyle(el).display);
    expect(mobile).toBe('flex');
    // Same width as the alert above it (the empty state's full-width button spans its card the same way).
    const [rb, ab] = [await retry.boundingBox(), await body.boundingBox()];
    expect(Math.abs(rb!.width - ab!.width)).toBeLessThanOrEqual(1);
    // Firefox does not implement text-wrap: pretty and reports its default.
    await expect(body.locator('.job-match-error-body')).toHaveCSS('text-wrap', browserName === 'firefox' ? 'wrap' : /pretty/);
    await expect(body).not.toContainText('Something went wrong');
});

test('the loading header button holds the one spinner, stays inert, and the header is 61px', async ({page}) => {
    await page.goto('/e2e/fixtures/job-match-panel.html?state=loading');
    const refresh = page.getByTestId('job-match-refresh');
    await expect(refresh).toHaveAttribute('aria-disabled', 'true');
    // Not `disabled`: that would drop keyboard focus to <body>.
    await expect(refresh).not.toHaveAttribute('disabled');
    await expect(refresh).toHaveAttribute('aria-busy', 'true');
    await expect(refresh).toHaveCSS('opacity', '1');
    await expect(refresh).toHaveCSS('cursor', 'default');
    await expect(page.locator('.crank-icon-spin')).toHaveCount(1);
    // Computed size (a spinning svg's bounding box is its rotated extent).
    await expect(refresh.locator('svg')).toHaveCSS('width', '16px');
    await expect(refresh.locator('svg')).toHaveCSS('height', '16px');
    const header = await page.locator('.card-header').first().boundingBox();
    expect(Math.round(header!.height)).toBe(61);
});

// Holds every read until `release()`, so the loading state can be observed.
async function holdReads(page: Page): Promise<() => Promise<void>> {
    await page.evaluate(() => {
        const original = window.fetch;
        const gate = new Promise<void>((resolve) => { (window as any).releaseReads = resolve; });
        window.fetch = (input, init) => gate.then(() => original(input, init));
    });
    return () => page.evaluate(() => (window as any).releaseReads());
}

// Real browsers move focus to <body> when the focused control is disabled or
// removed; jsdom does not, so these two are only proven here.
test('the header refresh button keeps keyboard focus while a failing retry loads and after it', async ({page}) => {
    await page.goto(FIXTURE);
    await expect(page.getByTestId('job-match-error')).toBeVisible();
    const release = await holdReads(page);
    const refresh = page.getByTestId('job-match-refresh');
    // The error card has its own button, so the header's is out of the way
    // (issue #619) until a read is under way and it is focused.
    await expect(refresh).toBeHidden();
    await page.getByRole('button', {name: 'Try again'}).click();
    await expect(page.getByTestId('job-match-loading')).toBeVisible();
    await refresh.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('job-match-loading')).toBeVisible();
    await expect(refresh).toBeFocused();
    // A second press while loading sends nothing and keeps the loading state.
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('job-match-loading')).toBeVisible();
    await release();
    await expect(page.getByTestId('job-match-error')).toBeVisible();
    await expect(refresh).toBeFocused();
    // The same DOM button is reused, so nothing of the loading state may stay.
    await expect(refresh).not.toHaveAttribute('aria-disabled');
    await expect(refresh).not.toHaveAttribute('aria-busy');
    await expect(refresh).not.toHaveClass(/job-match-refresh-loading/);
    await expect(refresh).toHaveCSS('opacity', '1');
});

test('Try again pressed by keyboard leaves focus on the panel heading when the retry fails', async ({page}) => {
    await page.goto(FIXTURE);
    const retry = page.getByRole('button', {name: 'Try again'});
    await expect(retry).toBeVisible();
    const release = await holdReads(page);
    await retry.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('job-match-loading')).toBeVisible();
    await release();
    await expect(page.getByTestId('job-match-error')).toBeVisible();
    await expect(page.getByRole('heading', {name: 'Your Job Matches'})).toBeFocused();
});

test('the loading header button stays unfilled under hover and keyboard focus', async ({page}) => {
    await page.goto('/e2e/fixtures/job-match-panel.html?state=loading');
    const refresh = page.getByTestId('job-match-refresh');
    await refresh.hover();
    await expect(refresh).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await page.mouse.move(0, 0);
    await page.keyboard.press('Tab');
    await refresh.focus();
    await expect(refresh).toBeFocused();
    await expect(refresh).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(refresh).not.toHaveCSS('box-shadow', 'none');
});

for (const status of ['source_disabled', 'crawl_stale', 'no_preferences']) {
    test(`${status}: a failed ranked read is said above the status text`, async ({page}) => {
        await page.goto(`${FIXTURE}&status=${status}`);
        const notice = page.getByTestId('refresh-failed-notice');
        const empty = page.getByTestId(`empty-state-${status}`);
        await expect(notice).toContainText('Couldn’t load your matches.');
        // Nothing was ever read, so there is no refresh and no time to name.
        await expect(notice).not.toContainText(/refresh|Last checked/i);
        await expect(empty).toBeVisible();
        expect((await notice.boundingBox())!.y).toBeLessThan((await empty.boundingBox())!.y);
        await expect(page.getByTestId('job-match-error')).toHaveCount(0);
        await expect(page.getByTestId('refresh-failed-retry')).toHaveAccessibleName('Try again');
    });
}

// Focus stays where the reader is when a retry settles (#609). The editor and
// composer sit beside the panel, as on /chat/; only a real browser types.
async function openBeside(page: Page, status: string): Promise<void> {
    await page.route('**/api/agent/**', (route) => {
        const path = new URL(route.request().url()).pathname;
        const body = path === '/api/agent/preferences/' ? {
            exists: false, revision: 1, schema_version: 1, preferences: {}, chips: [], unsupported_criteria: [],
            fields: [{path: 'compensation.minimum_salary', label: 'Minimum base salary', type: 'int', value: 0,
                set: false, supported: true, hard: false, hard_locked: false, editable: true}],
        } : path === '/api/agent/assistant-status/' ? {state: 'ready', actions: [], checked_at: '2026-08-20T00:00:00Z'}
            : path === '/api/agent/conversations/' ? {id: 1, active: true, created: null, modified: null,
                messages: [], preferences_changed: false}
                : {};
        return route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify(body)});
    });
    await page.goto(`${FIXTURE}&status=${status}&beside=1`);
    await page.getByRole('button', {name: 'Add priorities'}).click();
}

const RETRY_SOURCES = [['the error card', 'no_matches'], ['the refresh-failed notice', 'source_disabled']];
const FIELDS = [
    {what: 'the salary field', label: 'Minimum base salary', before: '150', after: '000'},
    {what: 'the assistant composer', label: 'Message', before: 'remote ', after: 'only'},
];

for (const [source, status] of RETRY_SOURCES) {
    for (const field of FIELDS) {
        for (const recovers of [false, true]) {
            const outcome = recovers ? 'succeeds' : 'fails';
            test(`typing in ${field.what} goes on when a retry from ${source} ${outcome}`, async ({page}) => {
                await openBeside(page, status);
                const input = page.getByRole(field.label === 'Message' ? 'textbox' : 'spinbutton',
                    {name: field.label, exact: true});
                await expect(input).toBeEditable();
                const retry = page.getByTestId('job-match-panel').getByRole('button', {name: 'Try again'});
                await expect(retry).toBeVisible();
                const release = await holdReads(page);
                await retry.click();
                await input.click();
                await page.keyboard.type(field.before);
                await page.evaluate((ok) => { (window as any).rankedRecovers = ok; }, recovers);
                await release();
                if (recovers) {
                    await expect(page.getByTestId('ranked-org-7')).toBeVisible();
                } else if (status === 'no_matches') {
                    await expect(page.getByTestId('job-match-error')).toBeVisible();
                } else {
                    await expect(page.getByTestId('read-announcement'))
                        .toHaveText('Couldn’t load your job matches again.');
                }
                await page.keyboard.type(field.after);
                await expect(input).toHaveValue(field.before + field.after);
                await expect(input).toBeFocused();
            });
        }
    }
    test(`Try again pressed by keyboard on ${source} ends on the heading when it succeeds`, async ({page}) => {
        await page.goto(`${FIXTURE}&status=${status}`);
        const retry = page.getByRole('button', {name: 'Try again'});
        await expect(retry).toBeVisible();
        const release = await holdReads(page);
        await retry.focus();
        await page.keyboard.press('Enter');
        await page.evaluate(() => { (window as any).rankedRecovers = true; });
        await release();
        await expect(page.getByTestId('ranked-org-7')).toBeVisible();
        await expect(page.getByRole('heading', {name: 'Your Job Matches'})).toBeFocused();
    });
}
