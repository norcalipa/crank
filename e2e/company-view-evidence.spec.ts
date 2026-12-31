// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
// The lower half of the company view (issue #619b): labels above values, one row for a verified fact,
// one row for all the unknown ones, 44px targets; measured on the shapes a real company has.
import {test, expect, Page} from '@playwright/test';

const FIXTURE = '/e2e/fixtures/organization-popup.html';
const json = (body: unknown) => ({status: 200, contentType: 'application/json', body: JSON.stringify(body)});

const VALUES: Record<string, string> = {
    accelerated_vesting: 'No', company_domain: 'opentable.com', company_name: 'OpenTable, Inc.',
    funding_round: 'Series G or Later', locations: 'San Francisco, CA; New York, NY', public_status: 'Privately held',
    rto_policy: 'Hybrid',
};
const KEYS = Object.keys(VALUES);
const LONG_DOMAIN = 'careers-and-benefits.engineering.international-holdings.longsourcecompany.example.test';

// CI has no web font for the page and falls back to a wider one: measure with such a font here too.
const WIDE_FONT_CSS = "body, button, input, textarea, select { font-family: 'DejaVu Sans', sans-serif !important; }";

const fact = (field_key: string, extra: Record<string, unknown> = {}) => ({
    field_key, value: VALUES[field_key], source_domain: 'www.opentable.com',
    source_url: 'https://www.opentable.com/careers', observed_at: '2026-11-20T12:00:00Z',
    last_checked_at: '2026-11-21T12:00:00Z', last_verified_at: '2026-11-20T12:00:00Z',
    last_successful_fetch_at: '2026-11-21T12:00:00Z', last_changed_at: null, stale: false, status: 'verified',
    review: 'none', policy_days: 180, scope: {}, agrees_with_displayed: true, ...extra,
});

const claim = (review: string) => ({field_key: 'rto_policy', review, observed_at: '2026-11-22T12:00:00Z',
    source_domain: 'news.example.test', observed_value: 'Fully in office five days a week'});

const SHAPES: Record<string, {fields: ReturnType<typeof fact>[]; pending?: ReturnType<typeof claim>[]}> = {
    'all verified': {fields: KEYS.map((key) => fact(key))},
    'all unknown': {fields: []},
    'two verified': {fields: [fact('funding_round'), fact('rto_policy')]},
    stale: {fields: KEYS.map((key) => fact(key, {stale: true, status: 'stale'}))},
    conflicting: {fields: [fact('rto_policy', {review: 'conflicted'})], pending: [claim('conflicted')]},
    pending: {fields: [fact('funding_round'), fact('rto_policy', {review: 'pending'})], pending: [claim('pending')]},
    'country-scoped': {fields: [fact('rto_policy', {scope: {countries: ['US', 'CA'], role_families: ['engineering']}})]},
    'long source': {fields: ['funding_round', 'locations', 'rto_policy'].map((key) => fact(key, {
        source_domain: LONG_DOMAIN, source_url: `https://${LONG_DOMAIN}/a/${'very-long-path/'.repeat(8)}`,
    }))},
};

async function open(page: Page, shape: string, signedIn: boolean): Promise<void> {
    const {fields, pending = []} = SHAPES[shape];
    const unverified = KEYS.filter((key) => !fields.some((item) => item.field_key === key));
    await page.route(`**${FIXTURE}*`, async (route) => {
        const response = await route.fetch();
        const html = await response.text();
        await route.fulfill({response, body: signedIn
            ? html.replace('<div id="organization-list"></div>', '<div id="organization-list" data-authenticated="true"></div>')
            : html});
    });
    await page.route('**/api/**', (route) => {
        const path = new URL(route.request().url()).pathname;
        if (/\/api\/organizations\/\d+\/$/.test(path)) {
            return route.fulfill(json({id: 1, name: 'Acme Robotics', funding_round: 'X', rto_policy: 'H',
                type: 'C', url: 'https://www.opentable.com', accelerated_vesting: false, gives_ratings: false,
                avg_scores: [{type__name: 'Culture', avg_score: 4.5}]}));
        }
        if (path.endsWith('/provenance/')) {
            return route.fulfill(json({
                organization_id: 1, organization_modified: '2026-11-22T12:00:00Z',
                organization_created: '2024-02-01T12:00:00Z',
                latest_observation: {observed_domain: 'www.opentable.com', observed_at: '2026-11-22T12:00:00Z',
                    extraction_version: 'v12', status: 'accepted', is_verified: true},
                fields, unverified_fields: unverified, pending_review: pending, review_by_field: {},
                displayed_values: {}, summary: {verified: fields.length, stale: 0, unknown: unverified.length,
                    total: 7, fact_coverage: fields.length, last_verified_at: null, pending_review: pending.length},
            }));
        }
        return route.fulfill({status: 404, body: ''});
    });
    await page.goto(FIXTURE);
    await page.locator('.organization-row:visible').first().click();
    await expect(page.getByTestId('provenance-section')).toBeVisible();
}

