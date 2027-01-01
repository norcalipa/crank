// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
// Contextual company correction form (issue #477), Django tier.
import {expect, test} from '@playwright/test';
import {expectNoHorizontalOverflow, login, requireDjangoTier} from './support';

requireDjangoTier();

const COMPANY = 'E2E Alpha Corp';

async function openDetails(page: import('@playwright/test').Page) {
    await page.goto('/');
    await page.locator(`[aria-label="View company: ${COMPANY}"] >> visible=true`).first().click();
    const details = page.getByTestId('company-view');
    await expect(details).toBeVisible();
    return details;
}

const VIEWPORTS = [
    {width: 1280, height: 800, field: 'rto_policy', current: /Remote-first[\s\S]*last verified/, saved: /Remote-first/},
    {width: 375, height: 700, field: 'public_status', general: true, current: /No verified value on record/, saved: /No verified value on record/},
];

// A verified fact has its own control; the facts without evidence share the one under the section (#619b).
for (const {field, general, current, saved, ...viewport} of VIEWPORTS) {
    test.describe(`correction form at ${viewport.width}px`, () => {
        test.use({viewport});

        test('a fact\'s correction control opens the form with its current value, and a draft survives a server validation error', async ({page}) => {
            await login(page);
            const details = await openDetails(page);

            const opener = details.getByTestId(general ? 'suggest-correction-link' : `suggest-correction-field-${field}`);
            await opener.scrollIntoViewIfNeeded();
            await opener.click();

            const form = page.getByRole('dialog', {name: new RegExp(`Suggest a correction ${COMPANY}`)});
            await expect(form).toBeVisible();
            await expect(details).toBeVisible(); // 486b: the view stays under the form
            if (general) await form.getByTestId('correction-field').selectOption(field);
            await expect(form.getByTestId('correction-field')).toHaveValue(field);
            await expect(form.getByTestId('correction-current-value')).toHaveText(current);
            await expect(form.getByTestId('correction-close')).toBeFocused();

            await form.getByRole('textbox', {name: 'Suggested value'}).fill('Hybrid, 3 days');
            await form.getByRole('textbox', {name: 'Evidence link'}).fill('http://example.com/policy');
            await form.getByRole('button', {name: 'Submit suggestion'}).click();

            await expect(form.getByRole('alert')).toBeVisible();
            for (const locator of [form.getByRole('alert'), form.getByRole('button', {name: 'Submit suggestion'})]) {
                await expect(locator).toBeInViewport({ratio: 1});
            }
            await expect(form.getByRole('textbox', {name: 'Evidence link'})).toHaveClass(/is-invalid/);
            await expect(form.getByRole('textbox', {name: 'Evidence link'})).toHaveAttribute('aria-invalid', 'true');
            await expect(form.getByRole('textbox', {name: 'Suggested value'})).toHaveValue('Hybrid, 3 days');
            await expectNoHorizontalOverflow(page);

            await form.getByRole('textbox', {name: 'Evidence link'}).fill('https://example.com/policy');
            await expect(form.getByRole('textbox', {name: 'Evidence link'})).not.toHaveClass(/is-invalid/);
            await expect(form.getByRole('textbox', {name: 'Evidence link'})).toBeFocused();
            await form.getByRole('button', {name: 'Submit suggestion'}).click();

            const status = form.getByTestId('correction-status');
            await expect(status).toContainText('Pending review');
            await expect(status).toContainText('Hybrid, 3 days');
            await expect(status).toContainText('Still in effect until review');
            await expect(status.getByTestId('correction-saved-current')).toHaveText(saved);
            await expect(form.getByTestId('correction-back')).toBeFocused();

            await form.getByRole('button', {name: `Back to ${COMPANY}`}).click();
            await expect(form).toBeHidden();
            // 486b: the view was never closed, so nothing reopens; it simply shows the saved correction.
            await expect(details).toBeVisible();
            await expect(opener).toBeFocused();
            const pending = details.getByTestId('your-pending-corrections');
            await expect(pending).toContainText('Pending review');
            await expect(pending).toContainText('Hybrid, 3 days');
        });

        test('Escape closes the form, keeps the company view and returns focus to the trigger', async ({page}) => {
            await login(page);
            const details = await openDetails(page);
            const trigger = details.getByTestId('suggest-correction-link');
            await trigger.click();
            const form = page.getByRole('dialog', {name: /Suggest a correction/});
            await expect(form).toBeVisible();
            await page.keyboard.press('Escape');
            await expect(form).toBeHidden();
            await expect(details).toBeVisible();
            await expect(trigger).toBeFocused();
        });
    });
}

