// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
// Issue #626: an open "Suggest a company" dialog or correction form closes,
// and its typed text is gone, when another tab signs out or switches accounts.
// Real Django pages in two tabs of one browser context.
import {BrowserContext, expect, Page, test} from '@playwright/test';
import {login, requireDjangoTier} from './support';

const COMPANY = 'E2E Alpha Corp';
const SECRET = 'Secret Holdings';
const SIZES = [{width: 1280, height: 900}, {width: 375, height: 812}];

const row = (page: Page) => page.locator(`article[aria-label="View company: ${COMPANY}"]`).locator('visible=true').first();
const suggestModal = (page: Page) => page.getByTestId('suggest-company-modal');
const correctionModal = (page: Page) => page.getByTestId('company-correction-modal');
const suggestButton = (page: Page) => page.getByTestId(
    page.viewportSize()!.width < 768 ? 'suggest-company-footer-btn' : 'suggest-company-btn');

const signOut = async (other: Page) => {
    await other.goto('/');
    await other.locator('form[data-nav-logout-form]').first()
        .evaluate((form: HTMLFormElement) => form.requestSubmit());
};

/** Makes the change in a second tab and waits until this tab has heard of it. */
async function changeAccountElsewhere(page: Page, change: () => Promise<void>): Promise<void> {
    await page.evaluate(() => {
        const state = window as unknown as {__purged: boolean};
        state.__purged = false;
        document.addEventListener('crank:private-state-purged', () => { state.__purged = true; }, {once: true});
    });
    await change();
    await expect.poll(() => page.evaluate(() => (window as unknown as {__purged: boolean}).__purged)).toBe(true);
}

async function otherSignedInTab(context: BrowserContext): Promise<Page> {
    const other = await context.newPage();
    await other.goto('/');
    await expect(other.locator('#nav-account')).toContainText('e2e_user');
    return other;
}

async function fillSuggestion(page: Page): Promise<void> {
    await page.locator('#suggest-company-name').fill(SECRET);
    await page.locator('#suggest-website-url').fill('https://secret.example.test');
    await page.locator('#suggest-reason').fill('My own reasons');
}

async function expectEmptySuggestion(page: Page): Promise<void> {
    for (const id of ['#suggest-company-name', '#suggest-website-url', '#suggest-reason']) {
        await expect(page.locator(id)).toHaveValue('');
    }
}

const nothingStored = (page: Page) => expect.poll(() => page.evaluate(
    () => JSON.stringify([{...window.localStorage}, {...window.sessionStorage}]))).not.toContain(SECRET);

/** The assistant's result card, without a live provider. */
async function mockResultCard(page: Page): Promise<void> {
    await page.route('**/api/job-matches/status/', (route) => route.fulfill({json: {state: 'ok'}}));
    await page.route('**/api/job-matches/?**', (route) => route.fulfill({json: {count: 1, results: []}}));
    await page.route('**/api/job-matches/ranked/**', (route) => route.fulfill({json: {job_matches: [], organization_matches: []}}));
    await page.route('**/api/agent/conversations/', (route) => (route.request().method() !== 'GET' ? route.fallback() : route.fulfill({
        json: {
            id: 1, active: true, created: '2026-08-20T00:00:00Z', modified: '2026-08-20T00:00:00Z', preferences_changed: false,
            messages: [{
                id: 12, role: 'assistant', content: 'Here are some matches.', preferences_changed: false,
                created: '2026-08-20T00:01:00Z',
                results: {jobs: [], organizations: [{id: 2, name: COMPANY, url: 'https://example.com', funding_round: 'B', rto_policy: 'R'}]},
            }],
        },
    })));
}

/** A job-match row on the chat page. */
async function mockJobMatchRow(page: Page): Promise<void> {
    await page.route('**/api/job-matches/status/', (route) => route.fulfill({json: {state: 'ok'}}));
    await page.route('**/api/job-matches/?**', (route) => route.fulfill({json: {count: 1, results: []}}));
    await page.route('**/api/job-matches/ranked/**', (route) => route.fulfill({
        json: {
            job_matches: [{
                listing_id: 501, title: 'Staff Engineer', employer_name: COMPANY, organization_id: 2,
                organization_name: COMPANY, canonical_url: 'https://example.com/jobs/501', location_text: 'Remote (US)',
                is_remote: true, score: 0.8, reasons: ['Remote-first'],
            }],
            organization_matches: [],
        },
    }));
}