const measure = (page: Page) => page.getByTestId('company-view').evaluate((view) => {
    const section = view.querySelector<HTMLElement>('.company-view-evidence')!;
    const height = (node: Element) => node.getBoundingClientRect().height;
    const misplaced = [...section.querySelectorAll('dt')].filter((dt) => dt.getClientRects().length > 0)
        .filter((dt) => {
            const label = dt.getBoundingClientRect();
            const value = dt.nextElementSibling!.getBoundingClientRect();
            return value.top - label.bottom < -0.5 || value.top - label.bottom > 2.5
                || Math.abs(value.left - label.left) > 0.5 || getComputedStyle(dt).textAlign === 'right';
        }).map((dt) => dt.textContent);
    // Hit-tested: how tall the strip is that a press lands on the control.
    const small: string[] = [];
    for (const control of section.querySelectorAll('a, button, summary')) {
        if (control.getClientRects().length === 0) continue;
        control.scrollIntoView({block: 'center', behavior: 'instant'});
        const box = control.getClientRects()[0];
        const x = box.left + Math.min(box.width / 2, 20);
        const middle = box.top + box.height / 2;
        const hits = (y: number) => control.contains(document.elementFromPoint(x, y));
        let up = 0;
        while (up < 30 && hits(middle - up - 1)) up++;
        let down = 0;
        while (down < 30 && hits(middle + down + 1)) down++;
        if (up + down + 1 < 43) small.push(`${control.textContent!.trim().slice(0, 30)}: ${up + down + 1}px`);
    }
    window.scrollTo({top: 0, behavior: 'instant'});
    return {
        view: view.getBoundingClientRect().width,
        section: height(section),
        rows: [...section.querySelectorAll('.evidence-fact-row')].map(height),
        unknown: [...section.querySelectorAll('.evidence-unknown-row')].map(height),
        misplaced,
        small,
        overflow: Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth,
            view.scrollWidth - view.clientWidth),
    };
});

for (const width of [1440, 1280, 1024, 768, 375, 320]) {
    for (const signedIn of [false, true]) {
        test(`labels sit above values, targets are 44px and nothing runs sideways at ${width}px, signed ${signedIn ? 'in' : 'out'}`, async ({page}) => {
            await page.setViewportSize({width, height: 900});
            for (const shape of Object.keys(SHAPES)) {
                await page.unrouteAll();
                await open(page, shape, signedIn);
                const found = await measure(page);
                expect(found.misplaced, shape).toEqual([]);
                expect(found.small, shape).toEqual([]);
                expect(found.overflow, shape).toBeLessThanOrEqual(1);
            }
        });
    }
}

// Density budgets (docs/design-system.md). A short value keeps a row on one line; a long one or a
// second badge may take two.
for (const [signedIn, wide] of [[false, false], [true, false], [false, true], [true, true]]) {
    test(`a verified fact is one compact row and the unknown ones one row, signed ${signedIn ? 'in' : 'out'}${wide ? ' in the wider font' : ''}`, async ({page}) => {
        const widen = () => (wide ? page.addStyleTag({content: WIDE_FONT_CSS}) : Promise.resolve(null));
        for (const width of [1440, 1280]) {
            await page.setViewportSize({width, height: 900});
            await page.unrouteAll();
            await open(page, 'all verified', signedIn);
            await widen();
            const verified = await measure(page);
            expect(verified.view, 'the one-row layout needs 46rem of view').toBeGreaterThanOrEqual(736);
            expect(verified.rows).toHaveLength(7);
            for (const row of verified.rows) expect(row).toBeLessThanOrEqual(84);
            // "No" and "Hybrid", the first and last rows, fit one line in any font.
            expect(Math.max(verified.rows[0], verified.rows[6])).toBeLessThanOrEqual(60);
            expect(verified.section).toBeLessThanOrEqual(770);

            await page.unrouteAll();
            await open(page, 'two verified', signedIn);
            await widen();
            const some = await measure(page);
            expect(some.unknown).toHaveLength(1);
            expect(some.unknown[0]).toBeLessThanOrEqual(84);
            expect(some.section).toBeLessThanOrEqual(620);

            await page.unrouteAll();
            await open(page, 'all unknown', signedIn);
            await widen();
            expect((await measure(page)).section).toBeLessThanOrEqual(400);
        }
    });
}