test('a double click on submit creates one pending correction', async ({page}) => {
    await login(page);
    const details = await openDetails(page);
    await details.getByTestId('suggest-correction-field-funding_round').click();
    const form = page.getByRole('dialog', {name: /Suggest a correction/});
    await form.getByRole('textbox', {name: 'Suggested value'}).fill('Series C');
    await form.getByRole('textbox', {name: 'Evidence link'}).fill('https://example.com/funding');
    await form.getByRole('button', {name: 'Submit suggestion'}).dblclick();
    await expect(form.getByTestId('correction-status')).toContainText('Pending review');

    const listed = await page.evaluate(async () => {
        const response = await fetch('/api/company-corrections/');
        return (await response.json()).corrections.filter((c: {field_key: string}) => c.field_key === 'funding_round');
    });
    expect(listed).toHaveLength(1);
});

test('the job-results entry opens the form and Escape returns focus to the opener', async ({page}) => {
    await login(page);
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
    await page.goto('/chat/');
    const button = page.getByTestId('suggest-correction-org-2');
    await button.click();
    const form = page.getByRole('dialog', {name: /Suggest a correction/});
    await expect(form).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(form).toBeHidden();
    await expect(button).toBeFocused();
});

test.describe('with the assistant drawer open at 1024px', () => {
    test.use({viewport: {width: 1024, height: 768}});

    test('Escape closes only the form; the drawer stays open', async ({page}) => {
        await login(page);
        await page.goto('/');
        await page.getByRole('button', {name: 'Assistant'}).first().click();
        const drawer = page.getByRole('heading', {name: 'Assistant', exact: true});
        await expect(drawer).toBeVisible();
        await page.locator(`[aria-label="View company: ${COMPANY}"] >> visible=true`).first().click();
        await page.getByTestId('suggest-correction-link').click();
        const form = page.getByRole('dialog', {name: /Suggest a correction/});
        await expect(form).toBeVisible();
        const box = await form.locator('.modal-content').boundingBox();
        expect(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= 1024 && box.y + box.height <= 768).toBe(true);
        await expect(form.getByRole('button', {name: 'Submit suggestion'})).toBeInViewport({ratio: 1});
        await page.keyboard.press('Escape');
        await expect(form).toBeHidden();
        await expect(drawer).toBeVisible();
    });
});

test.describe('opened from the assistant sheet at 375px', () => {
    test.use({viewport: {width: 375, height: 700}});

    async function mockChat(page: import('@playwright/test').Page, replies = 1) {
        await page.route('**/api/job-matches/status/', (route) => route.fulfill({json: {state: 'ok'}}));
        await page.route('**/api/job-matches/?**', (route) => route.fulfill({json: {count: 1, results: []}}));
        await page.route('**/api/job-matches/ranked/**', (route) => route.fulfill({json: {job_matches: [], organization_matches: []}}));
        await page.route('**/api/agent/conversations/', (route) => route.request().method() !== 'GET' ? route.fallback() : route.fulfill({
            json: {
                id: 1, active: true, created: '2026-08-20T00:00:00Z', modified: '2026-08-20T00:00:00Z', preferences_changed: false,
                messages: Array.from({length: replies}, (_, index) => ({
                    id: 12 + index, role: 'assistant', content: `Here are some matches${index ? ` ${index + 1}` : ''}.`, preferences_changed: false,
                    created: `2026-08-20T00:01:0${index}Z`,
                    results: {jobs: [], organizations: [{id: 2, name: COMPANY, url: 'https://example.com', funding_round: 'B', rto_policy: 'R'}]},
                })),
            },
        }));
    }

    test('focus lands on Close inside the form', async ({page}) => {
        await login(page);
        await mockChat(page);
        await page.goto('/chat/');
        await page.getByRole('button', {name: `Suggest a correction for ${COMPANY}`}).first().click();
        const form = page.getByRole('dialog', {name: /Suggest a correction/});
        await expect(form).toBeVisible();
        await expect(form.getByTestId('correction-close')).toBeFocused();
    });

    for (const [how, leave] of [
        ['Escape', async (form: import('@playwright/test').Locator, page: import('@playwright/test').Page) => { await page.keyboard.press('Escape'); }],
        ['Close', async (form: import('@playwright/test').Locator) => { await form.getByTestId('correction-close').click(); }],
    ] as const) {
        test(`${how} on /chat/ brings the assistant sheet back with focus on the invoking control`, async ({page}) => {
            await login(page);
            await mockChat(page);
            await page.goto('/chat/');
            const opener = page.getByRole('button', {name: `Suggest a correction for ${COMPANY}`}).first();
            await opener.click();
            const form = page.getByRole('dialog', {name: /Suggest a correction/});
            await expect(form).toBeVisible();
            await leave(form, page);
            await expect(form).toBeHidden();
            await expect(page.getByText('Here are some matches.')).toBeVisible();
            await expect(opener).toBeFocused();
        });
    }

    test('with two replies citing the same company, focus returns to the card that was used', async ({page}) => {
        await login(page);
        await mockChat(page, 2);
        await page.goto('/chat/');
        const openers = page.getByRole('button', {name: `Suggest a correction for ${COMPANY}`});
        await expect(openers).toHaveCount(2);
        await openers.nth(1).click();
        const form = page.getByRole('dialog', {name: /Suggest a correction/});
        await expect(form).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(form).toBeHidden();
        await expect(openers.nth(1)).toBeFocused();
        await expect(openers.nth(0)).not.toBeFocused();
    });

    test('Back to results on / reopens the sheet and refocuses the invoking control', async ({page}) => {
        await login(page);
        await mockChat(page);
        await page.goto('/');
        await page.getByRole('button', {name: 'Assistant'}).first().click();
        const sheet = page.getByTestId('assistant-panel');
        await expect(sheet).toBeVisible();
        const opener = sheet.getByRole('button', {name: `Suggest a correction for ${COMPANY}`}).first();
        await opener.click();
        const form = page.getByRole('dialog', {name: /Suggest a correction/});
        await expect(form).toBeVisible();
        await page.route('**/api/company-corrections/', (route) => route.request().method() !== 'POST' ? route.fallback() : route.fulfill({
            status: 201,
            json: {
                id: 77, field_label: 'Company name', proposed_value: 'Renamed', current_value: COMPANY, status: 'pending',
                status_label: 'Pending review',
            },
        }));
        await form.getByTestId('correction-field').selectOption('company_name');
        await form.getByRole('textbox', {name: 'Suggested value'}).fill('Renamed');
        await form.getByRole('textbox', {name: 'Evidence link'}).fill('https://example.com/about');
        await form.getByRole('button', {name: 'Submit suggestion'}).click();
        await expect(form.getByTestId('correction-back')).toBeFocused();
        await form.getByTestId('correction-back').click();
        await expect(form).toBeHidden();
        await expect(page.getByTestId('assistant-panel')).toBeVisible();
        await expect(page.getByTestId('assistant-panel').getByRole('button', {name: `Suggest a correction for ${COMPANY}`}).first()).toBeFocused();
    });
});

