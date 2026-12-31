// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
// Django-backed spec for the Job Search page and the phone assistant sheet (issue #619).
import {expect, Page, test} from '@playwright/test';

import {expectNoHorizontalOverflow, login, requireDjangoTier} from './support';

test.beforeEach(() => requireDjangoTier());

const panel = (page: Page) => page.getByTestId('assistant-panel');
const openSheet = async (page: Page): Promise<void> => {
    if (await panel(page).count() === 0) {
        await page.getByTestId('assistant-launcher').or(page.getByTestId('assistant-restore')).click();
    }
    await expect(panel(page)).toBeVisible();
};

// Menu closes the sheet and opens the drawer; closing the drawer lands on the
// Assistant pill, with nothing left inert or scroll-locked.
async function menuToDrawerAndBack(page: Page): Promise<void> {
    await openSheet(page);
    const menu = panel(page).getByRole('button', {name: 'Open navigation menu'});
    const box = (await menu.boundingBox())!;
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
    await menu.click();
    const drawer = page.locator('[data-nav-drawer]');
    await expect(drawer).toBeVisible();
    await expect(panel(page)).toHaveCount(0);
    expect(await drawer.evaluate((element) => element.contains(document.activeElement))).toBe(true);
    await expect(page.locator('[inert]')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
    await expect(page.locator('[data-testid="assistant-launcher"], [data-testid="assistant-restore"]')).toBeFocused();
    await expect(page.locator('[inert]')).toHaveCount(0);
    expect(await page.evaluate(() => [document.documentElement.style.overflow, document.body.style.overflow]))
        .toEqual(['', '']);
}

for (const width of [375, 320]) {
    test.describe(`Job Search and the phone sheet at ${width}px`, () => {
        test.use({viewport: {width, height: width === 320 ? 640 : 812}, hasTouch: true, isMobile: true});

        test('one-line title, one "Remote" per job row, and the Assistant pill clear of the edge', async ({page}) => {
            await login(page);
            await page.goto('/chat/');
            await panel(page).getByRole('button', {name: 'Back to job matches'}).click();
            const title = page.getByRole('heading', {level: 1});
            await expect(title).toHaveText('Job Search');
            expect(await title.evaluate((h1) => Math.round(h1.getBoundingClientRect().height
                / parseFloat(getComputedStyle(h1).lineHeight)))).toBe(1);
            const row = page.getByTestId('ranked-job-matches').locator('.job-match-card').filter({hasText: 'E2E Seed Software Engineer'});
            // Requirement chips name the work mode; the rest of the card says "Remote" once.
            expect(await row.locator('small', {hasText: 'Remote'}).count()).toBe(1);
            await expect(row.locator('.badge', {hasText: 'Remote'})).toHaveCount(0);
            const name = row.locator('.job-match-title');
            await expect(name).toHaveCSS('color', 'rgb(147, 197, 253)');
            // Title and company each take a press over 44px, one above the other. The area is a layer
            // over the link, so it is measured by what a press at each point would reach.
            const tapHeight = (link: Element) => {
                link.scrollIntoView({block: 'center', behavior: 'instant'});
                const box = link.getBoundingClientRect();
                const x = box.left + 8;
                const reaches = (y: number) => link.contains(document.elementFromPoint(x, y));
                let top = box.top + box.height / 2;
                let bottom = top;
                while (reaches(top - 1)) top -= 1;
                while (reaches(bottom + 1)) bottom += 1;
                return Math.round(bottom - top + 1);
            };
            expect(await name.evaluate(tapHeight)).toBeGreaterThanOrEqual(44);
            expect(await row.locator('.job-match-company').evaluate(tapHeight)).toBeGreaterThanOrEqual(44);
            await page.evaluate(() => window.scrollTo(0, 0));
            const pill = (await page.locator('.app-mobile-topbar [data-testid="assistant-launcher"], .app-mobile-topbar [data-testid="assistant-restore"]').boundingBox())!;
            expect(width - (pill.x + pill.width)).toBeGreaterThanOrEqual(11.5);
            await expectNoHorizontalOverflow(page);
        });

        // On Job Search the matches are under the sheet, and its exit says so.
        for (const [path, exit] of [['/chat/', 'Back to job matches'], ['/help/', 'Close assistant']]) {
            test(`on ${path} the sheet exits with "${exit}", no rankings Back, and Menu reaches the drawer`, async ({page}) => {
                await login(page);
                await page.goto(path);
                await openSheet(page);
                await expect(page.getByTestId('assistant-back-to-results')).toHaveCount(0);
                const close = panel(page).getByRole('button', {name: exit});
                await expect(close).toBeVisible();
                // The heading keeps focus for screen readers and draws no box.
                const conversation = panel(page).getByRole('heading', {name: 'Conversation'});
                await conversation.focus();
                await expect(conversation).toBeFocused();
                await expect(conversation).toHaveCSS('outline-style', 'none');
                await menuToDrawerAndBack(page);
                await openSheet(page);
                await panel(page).getByRole('button', {name: exit}).click();
                await expect(panel(page)).toHaveCount(0);
            });
        }

        test('over the rankings and a company the sheet goes back, and still has Menu', async ({page}) => {
            await page.goto('/');
            await openSheet(page);
            await expect(page.getByTestId('assistant-back-to-results')).toHaveText('Back to results');
            await expect(panel(page).getByRole('button', {name: 'Close assistant'})).toHaveCount(0);
            await menuToDrawerAndBack(page);
            await page.locator('.organization-row:visible').first().click();
            await expect(page.getByTestId('company-view')).toBeVisible();
            await openSheet(page);
            await expect(page.getByTestId('assistant-back-to-results')).toHaveText(/^Back to (?!results)/);
            await menuToDrawerAndBack(page);
        });
    });
}

// The row budget in docs/design-system.md, in its hardest ordinary case: four
// saved priorities, most of them resting on stale evidence. The page is real;
// only the two answers that decide what a row holds are fixed here.
test('with four saved priorities and stale facts, rows stay compact and matches stay in view', async ({page}) => {
    const stale = {state: 'stale', last_verified_at: '2025-11-06T12:00:00Z', source_domain: 'careers.example.test'};
    const requirements = [
        {path: 'compensation.minimum_salary', status: 'match', observed: 210000},
        {path: 'work_location.modes', status: 'match', observed: 'remote', evidence_status: stale},
        {path: 'work_location.countries', status: 'match', observed: 'united states', evidence_status: stale},
        {path: 'funding_stage', status: 'match', observed: 'd', evidence_status: stale},
    ];
    const jobs = Array.from({length: 8}, (_, i) => ({
        listing_id: 9000 + i, title: 'Staff Software Engineer, Machine Learning Infrastructure',
        employer_name: 'Levelpath', organization_id: 100 + i, organization_name: 'Levelpath',
        canonical_url: 'https://jobs.example.test/role', location_text: 'San Francisco, CA; Remote (United States)',
        is_remote: true, score: 80 - i, fit_score: 80 - i, company_score: 4, coverage: 1, currency: 'USD',
        reasons: [], requirements,
    }));
    await page.setViewportSize({width: 1440, height: 900});
    await login(page);
    await page.route('**/api/job-matches/ranked/**', (route) => route.fulfill({
        json: {job_matches: jobs, organization_matches: []},
    }));
    const chip = (path: string, label: string, display: string) => ({path, label, display, hard: false, supported: true});
    await page.route('**/api/agent/preferences/', (route) => route.fulfill({json: {
        exists: true, revision: 1, schema_version: 3, preferences: {compensation: {currency: 'USD'}},
        fields: [], unsupported_criteria: [], chips: [
            chip('compensation.minimum_salary', 'Minimum base salary', '150000'),
            chip('work_location.modes', 'Work arrangement', 'remote'),
            chip('work_location.countries', 'Work countries', 'United States'),
            chip('funding_stage', 'Funding stages', 'Series D, Series E'),
        ],
    }}));
    await page.goto('/chat/');
    const rows = page.getByTestId('ranked-job-matches').locator('.job-match-card');
    await expect(rows).toHaveCount(jobs.length);
    await expect(page.getByTestId('priority-chip')).toHaveCount(4);
    await expect(rows.first()).toContainText('last verified Nov 6, 2025');
    const inView = () => rows.evaluateAll((cards) => cards.filter((card) => {
        const box = card.getBoundingClientRect();
        return box.top >= 0 && box.bottom <= window.innerHeight;
    }).length);
    // As the page loads, with the assistant beside it.
    await expect(panel(page)).toBeVisible();
    await expect.poll(inView).toBeGreaterThanOrEqual(3);
    await panel(page).getByTestId('assistant-close').click();
    await expect(panel(page)).toHaveCount(0);
    await expect.poll(inView).toBeGreaterThanOrEqual(5);
    const heights = await rows.evaluateAll((cards) => cards.map((card) => card.getBoundingClientRect().height));
    expect(Math.max(...heights)).toBeLessThanOrEqual(88);
});