test('a verified fact stays within 190px on a phone, and the unknown row is as tall signed in as out', async ({page}) => {
    await page.setViewportSize({width: 375, height: 812});
    const heights: number[] = [];
    for (const signedIn of [false, true]) {
        await page.unrouteAll();
        await open(page, 'two verified', signedIn);
        const found = await measure(page);
        for (const row of found.rows) expect(row).toBeLessThanOrEqual(190);
        heights.push(found.unknown[0]);
    }
    expect(Math.abs(heights[0] - heights[1])).toBeLessThanOrEqual(1.5);
});

for (const width of [1440, 375]) {
    test(`opening "Check history" moves neither it nor anything sideways at ${width}px`, async ({page}) => {
        await page.setViewportSize({width, height: 900});
        await open(page, 'all verified', true);
        const summary = page.getByTestId('field-evidence-rto_policy').locator('summary');
        await summary.scrollIntoViewIfNeeded();
        const before = (await summary.boundingBox())!;
        await summary.click();
        await expect(page.getByTestId('field-evidence-rto_policy').getByText('Last successful fetch')).toBeVisible();
        const after = (await summary.boundingBox())!;
        expect(Math.abs(after.x - before.x)).toBeLessThanOrEqual(1);
        expect(Math.abs(after.y - before.y)).toBeLessThanOrEqual(1);
        expect((await measure(page)).overflow).toBeLessThanOrEqual(1);
    });
}

test('a long web address takes its own line and no width from the facts beside each other', async ({page}) => {
    await page.setViewportSize({width: 1000, height: 900});
    await page.route('**/api/**', (route) => {
        const path = new URL(route.request().url()).pathname;
        if (/\/api\/organizations\/\d+\/$/.test(path)) {
            return route.fulfill(json({id: 1, name: 'Acme Robotics', funding_round: 'X', rto_policy: 'H',
                url: `https://${LONG_DOMAIN}/about/careers`, accelerated_vesting: false, avg_scores: []}));
        }
        if (path.endsWith('/provenance/')) {
            return route.fulfill(json({organization_id: 1, latest_observation: null, unverified_fields: [],
                fields: [], displayed_values: {}}));
        }
        return route.fulfill({status: 404, body: ''});
    });
    await page.route(`**${FIXTURE}*`, async (route) => {
        const response = await route.fetch();
        // The list row carries no address, so the record read above supplies it.
        const html = (await response.text()).replace(/"url":\s*"[^"]*",?/g, '')
            .replace(/"funding_round":\s*"[^"]*"/g, '"funding_round": "X"');
        await route.fulfill({response, body: html});
    });
    await page.goto(FIXTURE);
    await page.locator('.organization-row:visible').first().click();
    const view = page.getByTestId('company-view');
    await page.evaluate(() => {
        const main = document.querySelector('main#main-content') as HTMLElement;
        main.style.cssText += ';width:594px;max-width:594px;flex:0 0 594px';
    });
    await expect(view.getByTestId('company-detail-url').getByRole('link')).toBeVisible();
    const viewWidth = await view.evaluate((node) => node.getBoundingClientRect().width);
    expect(viewWidth, 'the two-column details start above 31rem').toBeGreaterThan(496);
    expect(viewWidth).toBeLessThan(510);
    await expect(view.getByTestId('company-detail-funding_round').locator('.evidence-badge-profile')).toBeVisible();
    // Make the funding round need a little more than half the list, whatever the font: the two facts still
    // fit side by side, unless the address below has taken an equal share of both columns.
    await view.getByTestId('company-detail-funding_round').evaluate((item: HTMLElement) => {
        const probe = item.cloneNode(true) as HTMLElement;
        probe.style.cssText = 'position:absolute;visibility:hidden;width:max-content;max-width:none';
        item.parentElement!.appendChild(probe);
        const natural = probe.getBoundingClientRect().width;
        probe.remove();
        const needed = item.parentElement!.getBoundingClientRect().width / 2 + 4;
        item.style.paddingInlineEnd = `${Math.max(0, needed - natural)}px`;
    });
    const items = await view.locator('.company-view-detail').evaluateAll((found) => found.map((item) => {
        const box = item.getBoundingClientRect();
        return {top: box.top, height: box.height};
    }));
    expect(items).toHaveLength(3);
    expect(items[0].top, 'funding round and office policy share a line').toBe(items[1].top);
    expect(items[2].top).toBeGreaterThan(items[0].top);
    for (const item of items) expect(item.height).toBeLessThanOrEqual(30);
    expect((await measure(page)).overflow).toBeLessThanOrEqual(1);
});
