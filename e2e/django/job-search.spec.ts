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

// A company page reached from the matches leads back to them, however it got
// there (issue #619). The phone case also holds the assistant shut.
for (const width of [1440, 375]) {
    test(`at ${width}px a company page opened from the matches leads back to them`, async ({page, context}) => {
        await page.setViewportSize({width, height: width === 375 ? 812 : 900});
        await login(page);
        const phone = width === 375;
        const back = (tab: Page) => tab.getByTestId('company-back');
        const companyLink = (tab: Page) => tab.getByTestId('ranked-job-matches').locator('.job-match-company').first();
        const atMatches = async (tab: Page) => {
            await expect(tab).toHaveURL(/\/chat\/(#job-matches)?$/);
            await expect(companyLink(tab)).toBeVisible();
            if (phone) await expect(panel(tab)).toHaveCount(0);
        };
        await page.goto('/chat/');
        // Opening Job Search shows the assistant, as before.
        await expect(panel(page)).toBeVisible();
        if (phone) {
            await panel(page).getByRole('button', {name: 'Back to job matches'}).click();
            await expect(panel(page)).toHaveCount(0);
        }

        // The page's own button, after a reload too.
        await companyLink(page).click();
        await expect(back(page)).toHaveText('Back to job matches');
        await page.reload();
        await expect(back(page)).toHaveText('Back to job matches');
        await back(page).click();
        await atMatches(page);

        // The browser's Back, then Forward and the button again.
        await companyLink(page).click();
        await expect(page.getByTestId('company-view')).toBeVisible();
        await page.goBack();
        await atMatches(page);
        await page.goForward();
        await back(page).click();
        await atMatches(page);

        // A new tab has no entry behind the company's.
        const opened = context.waitForEvent('page');
        await companyLink(page).click({modifiers: ['ControlOrMeta']});
        const tab = await opened;
        await tab.setViewportSize(page.viewportSize()!);
        await expect(back(tab)).toHaveText('Back to job matches');
        const company = tab.url();
        await back(tab).click();
        await atMatches(tab);

        // Not from the matches: the results, as before.
        await tab.goto(company);
        await expect(back(tab)).toHaveText('Back to results');
        await back(tab).click();
        await expect(tab).toHaveURL(/\/$/);
        await tab.close();
    });
}

// The labels panel beside the assistant (review round 2): a reply takes focus
// to the message box without closing it, and one Escape closes one thing.
test('at 1024px the labels panel outlives focus in the assistant, and Escape closes it first', async ({page}) => {
    await page.setViewportSize({width: 1024, height: 800});
    await login(page);
    await page.goto('/chat/');
    await expect(panel(page)).toBeVisible();
    const legend = page.getByTestId('job-match-legend');
    await legend.locator('summary').click();
    await expect(legend).toHaveAttribute('open', '');
    const box = panel(page).getByRole('textbox').last();
    await box.focus();
    await expect(box).toBeFocused();
    await expect(legend).toHaveAttribute('open', '');
    await page.keyboard.press('Escape');
    await expect(legend).not.toHaveAttribute('open');
    await expect(legend.locator('summary')).toBeFocused();
    await expect(panel(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(panel(page)).toHaveCount(0);
});
