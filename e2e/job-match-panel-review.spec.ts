// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
// Job-match panel behaviour that only a real browser shows: what covers what,
// and what CSS hides (issue #619).
import {expect, Page, test} from '@playwright/test';

const FIXTURE = '/e2e/fixtures/job-match-panel.html';

// The focused element is what a press at its middle would reach.
const unobscured = (page: Page) => page.evaluate(() => {
    const element = document.activeElement as HTMLElement;
    const box = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
});

for (const [width, height] of [[1280, 800], [375, 800]] as const) {
    test(`tabbing past the open labels panel closes it, so no focused link is behind it, at ${width}px`, async ({page}) => {
        await page.setViewportSize({width, height});
        await page.goto(`${FIXTURE}?state=healthy`);
        const legend = page.getByTestId('job-match-legend');
        const link = legend.locator('summary');
        await link.focus();
        await page.keyboard.press('Enter');
        await expect(legend).toHaveAttribute('open', '');
        // Tab until focus is outside the panel; it must be closed by then.
        let outside = false;
        for (let presses = 0; presses < 5 && !outside; presses += 1) {
            await page.keyboard.press('Tab');
            outside = await legend.evaluate((box) => !box.contains(document.activeElement));
        }
        expect(outside).toBe(true);
        await expect(legend).not.toHaveAttribute('open');
        await expect.poll(() => unobscured(page)).toBe(true);
    });
}

test('the labels panel closes on Escape with focus on its link, and on a press outside it', async ({page}) => {
    await page.goto(`${FIXTURE}?state=healthy`);
    const legend = page.getByTestId('job-match-legend');
    const link = legend.locator('summary');
    await link.click();
    // A press on the definitions themselves leaves it open.
    await legend.getByText('Requirement chips').click();
    await expect(legend).toHaveAttribute('open', '');
    await page.keyboard.press('Escape');
    await expect(legend).not.toHaveAttribute('open');
    await expect(link).toBeFocused();
    await link.click();
    await expect(legend).toHaveAttribute('open', '');
    await page.getByRole('heading', {name: 'Your Job Matches'}).click();
    await expect(legend).not.toHaveAttribute('open');
});

// The notice's button reads nothing when the re-check is refused: the header
// refresh is then the only control that reads the lists again.
for (const recheck of ['limited', 'failed']) {
    test(`a ${recheck} re-check leaves the header refresh on screen`, async ({page}) => {
        await page.goto(`${FIXTURE}?state=evidence_changed&recheck=${recheck}`);
        const notice = page.getByTestId('evidence-changed-notice');
        const header = page.getByTestId('job-match-refresh');
        await expect(notice).toBeVisible();
        await expect(header).toBeHidden();
        await page.getByTestId('evidence-changed-refresh').click();
        await expect(notice).toHaveAttribute('data-recheck', recheck);
        // Focus elsewhere: a focused header button shows whatever the notice says.
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await expect(header).not.toBeFocused();
        await expect(header).toBeVisible();
    });
}

// The priorities chips beside the panel, as on the Job Search page.
const PLACES = 'United States, Canada, United Kingdom, Germany';
async function openChips(page: Page, state: string): Promise<void> {
    const chips = ['150000', 'Remote', PLACES, 'Series D', 'Austin, TX', 'Fintech', 'Software', '3', '0.5']
        .map((display, i) => ({path: `p${i}`, label: `Priority ${i}`, display, hard: false, supported: true}));
    await page.route('**/api/agent/**', (route) => route.fulfill({json:
        new URL(route.request().url()).pathname === '/api/agent/preferences/'
            ? {exists: true, revision: 1, schema_version: 1, preferences: {}, fields: [], unsupported_criteria: [], chips}
            : {}}));
    await page.goto(`${FIXTURE}?state=${state}&beside=1`);
    await expect(page.getByTestId('priority-chip').first()).toBeVisible();
    // The page template gives the host this id; the chip rules hang on it.
    await page.locator('.priorities-main').evaluate((section) => { section.parentElement!.id = 'priorities-main'; });
}

const chipsOnScreen = (page: Page) => page.getByTestId('priority-chip').evaluateAll((chips) => chips.filter((chip) => {
    const box = chip.getBoundingClientRect();
    return box.width > 0 && box.left >= -1 && box.right <= window.innerWidth + 1;
}).length);

test('"+N more" brings every priority onto a phone screen', async ({page}) => {
    await page.setViewportSize({width: 375, height: 800});
    await openChips(page, 'healthy');
    expect(await chipsOnScreen(page)).toBeLessThan(5);
    await page.getByRole('button', {name: '+4 more'}).click();
    await expect.poll(() => chipsOnScreen(page)).toBe(9);
});

test('with no matches the priorities behind the result are all on a phone screen', async ({page}) => {
    await page.setViewportSize({width: 375, height: 800});
    await openChips(page, 'no_matches');
    await expect(page.getByTestId('empty-state-no_matches')).toBeVisible();
    await expect.poll(() => chipsOnScreen(page)).toBe(5);
});

test('a long saved value stays inside its chip', async ({page}) => {
    // Widths where the value does not fit on one line; at 420 and 768 it does.
    for (const width of [320, 375]) {
        await page.setViewportSize({width, height: 800});
        await openChips(page, 'healthy');
        if (width < 576) await page.getByRole('button', {name: '+4 more'}).click();
        const value = page.locator('.priority-chip-value', {hasText: PLACES});
        const overflow = await value.evaluate((element) => {
            const chip = element.closest('.priority-chip')!.getBoundingClientRect();
            return element.getBoundingClientRect().right - chip.right;
        });
        expect(overflow).toBeLessThanOrEqual(0.5);
    }
});
