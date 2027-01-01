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

const DIMENSIONS = ['Culture', 'Leadership', 'Lifecycle and Financials', 'Product and Mission', 'RTO and Work Hours',
    'Reputation', 'Tech Stack', 'Total Compensation'];

const fact = (field_key: string, extra: Record<string, unknown> = {}) => ({
    field_key, value: VALUES[field_key], source_domain: 'www.opentable.com',
    source_url: 'https://www.opentable.com/careers', observed_at: '2026-11-20T12:00:00Z',
    last_checked_at: '2026-11-21T12:00:00Z', last_verified_at: '2026-11-20T12:00:00Z',
    last_successful_fetch_at: '2026-11-21T12:00:00Z', last_changed_at: null, stale: false, status: 'verified',
    review: 'none', policy_days: 180, scope: {}, agrees_with_displayed: true, ...extra,
});

const claim = (review: string, observed_value = 'Fully in office five days a week') => ({field_key: 'rto_policy',
    review, observed_at: '2026-11-22T12:00:00Z', source_domain: 'news.example.test', observed_value});

const SHAPES: Record<string, {fields: ReturnType<typeof fact>[]; pending?: ReturnType<typeof claim>[]}> = {
    'all verified': {fields: KEYS.map((key) => fact(key))},
    'all unknown': {fields: []},
    'two verified': {fields: [fact('funding_round'), fact('rto_policy')]},
    stale: {fields: KEYS.map((key) => fact(key, {stale: true, status: 'stale'}))},
    conflicting: {fields: [fact('rto_policy', {review: 'conflicted'})], pending: [claim('conflicted')]},
    'conflicting long value': {fields: [fact('funding_round', {review: 'conflicted'})]},
    'pending sentence': {fields: [fact('funding_round')], pending: [claim('pending',
        'Hybrid: three days a week in the office, with remote Fridays for most teams')]},
    pending: {fields: [fact('funding_round'), fact('rto_policy', {review: 'pending'})], pending: [claim('pending')]},
    'country-scoped': {fields: [fact('rto_policy', {scope: {countries: ['US', 'CA'], role_families: ['engineering']}})]},
    'long source': {fields: ['funding_round', 'locations', 'rto_policy'].map((key) => fact(key, {
        source_domain: LONG_DOMAIN, source_url: `https://${LONG_DOMAIN}/a/${'very-long-path/'.repeat(8)}`,
    }))},
};

interface Extra { observedDomain?: string; dimensions?: number; fit?: boolean }

