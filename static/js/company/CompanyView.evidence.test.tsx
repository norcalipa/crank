// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
import '@testing-library/jest-dom';
import {render, screen, fireEvent, waitFor} from '@testing-library/react';
import * as React from 'react';

import CompanyView from './CompanyView';
import {CompanyDetailsOrganization, CorrectionSource} from './CompanyDetails';
import {resetWorkspaceForTests} from '../workspace/store';

interface HostProps {
    organization: CompanyDetailsOrganization | null;
    visible?: boolean;
    onClose?: () => void;
    isAuthenticated?: boolean;
    signInUrlTemplate?: string;
    onAsk?: () => void;
    onSuggestCorrection?: (source: CorrectionSource, fieldKey?: string) => void;
}

// CompanyView for a record that is already loaded; `visible={false}` unmounts
// it the way the list does when the results come back.
const CompanyViewHost: React.FC<HostProps> = ({
    organization, visible = true, onClose = () => {}, isAuthenticated, signInUrlTemplate,
    onAsk = () => {}, onSuggestCorrection = () => {},
}) => (organization && visible ? (
    <CompanyView organizationId={organization.id} status="ready" organization={organization}
                 isAuthenticated={isAuthenticated} signInUrlTemplate={signInUrlTemplate}
                 onBack={onClose} onAsk={onAsk} onSuggestCorrection={onSuggestCorrection}/>
) : null);

const organization = {
    id: 1, name: 'Beta Corp', ranking: 1, avg_score: 4, funding_round: 'S', rto_policy: 'R',
    profile_completeness: 50, accelerated_vesting: false, url: 'https://beta.example', public: true,
    avg_scores: [], rating_dimensions_total: 2, rating_dimensions_covered: 1,
};

const field = (key: string, overrides: Record<string, unknown> = {}) => ({
    field_key: key, state: 'accepted',
    value: ({rto_policy: 'Remote', funding_round: 'Seed', accelerated_vesting: 'No'} as Record<string, string>)[key] ?? 'Remote first', source_domain: 'example.com',
    source_url: 'https://example.com/about', observed_at: '2025-01-10T12:00:00Z', scope: {},
    last_checked_at: '2025-01-10T12:00:00Z', last_successful_fetch_at: null, last_changed_at: null,
    last_verified_at: '2025-01-10T12:00:00Z', stale: false, status: 'verified', review: 'none', agrees_with_displayed: true, policy_days: 90,
    ...overrides,
});

const payload = (overrides: Record<string, unknown> = {}) => ({
    organization_id: 1, organization_modified: '2025-03-01T00:00:00Z', organization_created: '2024-06-01T00:00:00Z',
    latest_observation: null, evidence_schema: 3,
    displayed_values: {rto_policy: 'Remote', funding_round: 'Seed', accelerated_vesting: 'No'},
    fields: [field('rto_policy', {status: 'stale', stale: true, review: 'conflicted'})],
    unverified_fields: ['funding_round'],
    pending_review: [{field_key: 'rto_policy', review: 'conflicted', observed_at: '2025-03-01T00:00:00Z',
        source_domain: 'rival.com', observed_value: 'In office'}],
    pending_review_total: 1, pending_review_more: 0, review_by_field: {rto_policy: 'conflicted'},
    summary: {verified: 0, stale: 1, unknown: 6, total: 7, fact_coverage: 1,
        last_verified_at: '2025-01-10T12:00:00Z', pending_review: 1},
    ...overrides,
});

const mockProvenance = (handler: () => Promise<unknown>) => {
    global.fetch = jest.fn().mockImplementation((url: string) =>
        url.includes('/provenance/') ? handler() : Promise.resolve({json: () => Promise.resolve([])}));
};

const ok = (body: unknown) => Promise.resolve({ok: true, json: () => Promise.resolve(body)});

const open = (props: Record<string, unknown> = {}) =>
    render(<CompanyViewHost organization={organization} visible={true} onClose={() => {}} {...props}/>);

