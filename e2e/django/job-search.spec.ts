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
        test.use({viewport: {width, height: width === 320 ? 640 : 812}});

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
            // A 44px target whose words, wrapped or not, stay clear of the employer.
            const geometry = await name.evaluate((link) => {
                const words = document.createRange();
                words.selectNodeContents(link);
                return {target: link.getBoundingClientRect().height, words: words.getBoundingClientRect().bottom,
                    employer: link.nextElementSibling!.getBoundingClientRect().top};
            });
            expect(geometry.target).toBeGreaterThanOrEqual(44);
            expect(geometry.words).toBeLessThanOrEqual(geometry.employer);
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