async function open(page: Page, shape: string, signedIn: boolean, extra: Extra = {}): Promise<void> {
    const {fields, pending = []} = SHAPES[shape];
    const unverified = KEYS.filter((key) => !fields.some((item) => item.field_key === key));
    await page.route(`**${FIXTURE}*`, async (route) => {
        const response = await route.fetch();
        const html = await response.text();
        await route.fulfill({response, body: html.replace('<div id="organization-list"></div>',
            `<div id="organization-list" data-authenticated="${signedIn}"></div>`)});
    });
    await page.route('**/api/**', (route) => {
        const path = new URL(route.request().url()).pathname;
        if (/\/api\/organizations\/\d+\/$/.test(path)) {
            return route.fulfill(json({id: 1, name: 'Acme Robotics', funding_round: 'X', rto_policy: 'H',
                type: 'C', url: 'https://www.opentable.com', accelerated_vesting: false, gives_ratings: false,
                avg_scores: DIMENSIONS.slice(0, extra.dimensions ?? 1)
                    .map((type__name) => ({type__name, avg_score: 4.5}))}));
        }
        if (path.endsWith('/scores/')) {
            return route.fulfill(json(DIMENSIONS.slice(0, extra.dimensions ?? 1)
                .map((type__name) => ({type__name, avg_score: 4.5}))));
        }
        if (extra.fit && path.endsWith('/fit/')) {
            return route.fulfill(json({organization_id: 1, has_preferences: true,
                priorities_met: {met: 0, counted: 1}, company_score: 4.0, coverage: 1, requirements: [{
                    path: 'work_location.modes', status: 'mismatch', hard: false, observed: 'hybrid', scope_ok: true,
                    scope: null, evidence_status: {state: 'verified'}, counted: true}]}));
        }
        if (path.endsWith('/provenance/')) {
            return route.fulfill(json({
                organization_id: 1, organization_modified: '2026-11-22T12:00:00Z',
                organization_created: '2024-02-01T12:00:00Z',
                latest_observation: {observed_domain: extra.observedDomain ?? 'www.opentable.com', observed_at: '2026-11-22T12:00:00Z',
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
    for (const control of section.querySelectorAll('a, button')) {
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
        await expect(page.getByTestId('suggest-correction-link')).toHaveCount(signedIn ? 1 : 0);
        const found = await measure(page);
        for (const row of found.rows) expect(row).toBeLessThanOrEqual(190);
        heights.push(found.unknown[0]);
    }
    expect(Math.abs(heights[0] - heights[1])).toBeLessThanOrEqual(1.5);
});

/** The fixture page has no assistant: a docked one is a narrower main column. */
const narrowMain = (page: Page, width: number) => page.evaluate((px) => {
    const main = document.querySelector('main#main-content') as HTMLElement;
    main.style.cssText += `;width:${px}px;max-width:${px}px;flex:0 0 ${px}px`;
}, width);

for (const {width, docked} of [{width: 1440}, {width: 1280}, {width: 1024}, {width: 375},
    {width: 1440, docked: 800}, {width: 1280, docked: 640}] as {width: number; docked?: number}[]) {
    test(`opening "Check history" moves nothing on its row at ${width}px${docked ? ' with a docked-width column' : ''}`, async ({page}) => {
        await page.setViewportSize({width, height: 900});
        await open(page, 'all verified', true);
        if (docked) await narrowMain(page, docked);
        const row = page.getByTestId('field-evidence-rto_policy');
        const toggle = row.getByRole('button', {name: 'Check history for RTO Policy'});
        const parts = [toggle, row.getByTestId('field-source-link-rto_policy'),
            row.getByTestId('field-value-rto_policy'), row.getByTestId('suggest-correction-field-rto_policy')];
        await toggle.scrollIntoViewIfNeeded();
        const places = () => Promise.all(parts.map(async (part) => (await part.boundingBox())!));
        const before = await places();
        await toggle.click();
        await expect(toggle).toHaveAttribute('aria-expanded', 'true');
        await expect(row.getByText('Last successful fetch')).toBeVisible();
        const after = await places();
        after.forEach((box, index) => {
            expect(Math.abs(box.x - before[index].x), `part ${index} sideways`).toBeLessThanOrEqual(1);
            expect(Math.abs(box.y - before[index].y), `part ${index} down`).toBeLessThanOrEqual(1);
        });
        expect((await measure(page)).overflow).toBeLessThanOrEqual(1);
        // The keyboard closes it again, on the same control.
        await toggle.press('Enter');
        await expect(toggle).toHaveAttribute('aria-expanded', 'false');
        await expect(row.getByText('Last successful fetch')).toBeHidden();
        await expect(toggle).toBeFocused();
    });
}

/** How many lines the text of each part takes. */
const lineCount = (node: Element) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    return new Set([...range.getClientRects()].filter((box) => box.width > 1).map((box) => Math.round(box.bottom))).size;
};

for (const width of [1280, 1180]) {
    for (const wide of [false, true]) {
        test(`an observed address of 21 characters and its date are whole at ${width}px${wide ? ' in the wider font' : ''}`, async ({page}) => {
            const domain = 'www.glassdoor.example';
            expect(domain).toHaveLength(21);
            await page.setViewportSize({width, height: 900});
            await open(page, 'all verified', true, {observedDomain: domain});
            if (wide) await page.addStyleTag({content: WIDE_FONT_CSS});
            const cell = page.getByTestId('observation-details').locator('dd');
            const address = await cell.evaluate((node) => {
                const range = document.createRange();
                range.setStart(node, 0);
                range.setEndBefore(node.querySelector('.evidence-record-note')!);
                return [...new Set([...range.getClientRects()].map((box) => Math.round(box.bottom)))].length;
            });
            expect(address, 'lines of the address').toBe(1);
            expect(await page.getByTestId('last-observed').locator('.text-nowrap').evaluate(lineCount)).toBe(1);
            expect(await page.getByTestId('last-updated').locator('.text-nowrap').evaluate(lineCount)).toBe(1);
        });
    }
}

test('a conflict on "Series G or Later" keeps its row within 84px at 1280px', async ({page}) => {
    await page.setViewportSize({width: 1280, height: 900});
    for (const signedIn of [false, true]) {
        await page.unrouteAll();
        await open(page, 'conflicting long value', signedIn);
        const {rows} = await measure(page);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toBeLessThanOrEqual(84);
    }
});

test('a pending row with a full sentence is text, not a stack of 44px lines', async ({page}) => {
    await page.setViewportSize({width: 1440, height: 900});
    await open(page, 'pending sentence', true);
    const row = page.getByTestId('pending-review-rto_policy');
    await expect(row).toContainText('with remote Fridays');
    expect((await row.boundingBox())!.height).toBeLessThanOrEqual(72);
});

/** Where Fit, the score card and the rows of both kinds stand. */
const places = (page: Page) => page.getByTestId('company-view').evaluate((view) => {
    const box = (selector: string) => view.querySelector(selector)!.getBoundingClientRect();
    const [score, head, groups, jobs] = ['.popup-details-scores', '.company-fit-head', '.company-fit-groups',
        '.company-jobs'].map(box);
    return {score: {top: score.top, left: score.left, bottom: score.bottom},
        head: {top: head.top, right: head.right, bottom: head.bottom}, groups: groups.top, jobs: jobs.top};
});

test('Fit starts beside the score card of a company with eight rated dimensions', async ({page}) => {
    await page.setViewportSize({width: 1440, height: 900});
    await open(page, 'two verified', true, {dimensions: 8, fit: true});
    await expect(page.getByTestId('fit-ready')).toBeVisible();
    const found = await places(page);
    expect(found.head.top).toBeLessThan(found.score.bottom - 40);
    expect(found.head.right, 'and beside it, not over it').toBeLessThanOrEqual(found.score.left);
    expect(found.groups).toBeGreaterThanOrEqual(found.head.bottom - 1);
    expect(found.jobs).toBeGreaterThan(found.groups);
    // Nothing laid over the card takes a press meant for it, down to its last row.
    const covered = await page.getByTestId('company-view').evaluate((view) => {
        const card = view.querySelector('.popup-details-scores')!;
        const box = card.getBoundingClientRect();
        return [8, box.height / 2, box.height - 8].filter((y) => !card.contains(
            document.elementFromPoint(box.left + box.width / 2, box.top + y)));
    });
    expect(covered, 'heights in the card where something else is hit').toEqual([]);
});

// Chrome before 117 and Safari before 16 have no subgrid: rendered here with those rules refused.
for (const width of [1440, 1280]) {
    test(`without subgrid, Fit stays under the score card and a fact is still one row at ${width}px`, async ({page}) => {
        let refused = 0;
        await page.route('**/popup.css*', async (route) => {
            const response = await route.fetch();
            const css = await response.text();
            refused = css.split('subgrid').length - 1;
            await route.fulfill({response, body: css.replaceAll('subgrid', 'no-such-value')});
        });
        await page.setViewportSize({width, height: 900});
        await open(page, 'all verified', true, {dimensions: 8, fit: true});
        await expect(page.getByTestId('fit-ready')).toBeVisible();
        expect(refused).toBeGreaterThan(0);
        const found = await places(page);
        expect(found.head.top).toBeGreaterThanOrEqual(found.score.bottom - 1);
        const {rows, overflow, small} = await measure(page);
        expect(rows).toHaveLength(7);
        for (const row of rows) expect(row).toBeLessThanOrEqual(84);
        expect(small).toEqual([]);
        expect(overflow).toBeLessThanOrEqual(1);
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

/** Gives the view itself this width, whatever the window: the fixture page has no assistant to dock. */
const viewAt = (page: Page, width: number) => page.evaluate((target) => {
    const main = document.querySelector('main#main-content') as HTMLElement;
    const view = document.querySelector('[data-testid="company-view"]') as HTMLElement;
    const edge = main.getBoundingClientRect().width - view.getBoundingClientRect().width;
    main.style.cssText += `;width:${target + edge}px;max-width:${target + edge}px;flex:0 0 ${target + edge}px`;
    return view.getBoundingClientRect().width;
}, width);

for (const wide of [false, true]) {
    test(`signed in, no "Verified" date and no ordinary address breaks from a 740px view to an 860px one${wide ? ' in the wider font' : ''}`, async ({page}) => {
        await page.setViewportSize({width: 1280, height: 900});
        // 24 characters, the longest address that counts as ordinary.
        const domain = 'www.comparably-jobs.test';
        expect(domain).toHaveLength(24);
        SHAPES['ordinary address'] = {fields: KEYS.map((key) => fact(key, {source_domain: domain}))};
        await open(page, 'ordinary address', true, {observedDomain: domain});
        if (wide) await page.addStyleTag({content: WIDE_FONT_CSS});
        for (let width = 740; width <= 860; width += 16) {
            expect(Math.abs(await viewAt(page, width) - width)).toBeLessThanOrEqual(1);
            const dates = await page.locator('.evidence-fact-row .evidence-verified').all();
            const addresses = await page.locator('.evidence-fact-row .evidence-source a > span').all();
            expect(dates).toHaveLength(7);
            expect(addresses).toHaveLength(7);
            for (const text of [...dates, ...addresses]) {
                expect(await text.evaluate(lineCount), `lines at a ${width}px view`).toBe(1);
            }
        }
    });
}

test('with every fact unknown at 1280px, the one row is within 84px and as tall signed in as out', async ({page}) => {
    await page.setViewportSize({width: 1280, height: 900});
    for (const wide of [false, true]) {
        const heights: number[] = [];
        for (const signedIn of [false, true]) {
            await page.unrouteAll();
            await open(page, 'all unknown', signedIn);
            if (wide) await page.addStyleTag({content: WIDE_FONT_CSS});
            const {unknown} = await measure(page);
            expect(unknown).toHaveLength(1);
            expect(unknown[0]).toBeLessThanOrEqual(84);
            heights.push(unknown[0]);
        }
        expect(Math.abs(heights[0] - heights[1]), wide ? 'wider font' : 'host font').toBeLessThanOrEqual(1.5);
    }
});

test('an observed address with a 63-character part does not run past a view at a 1100px window', async ({page}) => {
    await page.setViewportSize({width: 1100, height: 900});
    await open(page, 'all verified', true, {observedDomain: `${'a'.repeat(63)}.example.test`});
    expect((await measure(page)).overflow).toBeLessThanOrEqual(1);
    const past = await page.getByTestId('observation-details').evaluate((cell) => {
        const view = cell.closest('[data-testid="company-view"]')!.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(cell);
        return Math.max(...[...range.getClientRects()].map((box) => box.right - view.right));
    });
    expect(past).toBeLessThanOrEqual(0);
});

const LONG_ADDRESS = 'acme-manufacturing.wd5.myworkdayjobs.example/en-US/careers';

async function openWithLongWebsite(page: Page): Promise<void> {
    await page.route('**/api/**', (route) => {
        const path = new URL(route.request().url()).pathname;
        if (/\/api\/organizations\/\d+\/$/.test(path)) {
            return route.fulfill(json({id: 1, name: 'Acme Robotics', funding_round: 'X', rto_policy: 'H',
                url: `https://${LONG_ADDRESS}`, accelerated_vesting: false, avg_scores: []}));
        }
        return route.fulfill({status: 404, body: ''});
    });
    await page.route(`**${FIXTURE}*`, async (route) => {
        const response = await route.fetch();
        const html = (await response.text()).replace(/"url":\s*"[^"]*",?/g, '');
        await route.fulfill({response, body: html});
    });
    await page.goto(FIXTURE);
    await page.locator('.organization-row:visible').first().click();
    await expect(page.getByTestId('company-detail-url').getByRole('link')).toHaveText(LONG_ADDRESS);
}

test('keyboard focus shows the whole of a cut web address and moves nothing', async ({page}) => {
    await page.setViewportSize({width: 1280, height: 900});
    await openWithLongWebsite(page);
    await narrowMain(page, 520);
    const link = page.getByTestId('company-detail-url').getByRole('link');
    const full = page.locator('.company-view-url-full');
    expect(await link.evaluate((node) => node.scrollWidth > node.clientWidth), 'the link is cut').toBe(true);
    await expect(full).toBeHidden();
    const card = page.locator('[data-testid="company-view"] .popup-details-scores');
    const before = (await card.boundingBox())!;
    // Tab order decides what is focus-visible, so reach the link by keyboard.
    await page.getByTestId('company-view').locator('h2').first().focus();
    for (let i = 0; i < 12 && !await link.evaluate((node) => node === document.activeElement); i++) {
        await page.keyboard.press('Tab');
    }
    await expect(link).toBeFocused();
    await expect(full).toBeVisible();
    await expect(full).toHaveText(LONG_ADDRESS);
    expect(await full.evaluate((node) => node.scrollWidth <= node.clientWidth), 'nothing of it is cut').toBe(true);
    expect((await card.boundingBox())!.y).toBeCloseTo(before.y, 0);
});

test('at a phone width a long web address is whole, in the height of one line', async ({page}) => {
    await page.setViewportSize({width: 375, height: 812});
    await openWithLongWebsite(page);
    const link = page.getByTestId('company-detail-url').getByRole('link');
    const found = await link.evaluate((node) => ({
        cut: node.scrollWidth > node.clientWidth,
        height: node.getBoundingClientRect().height,
        item: node.closest('li')!.getBoundingClientRect().height,
    }));
    expect(found.cut).toBe(false);
    expect(found.item).toBeLessThanOrEqual(29);
    expect(found.height).toBeGreaterThanOrEqual(27);
});

// An ordinary website address (20 to 24 characters) is whole at 1080px, a 10.2-inch iPad held sideways.
const ORDINARY_ADDRESS = 'www.mammoth-commerce.com';

async function openWithWebsite(page: Page, org: Record<string, unknown>, evidence: 'loads' | 'fails'): Promise<void> {
    await page.route('**/api/**', (route) => {
        const path = new URL(route.request().url()).pathname;
        if (/\/api\/organizations\/\d+\/$/.test(path)) {
            return route.fulfill(json({id: 1, name: 'Acme Robotics', funding_round: 'X', rto_policy: 'H',
                url: `https://${ORDINARY_ADDRESS}`, accelerated_vesting: false, avg_scores: [], ...org}));
        }
        if (path.endsWith('/provenance/') && evidence === 'loads') {
            // Both facts conflicting: the two longest badges.
            return route.fulfill(json({
                organization_id: 1, latest_observation: null, unverified_fields: [], pending_review: [],
                review_by_field: {funding_round: 'conflicted', rto_policy: 'conflicted'}, displayed_values: {},
                fields: ['funding_round', 'rto_policy'].map((key) => fact(key, {review: 'conflicted'})),
                summary: {verified: 2, stale: 0, unknown: 0, total: 2, fact_coverage: 2, last_verified_at: null,
                    pending_review: 0},
            }));
        }
        return route.fulfill({status: path.endsWith('/provenance/') ? 500 : 404, body: ''});
    });
    await page.route(`**${FIXTURE}*`, async (route) => {
        const response = await route.fetch();
        const html = (await response.text()).replace(/"(url|funding_round|rto_policy)":\s*"[^"]*",?/g, '');
        await route.fulfill({response, body: html});
    });
    await page.goto(FIXTURE);
    await page.locator('.organization-row:visible').first().click();
    await expect(page.getByTestId('company-detail-url').getByRole('link')).toHaveText(ORDINARY_ADDRESS);
}

/** Neither cut nor broken onto a second line. */
async function expectWholeAddress(page: Page): Promise<void> {
    const found = await page.getByTestId('company-detail-url').getByRole('link').evaluate((link) => {
        const range = document.createRange();
        range.selectNodeContents(link);
        return {cut: link.scrollWidth - link.clientWidth,
            lines: new Set([...range.getClientRects()].map((box) => Math.round(box.top))).size};
    });
    expect(found).toEqual({cut: 0, lines: 1});
}

for (const touch of [false, true]) {
    test.describe(touch ? 'on touch' : 'with a mouse', () => {
        test.use({hasTouch: touch});
        test(`an ordinary web address beside two long badges is whole at 1080px${touch ? ' on touch' : ''}`, async ({page}) => {
            await page.setViewportSize({width: 1080, height: 810});
            await openWithWebsite(page, {}, 'loads');
            await expect(page.getByTestId('company-view').locator('.company-view-details .evidence-badge')).toHaveCount(2);
            await expectWholeAddress(page);
        });
    });
}

test('an ordinary web address is whole when the evidence request fails', async ({page}) => {
    // A view of 31 to 43rem: funding round and office policy share a row above the website.
    await page.setViewportSize({width: 900, height: 800});
    await openWithWebsite(page, {}, 'fails');
    await expectWholeAddress(page);
});

test('an ordinary web address is whole with no funding round or office policy', async ({page}) => {
    await page.setViewportSize({width: 900, height: 800});
    await openWithWebsite(page, {funding_round: '', rto_policy: ''}, 'loads');
    await expect(page.getByTestId('company-detail-funding_round')).toHaveCount(0);
    await expect(page.getByTestId('company-detail-rto_policy')).toHaveCount(0);
    await expectWholeAddress(page);
});