test.describe('open forms and an account change in another tab (issue #626)', () => {
    test.beforeEach(() => {
        requireDjangoTier();
    });

    for (const size of SIZES) {
        test(`${size.width}px: a sign-out closes the Suggest dialog, which reopens empty`, async ({page, context}) => {
            await page.setViewportSize(size);
            await login(page);
            await page.goto('/');
            await suggestButton(page).click();
            await fillSuggestion(page);

            const other = await context.newPage();
            await changeAccountElsewhere(page, () => signOut(other));

            await expect(suggestModal(page)).toHaveCount(0);
            // The button belonged to the signed-in page, so focus goes to the content.
            await expect(page.locator('#main-content')).toBeFocused();
            await nothingStored(page);
            // The assistant's trigger is not gated on sign-in (issue #471).
            await page.evaluate(() => window.dispatchEvent(new CustomEvent('crank:suggest-company')));
            await expectEmptySuggestion(page);
        });

        test(`${size.width}px: a sign-out closes the company view's correction form, which reopens empty`, async ({page, context}) => {
            await page.setViewportSize(size);
            await login(page);
            await page.goto('/');
            await row(page).click();
            await page.getByTestId('company-view').getByTestId('suggest-correction-link').click();
            await page.getByTestId('correction-proposed-value').fill(SECRET);

            const other = await context.newPage();
            await changeAccountElsewhere(page, () => signOut(other));

            await expect(correctionModal(page)).toHaveCount(0);
            // The view goes too, and hands focus to the row it was opened from.
            await expect(page.getByTestId('company-view')).toHaveCount(0);
            await expect(row(page)).toBeFocused();
            await nothingStored(page);
            await page.evaluate(() => window.dispatchEvent(new CustomEvent('crank:suggest-company',
                {detail: {kind: 'correction', source: 'assistant', organizationId: 2}})));
            await expect(page.getByTestId('correction-proposed-value')).toHaveValue('');
        });
    }

    test('an account switch closes the Suggest dialog, which reopens empty', async ({page, context}) => {
        await page.setViewportSize(SIZES[0]);
        await login(page);
        await page.goto('/');
        await suggestButton(page).click();
        await fillSuggestion(page);
        const other = await otherSignedInTab(context);

        await changeAccountElsewhere(page, async () => {
            await context.clearCookies();
            await login(other, 'e2e_user_b');
        });

        await expect(suggestModal(page)).toHaveCount(0);
        await expect.poll(() => page.evaluate(() => document.activeElement !== document.body)).toBe(true);
        await suggestButton(page).click();
        await expectEmptySuggestion(page);
    });

    test('a submit answered after the sign-out neither reopens the dialog nor shows its result', async ({page, context}) => {
        await page.setViewportSize(SIZES[0]);
        let release: () => void = () => {};
        const held = new Promise<void>((resolve) => { release = resolve; });
        // Stubbed: the real endpoint spends the seeded user's submission allowance.
        await page.route('**/api/company-requests/', async (route) => {
            await held;
            await route.fulfill({status: 201, json: {id: 1}});
        });
        await login(page);
        await page.goto('/');
        await suggestButton(page).click();
        await fillSuggestion(page);
        await page.getByTestId('suggest-submit-btn').click();

        const other = await context.newPage();
        await changeAccountElsewhere(page, () => signOut(other));
        await expect(suggestModal(page)).toHaveCount(0);
        const answered = page.waitForResponse('**/api/company-requests/');
        release();
        await (await answered).finished();

        await expect(suggestModal(page)).toHaveCount(0);
        await page.evaluate(() => window.dispatchEvent(new CustomEvent('crank:suggest-company')));
        await expectEmptySuggestion(page);
        await expect(page.getByTestId('suggest-success')).toHaveCount(0);
    });

    // The card or row that opened the form goes with the previous account, a
    // few frames after the form closes: focus used to drop to <body>.
    const OPENERS = [
        {name: 'an assistant card', path: '/', assistant: true, mock: mockResultCard},
        {name: 'a job-match row', path: '/chat/', assistant: false, mock: mockJobMatchRow},
    ];
    for (const size of [{width: 1440, height: 900}, {width: 1024, height: 768}, {width: 375, height: 812}]) {
        // At 375px the chat page's assistant sheet covers its rows.
        for (const from of OPENERS.filter((opener) => size.width > 375 || opener.assistant)) {
            test(`${size.width}px: a correction form opened from ${from.name} closes and focus is kept`, async ({page, context}) => {
                await page.setViewportSize(size);
                await login(page);
                await from.mock(page);
                await page.goto(from.path);
                if (from.assistant) await page.getByTestId('assistant-launcher').click();
                await page.getByTestId('suggest-correction-org-2').first().click();
                await page.getByTestId('correction-proposed-value').fill(SECRET);

                const other = await context.newPage();
                await changeAccountElsewhere(page, () => signOut(other));
                // A plain delay, not a retrying assertion: polling animation
                // frames keeps Firefox drawing them and hides a lost focus.
                await page.waitForTimeout(1000);

                expect(await page.evaluate(() => document.activeElement?.id)).toBe('main-content');
                await expect(correctionModal(page)).toHaveCount(0);
                await expect(page.getByTestId('suggest-correction-org-2')).toHaveCount(0);
            });
        }
    }

    for (const size of SIZES) {
        test(`${size.width}px: Forward to a company with the Suggest dialog open keeps focus off the body`, async ({page}) => {
            await page.setViewportSize(size);
            await login(page);
            await page.goto('/?search=E2E');
            await row(page).click();
            await expect(page.getByTestId('company-view')).toBeVisible();
            await page.goBack();
            await expect(page.getByTestId('company-view')).toHaveCount(0);
            await suggestButton(page).click();
            await expect(suggestModal(page)).toBeVisible();

            await page.goForward();

            await expect(page.getByTestId('company-view')).toBeVisible();
            await expect(suggestModal(page)).toHaveCount(0);
            await expect(page.locator('#main-content')).toBeFocused();
        });
    }
});
