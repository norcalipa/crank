// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
// Coverage, freshness and evidence status in the rankings and the details
// company view over the seeded Django server (issue #473a, view since #486b).
import {expect, Page, test} from '@playwright/test';
import {expectNoHorizontalOverflow, requireDjangoTier} from './support';

requireDjangoTier();

async function openDialog(page: Page, name: string) {
    await page.goto('/');
    await page.getByRole('button', {name: `View company: ${name}`}).locator('visible=true').first().click();
    const view = page.getByTestId('company-view');
    await expect(view).toBeVisible();
    return view;
}

function results(page: Page) {
    return page.locator('#organization-list');
}

for (const [width, height] of [[1280, 800], [375, 800]] as const) {
    test.describe(`at ${width}px`, () => {
        test.beforeEach(async ({page}) => {
            await page.setViewportSize({width, height});
        });

        test('rankings show coverage, evidence chips and pending review without overflow', async ({page}) => {
            await page.goto('/');
            const list = results(page);
            const beta = list.getByRole('button', {name: 'View company: E2E Beta Labs'}).locator('visible=true').first();
            // The coverage most rows share is said once, on the count line; a row
            // repeats it only when it differs. (Under 576px its words and "N of M" are
            // flex items, so innerText may break the line between them.)
            const common = (await page.getByTestId('organization-common-coverage').first().innerText()).replace(/^[\s·]*most rated on\s+/, '').trim();
            const coverage = async (row: typeof beta, own: string) => {
                if (own === common) await expect(row).not.toContainText('Rated on');
                else await expect(row).toContainText(`Rated on ${own}`);
            };
            await coverage(beta, '2 of 2');
            await expect(beta).toContainText('2 stale');
            await expect(beta).toContainText('5 unknown');
            await expect(beta).toContainText('Pending review');
            const gamma = list.getByRole('button', {name: 'View company: E2E Gamma Works'}).locator('visible=true').first();
            await coverage(gamma, '1 of 2');
            // Nothing verified: one muted chip, never a row of zero counts.
            await expect(gamma).toContainText(/Not yet verified|Never checked/);
            await expect(gamma.locator('.organization-evidence')).not.toContainText('0 verified');
            await expect(gamma).not.toContainText('Pending review');
            // The spoken description still carries the counts and freshness.
            const described = await gamma.getAttribute('aria-describedby');
            await expect(page.locator(`#${described}`)).toContainText('Never verified');
            await expectNoHorizontalOverflow(page);
        });

        test('the definitions explain coverage, freshness and the evidence legend', async ({page}) => {
            await page.goto('/');
            await page.getByTestId('how-ranking-works').getByText('How ranking works').click();
            const defs = page.getByTestId('ranking-definitions');
            await expect(defs).toContainText('Rating coverage');
            await expect(defs).toContainText('Fact coverage');
            await expect(defs).toContainText('Freshness');
            await expect(page.getByTestId('evidence-legend')).toContainText('Conflicting observation');
        });

        test('the dialog separates coverage, stale facts and pending review', async ({page}) => {
            const dialog = await openDialog(page, 'E2E Beta Labs');
            await expect(dialog.getByTestId('coverage-summary')).toBeVisible();
            await expect(dialog.getByTestId('rating-coverage')).toContainText('2 of 2');
            await expect(dialog.getByTestId('last-updated')).toBeVisible();
            await expect(dialog.getByText('Editing the record does not re-verify facts')).toBeVisible();
            await expect(dialog.getByTestId('field-stale-rto_policy')).toBeVisible();
            await expect(dialog.getByTestId('field-review-rto_policy')).toContainText('Conflicting observation');
            const pending = dialog.getByTestId('pending-review-rto_policy');
            await expect(pending).toContainText('Observed, not verified');
            await expect(pending).toContainText('Fully in office');
            await expect(dialog.getByTestId('field-unverified-public_status')).toContainText('No accepted evidence');
            await expect(dialog.getByTestId('field-source-link-rto_policy')).toHaveAttribute(
                'rel', 'noopener noreferrer nofollow');
            await expectNoHorizontalOverflow(page);
        });

        test('an off-domain source is shown as text, never as a link', async ({page}) => {
            const dialog = await openDialog(page, 'E2E Alpha Corp');
            await expect(dialog.getByTestId('field-evidence-locations')).toContainText('e2e.example.test');
            await expect(dialog.getByTestId('field-source-link-locations')).toHaveCount(0);
            await expect(dialog.getByTestId('field-source-link-rto_policy')).toBeVisible();
        });

        test('the grid badges follow the real provenance response, not a stub', async ({page}) => {
            const provenance = page.waitForResponse(res => /\/api\/organizations\/\d+\/provenance\/$/.test(res.url()));
            const dialog = await openDialog(page, 'E2E Beta Labs');
            const data = await (await provenance).json();
            const byKey = Object.fromEntries(data.fields.map((f: {field_key: string}) => [f.field_key, f]));
            // The contract the grid depends on: the server's display label is the label the dialog renders.
            expect(data.displayed_values.rto_policy).toBe('Remote');
            expect(byKey.rto_policy.agrees_with_displayed).toBe(true);
            expect(byKey.funding_round.agrees_with_displayed).toBe(false);

            const grid = dialog.getByTestId('popup-details-grid');
            const rto = grid.getByTestId('company-detail-rto_policy');
            await expect(rto).toContainText('Remote');
            // One badge a fact: the conflict takes the place of "Stale".
            await expect(rto.locator('.evidence-badge')).toHaveCount(1);
            await expect(rto.locator('.evidence-badge')).toContainText('Conflicting observation');
            await expect(rto).not.toContainText('Stale');
            await expect(rto).not.toContainText('Profile data');
            const funding = grid.getByTestId('company-detail-funding_round');
            await expect(funding).toContainText('Profile data');
            // The note sits under the fact cells, so it moves nothing above it.
            await expect(grid.getByTestId('company-source-notes').getByTestId('profile-differs-funding_round'))
                .toContainText('Funding Round: source says \u201cSeries B\u201d');
            await expect(funding.getByTestId('profile-differs-funding_round')).toHaveCount(0);
            await expect(funding).not.toContainText('Verified');
            await expect(funding).not.toContainText('Stale');
        });

        test('an organization with no evidence explains it', async ({page}) => {
            const dialog = await openDialog(page, 'E2E Gamma Works');
            await expect(dialog.getByTestId('evidence-empty')).toBeVisible();
            // Signed out, the view's one sign-in button is the only prompt (issue #619a).
            await expect(dialog.getByTestId('evidence-empty-action')).toHaveCount(0);
            await expect(dialog.getByTestId('company-sign-in-cta')).toBeVisible();
        });

        test('a failed provenance request shows Retry and recovers', async ({page}) => {
            let failures = 1;
            await page.route('**/api/organizations/*/provenance/', async (route) => {
                if (failures-- > 0) {
                    await route.abort();
                } else {
                    await route.continue();
                }
            });
            const dialog = await openDialog(page, 'E2E Beta Labs');
            await expect(dialog.getByRole('alert')).toContainText('Evidence unavailable — try again');
            await dialog.getByRole('button', {name: 'Retry'}).click();
            await expect(dialog.getByTestId('coverage-summary')).toBeVisible();
            await expect(dialog.getByRole('alert')).toHaveCount(0);
        });
    });
}