// Keep last: it spends the e2e user's whole hourly allowance.
test('a failed submit moves focus to the alert; the real rate limit carries Retry-After, disables Submit and keeps the draft', async ({page}) => {
    await login(page);
    const details = await openDetails(page);
    await details.getByTestId('suggest-correction-field-locations').click();
    const form = page.getByRole('dialog', {name: /Suggest a correction/});
    await form.getByRole('textbox', {name: 'Suggested value'}).fill('Series C');
    await form.getByRole('textbox', {name: 'Evidence link'}).fill('https://example.com/funding');
    const submit = form.getByRole('button', {name: 'Submit suggestion'});

    await page.route('**/api/company-corrections/', (route) => route.fulfill({status: 500, json: {}}), {times: 1});
    await submit.click();
    await expect(form.getByRole('alert')).toBeFocused();
    await expect(submit).toBeEnabled();

    // Spend the real allowance with accepted submissions, then let the UI hit the server's own 429.
    const retryAfter = await page.evaluate(async () => {
        const token = document.cookie.split('; ').find((c) => c.startsWith('csrftoken='))!.split('=')[1];
        const fields = ['rto_policy', 'public_status', 'accelerated_vesting', 'locations', 'company_name', 'company_domain'];
        const seen: string[] = [];
        let n = 0;
        for (let organization = 1; organization <= 12; organization++) {
            for (const field of fields) {
                const response = await fetch('/api/company-corrections/', {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json', 'X-CSRFToken': token},
                    body: JSON.stringify({
                        organization_id: organization, field_key: field, proposed_value: `Spend ${n}`,
                        evidence_url: 'https://example.com/spend', scope: {level: 'company'},
                        idempotency_key: `00000000-0000-4000-8000-${String(n++).padStart(12, '0')}`,
                    }),
                });
                if (response.status === 429) {
                    return response.headers.get('Retry-After');
                }
                seen.push(String(response.status));
            }
        }
        return seen.join(',');
    });
    expect(retryAfter, 'spend loop').toMatch(/^[0-9]+$/);
    expect(Number(retryAfter)).toBeLessThanOrEqual(3600);
    const limited = page.waitForResponse((r) => r.url().endsWith('/api/company-corrections/') && r.status() === 429);
    await submit.click();
    expect(Number((await limited).headers()['retry-after'])).toBeGreaterThan(0);
    await expect(form.getByRole('alert')).toBeFocused();
    await expect(form.getByRole('alert')).toContainText('Hourly limit reached');
    await expect(submit).toBeDisabled();
    await expect(form.getByRole('textbox', {name: 'Suggested value'})).toHaveValue('Series C');
});