describe('CompanyView evidence status (#473)', () => {
    beforeEach(() => {
        resetWorkspaceForTests();
    });

    test('shows coverage, the stale row, the pending-review subsection and a safe source link', async () => {
        mockProvenance(() => ok(payload()));
        open({isAuthenticated: true});
        expect(await screen.findByTestId('coverage-summary')).toBeInTheDocument();
        expect(screen.getByTestId('rating-coverage')).toHaveTextContent('Rated on 1 of 2 dimensions');
        expect(screen.queryByTestId('coverage-rating')).toBeNull();
        expect(screen.getByTestId('last-updated').closest('.evidence-record > div')).toHaveTextContent('Record last edited');
        expect(screen.getByTestId('last-updated-note')).toHaveTextContent('Editing the record does not re-verify facts.');
        expect(screen.getByTestId('field-stale-rto_policy')).toBeInTheDocument();
        expect(screen.getByTestId('field-review-rto_policy')).toHaveTextContent('Conflicting observation');
        const link = screen.getByTestId('field-source-link-rto_policy');
        expect(link).toHaveAttribute('rel', 'noopener noreferrer nofollow');
        expect(link).toHaveAttribute('target', '_blank');
        const pending = screen.getByTestId('pending-review-rto_policy');
        expect(pending).toHaveTextContent('Observed, not verified');
        expect(pending.querySelector('.evidence-badge-verified')).toBeNull();
        expect(screen.getByTestId('field-unverified-funding_round')).toHaveTextContent('Funding Round');
        expect(screen.getByTestId('suggest-correction-field-rto_policy')).toBeInTheDocument();
    });

    test('falls back to the completeness percentage without dimension counts', async () => {
        mockProvenance(() => ok(payload()));
        open({organization: {...organization, rating_dimensions_total: undefined, rating_dimensions_covered: undefined}});
        await screen.findByTestId('coverage-summary');
        expect(screen.getByTestId('rating-coverage')).toHaveTextContent('Rated on 50% of dimensions');
    });

    test('shows the shaped skeleton while loading', async () => {
        mockProvenance(() => new Promise(() => {}));
        open();
        expect(await screen.findByTestId('provenance-loading')).toBeInTheDocument();
    });

    test('empty evidence explains itself and offers the primary action', async () => {
        mockProvenance(() => ok(payload({fields: [], unverified_fields: [], pending_review: [],
            summary: {verified: 0, stale: 0, unknown: 7, total: 7, fact_coverage: 0, last_verified_at: null, pending_review: 0}})));
        open({isAuthenticated: true});
        expect(await screen.findByTestId('evidence-empty')).toBeInTheDocument();
        expect(screen.getByTestId('evidence-empty-action')).toHaveTextContent('Suggest a value');
        expect(screen.queryByTestId('suggest-correction-link')).toBeNull();
    });

    const ROWS: Record<string, string> = {
        'RTO Policy': 'company-detail-rto_policy', 'Funding Round': 'company-detail-funding_round',
        'Accelerated Vesting': 'company-cell-accelerated_vesting',
    };
    const gridRow = (label: string) => screen.getByTestId(ROWS[label]);
    // One badge a fact, so this also proves that nothing sits beside it.
    const onlyBadge = (label: string) => {
        const badges = gridRow(label).querySelectorAll('.evidence-badge');
        expect(badges).toHaveLength(1);
        return badges[0] as HTMLElement;
    };
    // A conflict is said at the fact itself, with the field's name for screen readers.
    const expectConflictAtFact = (label: string) => {
        const badge = onlyBadge(label);
        expect(badge).toHaveClass('evidence-badge-conflicted');
        expect(badge).toHaveTextContent('Conflicting observation');
        expect(badge.querySelector('.visually-hidden')).toHaveTextContent(`${label}:`);
        expect(badge).not.toHaveTextContent('last verified');
    };

    test('the profile grid shows no status until evidence loads, then follows the field evidence', async () => {
        mockProvenance(() => ok(payload({
            fields: [field('rto_policy', {status: 'stale', stale: true, review: 'conflicted'}),
                field('funding_round'), field('accelerated_vesting')],
            unverified_fields: [],
        })));
        open();
        expect(gridRow('RTO Policy').querySelector('.evidence-badge')).toBeNull();
        await screen.findByTestId('coverage-summary');
        // The conflict takes the place of "Stale".
        expectConflictAtFact('RTO Policy');
        expect(gridRow('Funding Round').querySelector('.evidence-badge-verified')).toHaveTextContent('Verified');
        expect(screen.getByTestId('popup-details-grid').querySelector('.evidence-badge-profile')).toBeNull();
    });

    test('the profile grid falls back to Profile data and leaves a pending suggestion to the chip', async () => {
        mockProvenance(() => ok(payload({
            fields: [field('public_status')],
            unverified_fields: ['rto_policy', 'funding_round'],
            pending_review: [{field_key: 'funding_round', review: 'pending', observed_at: '2025-03-01T00:00:00Z',
                source_domain: 'x.example', observed_value: 'Series A'}],
            review_by_field: {funding_round: 'pending'},
        })));
        open();
        await screen.findByTestId('coverage-summary');
        expect(gridRow('RTO Policy').querySelector('.evidence-badge-profile')).toHaveTextContent('Profile data');
        const funding = gridRow('Funding Round');
        expect(funding.querySelector('.evidence-badge-profile')).not.toBeNull();
        expect(funding.querySelector('.evidence-badge-pending')).toBeNull();
        // Said once, by the chip.
        expect(screen.getByTestId('popup-details-grid').textContent!.split('Pending review')).toHaveLength(2);
        expect(screen.getByTestId('company-view-chips')).toHaveTextContent('Pending review');
    });

    test.each([false, true])('after an accepted correction the grid does not certify the profile value it contradicts (conflict: %s)', async (conflict) => {
        mockProvenance(() => ok(payload({
            fields: [field('rto_policy', {value: 'Hybrid', agrees_with_displayed: false})],
            unverified_fields: [], pending_review: [], review_by_field: conflict ? {rto_policy: 'conflicted'} : {},
        })));
        open();
        await screen.findByTestId('coverage-summary');
        const rto = gridRow('RTO Policy');
        if (conflict) expectConflictAtFact('RTO Policy');
        else expect(onlyBadge('RTO Policy')).toHaveTextContent('Profile data');
        const note = screen.getByTestId('profile-differs-rto_policy');
        expect(note).toHaveTextContent('RTO Policy: source says “Hybrid” (see Field evidence)');
        // Under the fact cells, not in the details row above the score card.
        expect(rto).not.toContainElement(note);
        expect(screen.getByTestId('company-source-notes')).toContainElement(note);
    });

    test('a source that says the same words but covers part of the company says so under the cells', async () => {
        mockProvenance(() => ok(payload({
            fields: [field('rto_policy', {scope: {countries: ['US']}, agrees_with_displayed: false})],
            unverified_fields: [], pending_review: [], review_by_field: {},
        })));
        open();
        await screen.findByTestId('coverage-summary');
        expect(screen.getByTestId('profile-differs-rto_policy'))
            .toHaveTextContent('RTO Policy: Source covers US only (see Field evidence)');
    });

    test('the sourced-value note clips a long free-text evidence value', async () => {
        const long = 'Remote-first company with offices in several cities and a long policy statement';
        mockProvenance(() => ok(payload({
            fields: [field('rto_policy', {value: long, agrees_with_displayed: false})], unverified_fields: [], pending_review: [],
        })));
        open();
        await screen.findByTestId('coverage-summary');
        const note = screen.getByTestId('profile-differs-rto_policy');
        expect(note).toHaveTextContent('source says “Remote-first company with offices in several cities and a l…”');
        expect(note).not.toHaveTextContent('statement');
    });

    test('Accelerated Vesting shows its stale and conflicting state in the grid', async () => {
        mockProvenance(() => ok(payload({
            fields: [field('accelerated_vesting', {status: 'stale', stale: true, review: 'conflicted'})],
            unverified_fields: [], pending_review: [], review_by_field: {accelerated_vesting: 'conflicted'},
        })));
        open();
        await screen.findByTestId('coverage-summary');
        expectConflictAtFact('Accelerated Vesting');
    });

    test('Accelerated Vesting without evidence falls back to Profile data and matches boolean-ish evidence values', async () => {
        mockProvenance(() => ok(payload({fields: [], unverified_fields: ['accelerated_vesting']})));
        open();
        await screen.findByTestId('coverage-summary');
        expect(gridRow('Accelerated Vesting').querySelector('.evidence-badge-profile')).not.toBeNull();
    });

    test('the grid trusts the server agreement flag, not the text of the evidence value', async () => {
        mockProvenance(() => ok(payload({
            fields: [field('accelerated_vesting', {value: '1', agrees_with_displayed: true})],
            unverified_fields: [], pending_review: [],
            displayed_values: {accelerated_vesting: 'Yes'},
        })));
        open({organization: {...organization, accelerated_vesting: true}});
        await screen.findByTestId('coverage-summary');
        const vesting = gridRow('Accelerated Vesting');
        expect(vesting.querySelector('.evidence-badge-verified')).not.toBeNull();
        expect(screen.queryByTestId('profile-differs-accelerated_vesting')).toBeNull();
    });

    test.each([
        ['RTO Policy', 'rto_policy', 'Remote-first', {rto_policy: 'Remote'}, false],
        ['RTO Policy', 'rto_policy', 'Remote-first', {rto_policy: 'Remote'}, true],
        ['Funding Round', 'funding_round', 'Seed', {funding_round: 'Seed'}, false],
        ['Accelerated Vesting', 'accelerated_vesting', 'No', {accelerated_vesting: 'No'}, false],
    ])('%s: a flag computed for another profile value than the grid shows is not honored', async (
        label, key, evidence, provenanceShown, conflict,
    ) => {
        const listCodes: Record<string, unknown> = {rto_policy: 'H', funding_round: 'A', accelerated_vesting: true};
        mockProvenance(() => ok(payload({
            fields: [field(key, {value: evidence, agrees_with_displayed: true})],
            unverified_fields: [], pending_review: [], displayed_values: provenanceShown,
            review_by_field: conflict ? {[key]: 'conflicted'} : {},
        })));
        open({organization: {...organization, [key]: listCodes[key]}});
        await screen.findByTestId('coverage-summary');
        if (conflict) expectConflictAtFact(label);
        else expect(onlyBadge(label)).toHaveTextContent('Profile data');
        expect(screen.getByTestId(`profile-differs-${key}`)).toHaveTextContent(`source says “${evidence}”`);
    });

    test('a payload without displayed_values never certifies the grid value', async () => {
        mockProvenance(() => ok(payload({
            fields: [field('rto_policy', {agrees_with_displayed: true})],
            unverified_fields: [], pending_review: [], displayed_values: undefined,
        })));
        open();
        await screen.findByTestId('coverage-summary');
        expect(gridRow('RTO Policy').querySelector('.evidence-badge-verified')).toBeNull();
        expect(screen.getByTestId('profile-differs-rto_policy')).toBeInTheDocument();
    });

    test('the neutral note, not a badge, shows when the server leaves agreement undetermined (null)', async () => {
        mockProvenance(() => ok(payload({
            fields: [field('accelerated_vesting', {value: 'Yes, double-trigger', agrees_with_displayed: null})],
            unverified_fields: [], pending_review: [],
        })));
        open();
        await screen.findByTestId('coverage-summary');
        const vesting = gridRow('Accelerated Vesting');
        expect(vesting.querySelector('.evidence-badge-verified')).toBeNull();
        expect(vesting.querySelector('.evidence-badge-profile')).toHaveTextContent('Profile data');
        expect(screen.getByTestId('profile-differs-accelerated_vesting'))
            .toHaveTextContent('source says “Yes, double-trigger”');
    });

    test('a field without the agreement flag (older cached payload) never certifies the profile value', async () => {
        mockProvenance(() => ok(payload({
            fields: [field('accelerated_vesting', {agrees_with_displayed: undefined})],
            unverified_fields: [], pending_review: [],
        })));
        open();
        await screen.findByTestId('coverage-summary');
        expect(gridRow('Accelerated Vesting').querySelector('.evidence-badge-verified')).toBeNull();
        expect(gridRow('Accelerated Vesting').querySelector('.evidence-badge-profile')).not.toBeNull();
    });

    test('two open claims on one field are listed separately, each with its own value and source', async () => {
        mockProvenance(() => ok(payload({
            fields: [field('rto_policy', {review: 'conflicted'})], unverified_fields: [],
            pending_review: [
                {field_key: 'rto_policy', review: 'pending', observed_at: '2025-03-01T00:00:00Z',
                    source_domain: 'p.test', observed_value: 'Hybrid'},
                {field_key: 'rto_policy', review: 'conflicted', observed_at: '2025-02-01T00:00:00Z',
                    source_domain: 'jobs.p.test', observed_value: 'Remote'},
            ],
        })));
        open();
        await screen.findByTestId('coverage-summary');
        const [first, second] = screen.getAllByTestId('pending-review-rto_policy');
        expect(first).toHaveTextContent('Pending review');
        expect(first).toHaveTextContent('p.test');
        expect(first).toHaveTextContent('“Hybrid”');
        expect(second).toHaveTextContent('Conflicting observation');
        expect(second).toHaveTextContent('jobs.p.test');
        expect(second).toHaveTextContent('“Remote”');
        expect(second).not.toHaveTextContent('“Hybrid”');
    });

    test('a field with a pending and a conflicting claim and no evidence row shows the conflict in the grid', async () => {
        mockProvenance(() => ok(payload({
            fields: [], unverified_fields: ['rto_policy'],
            pending_review: [
                {field_key: 'rto_policy', review: 'pending', observed_at: '2025-03-01T00:00:00Z',
                    source_domain: 'p.test', observed_value: 'Hybrid'},
                {field_key: 'rto_policy', review: 'conflicted', observed_at: '2025-02-01T00:00:00Z',
                    source_domain: 'jobs.p.test', observed_value: 'Remote'},
            ],
            review_by_field: {rto_policy: 'conflicted'},
        })));
        open();
        await screen.findByTestId('coverage-summary');
        expect(gridRow('RTO Policy').querySelector('.evidence-badge-conflicted')).not.toBeNull();
    });

    test('a capped pending list says how many more exist, and the grid still shows a conflict that was cut', async () => {
        mockProvenance(() => ok(payload({
            fields: [], unverified_fields: ['rto_policy'],
            pending_review: [{field_key: 'rto_policy', review: 'pending', observed_at: '2025-03-01T00:00:00Z',
                source_domain: 'p.test', observed_value: 'Hybrid'}],
            pending_review_total: 41, pending_review_more: 40, review_by_field: {rto_policy: 'conflicted'},
        })));
        open();
        await screen.findByTestId('coverage-summary');
        expect(screen.getByTestId('pending-review-more')).toHaveTextContent('and 40 more not shown');
        expect(gridRow('RTO Policy').querySelector('.evidence-badge-conflicted')).not.toBeNull();
    });

    test('a complete pending list shows no more-indicator', async () => {
        mockProvenance(() => ok(payload()));
        open();
        await screen.findByTestId('coverage-summary');
        expect(screen.queryByTestId('pending-review-more')).toBeNull();
    });

    test('null check-history timestamps read Never, not Unknown', async () => {
        mockProvenance(() => ok(payload({
            fields: [field('rto_policy', {last_verified_at: null, last_checked_at: null})],
            unverified_fields: [], pending_review: [],
        })));
        open();
        const row = await screen.findByTestId('field-evidence-rto_policy');
        const history = row.querySelector('.evidence-history') as HTMLElement;
        expect(history).toHaveTextContent('Last checkedNever');
        expect(history).toHaveTextContent('Last successful fetchNever');
        expect(history).toHaveTextContent('Last changedNever');
        expect(history).toHaveTextContent('Last verifiedNever');
        expect(history).not.toHaveTextContent('Unknown');
        expect(row).toHaveTextContent('Never verified');
    });

    test('rating coverage stays in the score card while evidence loads and after it fails', async () => {
        const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        mockProvenance(() => Promise.resolve({ok: false, status: 503, json: () => Promise.resolve({})}));
        open();
        expect(screen.getByTestId('rating-coverage')).toHaveTextContent('Rated on 1 of 2 dimensions');
        await screen.findByTestId('provenance-unavailable');
        expect(screen.getByTestId('rating-coverage')).toHaveTextContent('Rated on 1 of 2 dimensions');
        consoleSpy.mockRestore();
    });

    test.each([false, true])('the profile grid derives status from stale when the payload has no status (conflict: %s)', async (conflict) => {
        mockProvenance(() => ok(payload({
            fields: [field('rto_policy', {status: undefined, stale: true, review: undefined}),
                field('funding_round', {status: undefined})],
            unverified_fields: [], pending_review: [], review_by_field: conflict ? {rto_policy: 'conflicted'} : {},
        })));
        open();
        await screen.findByTestId('coverage-summary');
        if (conflict) expectConflictAtFact('RTO Policy');
        else expect(onlyBadge('RTO Policy')).toHaveClass('evidence-badge-stale');
        expect(onlyBadge('Funding Round')).toHaveClass('evidence-badge-verified');
    });

    test('the no-observation note drops the curated-data claim when evidence exists', async () => {
        mockProvenance(() => ok(payload()));
        open();
        expect(await screen.findByTestId('no-observation')).toHaveTextContent(/^No crawl observations recorded\.$/);
    });

    test('the no-observation note keeps the curated-data sentence with no evidence', async () => {
        mockProvenance(() => ok(emptyPayload()));
        open();
        expect(await screen.findByTestId('no-observation')).toHaveTextContent('Data is curated from submitted reviews.');
    });

    test('a failed provenance request shows an alert with Retry that refetches', async () => {
        const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        let calls = 0;
        mockProvenance(() => {
            calls += 1;
            return calls === 1 ? Promise.resolve({ok: false, status: 503, json: () => Promise.resolve({})}) : ok(payload());
        });
        open();
        const alert = await screen.findByTestId('provenance-unavailable');
        expect(alert).toHaveAttribute('role', 'alert');
        expect(alert).toHaveTextContent('Evidence unavailable — try again');
        fireEvent.click(screen.getByTestId('provenance-retry'));
        expect(await screen.findByTestId('coverage-summary')).toBeInTheDocument();
        expect(screen.queryByTestId('provenance-unavailable')).toBeNull();
        expect(calls).toBe(2);
        await waitFor(() => expect(consoleSpy).toHaveBeenCalled());
        consoleSpy.mockRestore();
    });

    test('Retry keeps focus in the view through the reload and returns to Retry when it fails again', async () => {
        const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        let calls = 0;
        mockProvenance(() => {
            calls += 1;
            return Promise.resolve({ok: false, status: 503, json: () => Promise.resolve({})});
        });
        open();
        const retry = await screen.findByTestId('provenance-retry');
        expect(retry).not.toHaveFocus();
        fireEvent.click(retry);
        expect(screen.getByRole('heading', {name: /Data Freshness/})).toHaveFocus();
        await waitFor(() => expect(calls).toBe(2));
        await waitFor(() => expect(screen.getByTestId('provenance-retry')).toHaveFocus());
        consoleSpy.mockRestore();
    });

    test('a first failure for another company never steals focus after an earlier Retry', async () => {
        const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        mockProvenance(() => Promise.resolve({ok: false, status: 503, json: () => Promise.resolve({})}));
        const alpha = {...organization, id: 1, name: 'Alpha'};
        const beta = {...organization, id: 2, name: 'Beta'};
        const view = render(<CompanyViewHost organization={alpha} visible={true} onClose={() => {}}/>);
        fireEvent.click(await screen.findByTestId('provenance-retry'));
        await waitFor(() => expect(screen.getByTestId('provenance-retry')).toHaveFocus());
        view.rerender(<CompanyViewHost organization={alpha} visible={false} onClose={() => {}}/>);
        view.rerender(<CompanyViewHost organization={beta} visible={true} onClose={() => {}}/>);
        const retry = await screen.findByTestId('provenance-retry');
        await waitFor(() => expect((global.fetch as jest.Mock).mock.calls.length).toBe(3));
        expect(retry).not.toHaveFocus();
        consoleSpy.mockRestore();
    });

    test('a Retry abandoned by closing does not leak its focus request to the next company', async () => {
        const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        let calls = 0;
        let release: (value: unknown) => void = () => {};
        mockProvenance(() => {
            calls += 1;
            if (calls === 2) return new Promise(resolve => { release = resolve; });
            return Promise.resolve({ok: false, status: 503, json: () => Promise.resolve({})});
        });
        const alpha = {...organization, id: 1, name: 'Alpha'};
        const beta = {...organization, id: 2, name: 'Beta'};
        const view = render(<CompanyViewHost organization={alpha} visible={true} onClose={() => {}}/>);
        fireEvent.click(await screen.findByTestId('provenance-retry'));
        view.rerender(<CompanyViewHost organization={alpha} visible={false} onClose={() => {}}/>);
        release({ok: false, status: 503, json: () => Promise.resolve({})});
        view.rerender(<CompanyViewHost organization={beta} visible={true} onClose={() => {}}/>);
        const retry = await screen.findByTestId('provenance-retry');
        await waitFor(() => expect(calls).toBe(3));
        expect(retry).not.toHaveFocus();
        consoleSpy.mockRestore();
    });

    test('the loading score table reserves one row per covered rating dimension', () => {
        global.fetch = jest.fn().mockImplementation(() => new Promise(() => {}));
        const {avg_scores: _omit, ...withoutScores} = organization as Record<string, unknown>;
        open({organization: {...withoutScores, rating_dimensions_covered: 3, rating_dimensions_total: 5}});
        const table = screen.getByTestId('scores-loading');
        expect(table).toHaveAttribute('aria-busy', 'true');
        expect(table.querySelectorAll('tr')).toHaveLength(3);
        expect(table.querySelectorAll('tr')[0]).toHaveTextContent('Loading scores...');
        expect(table.querySelectorAll('tr')[1]).not.toHaveTextContent('Loading');
    });

    test('the loading score table keeps one row without rating coverage', () => {
        global.fetch = jest.fn().mockImplementation(() => new Promise(() => {}));
        const {avg_scores: _omit, rating_dimensions_covered: _c, rating_dimensions_total: _t, ...bare} =
            organization as Record<string, unknown>;
        open({organization: bare});
        expect(screen.getByTestId('scores-loading').querySelectorAll('tr')).toHaveLength(1);
    });

    const emptyPayload = () => payload({fields: [], unverified_fields: [], pending_review: [],
        summary: {verified: 0, stale: 0, unknown: 7, total: 7, fact_coverage: 0, last_verified_at: null, pending_review: 0}});

    test('the empty-state action opens the correction flow when signed in', async () => {
        const onSuggestCorrection = jest.fn();
        mockProvenance(() => ok(emptyPayload()));
        open({isAuthenticated: true, onSuggestCorrection});
        fireEvent.click(await screen.findByTestId('evidence-empty-action'));
        expect(onSuggestCorrection).toHaveBeenCalledWith('company_details');
    });

    test('signed out, the empty state has no action of its own: the view\'s one sign-in button covers it', async () => {
        mockProvenance(() => ok(emptyPayload()));
        open({signInUrlTemplate: '/accounts/login/?next=/c/__COMPANY_ID__/'});
        await screen.findByTestId('coverage-summary');
        expect(screen.queryByTestId('evidence-empty-action')).not.toBeInTheDocument();
        expect(screen.getByTestId('company-sign-in-cta')).toHaveAttribute('href', '/accounts/login/?next=/c/1/');
    });
});