for (const [width, height] of [[1280, 900], [375, 800], [320, 800]] as const) {
    // 486b: replaces "the details dialog never scrolls apart and fits the viewport"; the view is
    // in-page content, so the document scrolls and there is no overlay to pin.
    test(`the company view scrolls with the document, has no overlay and fits the width at ${width}px`, async ({page}) => {
        await page.setViewportSize({width, height});
        const view = await openDialog(page, 'E2E Beta Labs');
        await expect(view.getByTestId('coverage-summary')).toBeVisible();
        await expect(page.getByTestId('popup-overlay')).toHaveCount(0);
        await expect(page.locator('[aria-modal="true"]')).toHaveCount(0);
        await expectNoHorizontalOverflow(page);
        const box = await view.boundingBox();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(width);

        await view.getByRole('button', {name: 'Back to results'}).focus();
        await page.mouse.move(Math.round(width / 2), Math.round(height / 2));
        await page.mouse.wheel(0, 900);
        for (let i = 0; i < 3; i++) {
            await page.keyboard.press('PageDown');
        }
        await expect(view).toBeVisible();
        await expectNoHorizontalOverflow(page);
    });
}

test('a focused Retry stays inside the card body when scores arrive late at 320px', async ({page}) => {
    await page.setViewportSize({width: 320, height: 800});
    await page.route('**/api/organizations/*/provenance/', route => route.abort());
    await page.route('**/api/organizations/*/scores/', async route => {
        await new Promise(resolve => setTimeout(resolve, 800));
        await route.continue();
    });
    const dialog = await openDialog(page, 'E2E Beta Labs');
    const retry = dialog.getByRole('button', {name: 'Retry'});
    await retry.focus();
    // The page scrolls to the focused control (smooth under Bootstrap): measure once it has settled.
    let lastY = -1;
    await expect.poll(async () => {
        const y = await page.evaluate(() => Math.round(window.scrollY));
        const settled = y === lastY;
        lastY = y;
        return settled;
    }).toBe(true);
    const loadingBox = (await retry.boundingBox())!;
    await expect(dialog.getByText('Loading scores')).toHaveCount(0);
    expect(Math.abs((await retry.boundingBox())!.y - loadingBox.y)).toBeLessThanOrEqual(1);
    const [box, body] = await Promise.all([retry.boundingBox(), dialog.locator('.card-body').boundingBox()]);
    expect(box!.y + box!.height + 5).toBeLessThanOrEqual(body!.y + body!.height);
});

test('Retry keeps keyboard focus in the company view through a failed retry', async ({page}) => {
    await page.route('**/api/organizations/*/provenance/', route => route.abort());
    const dialog = await openDialog(page, 'E2E Beta Labs');
    const retry = dialog.getByRole('button', {name: 'Retry'});
    await retry.focus();
    await page.keyboard.press('Enter');
    await expect(retry).toBeFocused();
    expect(await page.evaluate(() => document.activeElement?.tagName)).toBe('BUTTON');
});
