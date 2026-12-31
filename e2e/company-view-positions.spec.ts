// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
// The score card and the main button stay put while a company loads (issue
// #619a): measured while loading, after the record and after the evidence, on
// the shapes that used to move them.
import {test, expect, Page, Route} from '@playwright/test';

const FIXTURE = '/e2e/fixtures/organization-popup.html';
const json = (body: unknown) => ({status: 200, contentType: 'application/json', body: JSON.stringify(body)});
const DIMENSIONS = ['Culture', 'Leadership', 'Lifecycle and Financials', 'Product and Mission', 'RTO and Work Hours',
    'Reputation', 'Tech Stack', 'Total Compensation'];

const record = (id: number, dimensions: number) => ({
    id, name: 'Acme Robotics', funding_round: 'P', rto_policy: 'H', type: 'C', url: 'https://www.opentable.com',
    accelerated_vesting: false, gives_ratings: false,
    avg_scores: DIMENSIONS.slice(0, dimensions).map((name) => ({type__name: name, avg_score: 4.5})),
});

const fact = (key: string, value: string, extra: Record<string, unknown> = {}) => ({
    field_key: key, value, source_domain: 'www.opentable.com', source_url: 'https://www.opentable.com/',
    observed_at: '2026-11-20T00:00:00Z', last_checked_at: null, last_verified_at: '2026-11-20T00:00:00Z',
    last_successful_fetch_at: null, last_changed_at: null, stale: false, status: 'verified', review: 'none',
    state: 'accepted', policy_days: 180, scope: {}, agrees_with_displayed: true, ...extra,
});

const provenance = (pending: number, fields: ReturnType<typeof fact>[]) => ({
    organization_id: 1, organization_modified: null, organization_created: null, latest_observation: null,
    fields, unverified_fields: [], displayed_values: {funding_round: 'Public', rto_policy: 'Hybrid'},
    pending_review: pending ? [{field_key: 'rto_policy', review: 'pending', observed_at: '2026-11-20T00:00:00Z',
        source_domain: 'www.opentable.com', observed_value: 'Remote'}] : [],
    review_by_field: pending ? {rto_policy: 'pending'} : {},
    summary: {verified: 2, stale: 0, unknown: 5, total: 7, fact_coverage: 2,
        last_verified_at: '2026-11-20T00:00:00Z', pending_review: pending},
});

// Two sourced values that do not certify the shown ones: one covers only the US.
const DISAGREEING = [
    fact('funding_round', 'Public', {scope: {countries: ['US']}, agrees_with_displayed: null}),
    fact('rto_policy', 'Remote-first', {agrees_with_displayed: false}),
];
const AGREEING = [fact('funding_round', 'Public'), fact('rto_policy', 'Hybrid')];

interface Shape {
    name: string;
    width: number;
    dimensions: number;
    pending: number;
    fields: ReturnType<typeof fact>[];
    listed: boolean;
    // How far the main button may move; an unlisted company's score rows are not known in advance.
    buttonBudget: number;
}

const SHAPES: Shape[] = [
    ...[1280, 375].map((width) => ({name: 'two source notes', width, dimensions: 1, pending: 0,
        fields: DISAGREEING, listed: true, buttonBudget: 4})),
    {name: 'a pending suggestion', width: 1280, dimensions: 1, pending: 1, fields: AGREEING, listed: true, buttonBudget: 4},
    {name: 'no known name', width: 375, dimensions: 1, pending: 0, fields: AGREEING, listed: false, buttonBudget: 16},
    {name: '8 rated dimensions', width: 375, dimensions: 8, pending: 0, fields: AGREEING, listed: true, buttonBudget: 4},
];

/** The fixture's rows as the ranked list sends them: no address or type, so opening one loads its record. */
async function serveRankedRows(page: Page, dimensions: number): Promise<void> {
    await page.route(`**${FIXTURE}*`, async (route) => {
        const response = await route.fetch();
        const html = (await response.text()).replace(
            /(<script id="organization-data" type="application\/json">)([\s\S]*?)(<\/script>)/,
            (_all, open, data, close) => {
                const rows = JSON.parse(data).map((row: Record<string, unknown>) => ({
                    ...row, url: undefined, type: undefined,
                    rating_dimensions_covered: dimensions, rating_dimensions_total: 9,
                }));
                // The server always lists the ranking presets; the card names the current one.
                return '<div id="organization-list-config" data-current-algorithm-id="1"></div>'
                    + '<script id="ranking-presets" type="application/json">[{"id": 1, "name": "E2E Default"}]</script>'
                    + `${open}${JSON.stringify(rows)}${close}`;
            });
        await route.fulfill({response, body: html});
    });
}

const positions = (page: Page) => page.getByTestId('company-view').evaluate((view) => {
    const top = (selector: string) => view.querySelector(selector)!.getBoundingClientRect().top + window.scrollY;
    return {card: top('.popup-details-scores'), button: top('.popup-company-actions .btn, .company-view-bone--button')};
});

test.describe('company view holds still while it loads (#619a, fixture tier)', () => {
    for (const shape of SHAPES) {
        test(`${shape.name} at ${shape.width}px`, async ({page}) => {
            await page.setViewportSize({width: shape.width, height: 812});
            const held: {record?: Route; evidence?: Route} = {};
            await serveRankedRows(page, shape.dimensions);
            await page.route('**/api/**', async (route) => {
                const path = new URL(route.request().url()).pathname;
                if (/\/api\/organizations\/\d+\/$/.test(path)) held.record = route;
                else if (path.endsWith('/provenance/')) held.evidence = route;
                else if (path.endsWith('/scores/')) await route.fulfill(json({scores: record(1, 1).avg_scores}));
                else await route.fulfill({status: 404, body: ''});
            });
            await page.goto(shape.listed ? FIXTURE : `${FIXTURE}?company=999`);
            if (shape.listed) await page.locator('.organization-row:visible').first().click();

            const view = page.getByTestId('company-view');
            await expect(view.getByTestId('company-view-loading')).toBeVisible();
            const loading = await positions(page);

            await expect.poll(() => Boolean(held.record)).toBe(true);
            await held.record!.fulfill(json(record(shape.listed ? 1 : 999, shape.dimensions)));
            await expect(view.getByTestId('company-view-loading')).toHaveCount(0);
            const recorded = await positions(page);

            await expect.poll(() => Boolean(held.evidence)).toBe(true);
            await held.evidence!.fulfill(json(provenance(shape.pending, shape.fields)));
            await expect(view.getByTestId('provenance-section')).toBeVisible();
            const loaded = await positions(page);

            for (const step of [recorded, loaded]) {
                expect(Math.abs(step.card - loading.card), 'score card').toBeLessThanOrEqual(4);
                expect(Math.abs(step.button - loading.button), 'main button').toBeLessThanOrEqual(shape.buttonBudget);
            }
        });
    }
});
