// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
import '@testing-library/jest-dom';
import {act, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import * as fs from 'fs';
import * as path from 'path';
import * as React from 'react';

import CompanyView from './CompanyView';
import CompanyDetails, {CompanyDetailsOrganization, sourceLimitWords} from './CompanyDetails';
import {getWorkspaceSnapshot, resetWorkspaceForTests} from '../workspace/store';

const company = (id: number, overrides: Partial<CompanyDetailsOrganization> = {}): CompanyDetailsOrganization => ({
    id, name: `Company ${id}`, ranking: id, avg_score: 4.2, funding_round: 'S', rto_policy: 'R',
    profile_completeness: 85, accelerated_vesting: true, type: 'C', url: `https://company-${id}.example`,
    gives_ratings: true, public: true,
    ...overrides,
});

const provenance = (id: number, overrides: Record<string, unknown> = {}) => ({
    organization_id: id, organization_modified: '2025-01-15T10:00:00Z', organization_created: '2024-06-01T00:00:00Z',
    latest_observation: null,
    fields: [{
        field_key: 'rto_policy', state: 'accepted', value: 'Remote first', source_domain: 'example.com',
        observed_at: '2025-01-10T12:00:00Z', scope: {}, last_checked_at: null, last_successful_fetch_at: null,
        last_changed_at: null, last_verified_at: '2025-01-10T12:00:00Z', stale: false,
    }],
    unverified_fields: ['funding_round'],
    ...overrides,
});

type Reply = {ok: boolean; status: number; json: () => Promise<unknown>};
const reply = (body: unknown, status = 200): Reply => (
    {ok: status < 400, status, json: () => Promise.resolve(body)}
);

// One answer per URL fragment; the first fragment found in the URL wins.
const mockFetch = (routes: Array<[string, Reply | Promise<Reply>]>) => {
    global.fetch = jest.fn().mockImplementation((url: string) => {
        const route = routes.find(([fragment]) => url.includes(fragment));
        return route ? Promise.resolve(route[1]) : Promise.reject(new Error(`Fetch not mocked: ${url}`));
    });
};

// Every module reachable through static or dynamic imports, as paths relative
// to static/js, and every package imported along the way (the same walk as
// workspace/bundleIsolation.test.ts).
const JS_ROOT = path.resolve(__dirname, '..');
const IMPORT_RE = /(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|import\s+['"]([^'"]+)['"]/g;

const resolveModule = (from: string, spec: string): string | null => {
    const base = path.resolve(path.dirname(from), spec);
    const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`,
        path.join(base, 'index.ts'), path.join(base, 'index.tsx')];
    return candidates.find(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile()) ?? null;
};

const reachable = (entry: string): {files: string[]; packages: string[]} => {
    const seen = new Set<string>();
    const packages = new Set<string>();
    const queue = [entry];
    while (queue.length) {
        const file = queue.pop() as string;
        if (seen.has(file)) continue;
        seen.add(file);
        for (const match of fs.readFileSync(file, 'utf8').matchAll(IMPORT_RE)) {
            const spec = match[1] || match[2] || match[3];
            if (!spec.startsWith('.')) {
                packages.add(spec);
                continue;
            }
            const resolved = resolveModule(file, spec);
            if (resolved) queue.push(resolved);
        }
    }
    return {
        files: Array.from(seen).map(file => path.relative(JS_ROOT, file).split(path.sep).join('/')).sort(),
        packages: Array.from(packages).sort(),
    };
};

const loaded = () => waitFor(() => {
    expect(screen.queryByTestId('scores-loading')).not.toBeInTheDocument();
    expect(screen.queryByTestId('provenance-loading')).not.toBeInTheDocument();
});

describe('CompanyDetails', () => {
    let errorSpy: jest.SpyInstance;

    beforeEach(() => {
        errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        mockFetch([
            ['/api/organizations/1/scores/', reply([{type__name: 'Culture', avg_score: 4.5}])],
            ['/api/organizations/1/provenance/', reply(provenance(1))],
            ['/api/company-corrections/', reply({corrections: []})],
        ]);
    });

    afterEach(() => {
        document.getElementById('assistant-workspace')?.remove();
        errorSpy.mockRestore();
    });

    const renderDetails = (props: Partial<React.ComponentProps<typeof CompanyDetails>> = {}) => {
        const onAsk = jest.fn();
        const onSuggestCorrection = jest.fn();
        const view = render(
            <CompanyDetails organization={company(1)} isAuthenticated onAsk={onAsk}
                            onSuggestCorrection={onSuggestCorrection} {...props}/>
        );
        return {...view, onAsk, onSuggestCorrection};
    };

    const addWorkspaceHost = () => {
        const host = document.createElement('div');
        host.id = 'assistant-workspace';
        document.body.appendChild(host);
    };

    test('renders the content in place, without a dialog, an overlay or a portal', async () => {
        const {container} = renderDetails();
        await loaded();

        // Everything is inside the element it was rendered into.
        expect(container.firstElementChild).toHaveClass('card-body');
        expect(container).toContainElement(screen.getByTestId('company-handoff-actions'));
        expect(container).toContainElement(screen.getByTestId('popup-details-grid'));
        expect(container).toContainElement(screen.getByTestId('popup-details-score-card'));
        expect(container).toContainElement(screen.getByTestId('provenance-section'));
        expect(screen.getByText('Culture')).toBeInTheDocument();
        expect(screen.getByRole('heading', {name: 'Data Freshness & Sources'})).toBeInTheDocument();

        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(document.querySelector('[aria-modal]')).toBeNull();
        expect(document.querySelector('.popup-overlay')).toBeNull();
        expect(screen.queryByRole('button', {name: 'Close'})).not.toBeInTheDocument();
        // No background lock: nothing outside the content was made inert.
        expect(document.querySelector('[inert]')).toBeNull();
        expect(document.documentElement.style.overflow).toBe('');
    });

    test('the sections keep the order they have in the dialog', async () => {
        const {container} = renderDetails();
        await loaded();

        const ids = Array.from(container.querySelectorAll('[data-testid]'))
            .map(node => node.getAttribute('data-testid'));
        const order = ['popup-details-grid', 'company-view-meta', 'popup-details-score-card', 'rating-coverage',
            'company-handoff-actions', 'company-chat-cta', 'provenance-section', 'last-updated',
            'added-to-catalog', 'no-observation', 'suggest-correction-link'];
        expect(ids.filter(id => order.includes(id as string))).toEqual(order);
    });

    test('the module graph of the content reaches neither the modal lock nor a portal', () => {
        const graph = reachable(path.resolve(__dirname, 'CompanyDetails.tsx'));

        expect(graph.files).toContain('company/useCompanyData.ts');
        expect(graph.files.length).toBeGreaterThan(2);
        expect(graph.files).not.toContain('modalIsolation.ts');
        expect(graph.packages).toContain('react');
        expect(graph.packages).not.toContain('react-dom');
        for (const file of graph.files) {
            expect(fs.readFileSync(path.join(JS_ROOT, file), 'utf8')).not.toContain('createPortal');
        }
    });

    test('the same walk does find the modal lock and the portal from a real dialog', () => {
        const graph = reachable(path.join(JS_ROOT, 'CompanyCorrectionForm.tsx'));

        expect(graph.files).toContain('modalIsolation.ts');
    });

    test('the view around the content reaches neither the modal lock nor a portal', () => {
        const graph = reachable(path.resolve(__dirname, 'CompanyView.tsx'));

        expect(graph.files).toContain('company/CompanyDetails.tsx');
        expect(graph.files).not.toContain('modalIsolation.ts');
        expect(graph.packages).not.toContain('react-dom');
    });

    test('a plain click on Ask calls onAsk and prevents the navigation', async () => {
        addWorkspaceHost();
        const {onAsk} = renderDetails();
        await loaded();

        const link = screen.getByTestId('company-chat-cta');
        expect(link).toHaveAttribute('href', '/chat/?company=1');
        const notPrevented = fireEvent.click(link);

        expect(onAsk).toHaveBeenCalledTimes(1);
        expect(notPrevented).toBe(false);
    });

    test.each([
        ['at the limit', 'N'.repeat(40), 'N'.repeat(40)],
        ['over the limit', 'N'.repeat(41), 'this company'],
    ])('the Ask label keeps the name or says "this company" (%s)', async (_label, name, shown) => {
        renderDetails({organization: company(1, {name})});
        await loaded();
        expect(screen.getByTestId('company-chat-cta')).toHaveTextContent(`Ask the assistant about ${shown}`);
        expect(screen.getByTestId('company-chat-cta')).not.toHaveClass('btn-sm');
    });

    test.each([
        ['at the limit', 'S'.repeat(40), 'S'.repeat(40)],
        ['over the limit', 'S'.repeat(41), 'this company'],
    ])('the signed-out button follows the same rule (%s)', async (_label, name, shown) => {
        renderDetails({
            organization: company(1, {name}), isAuthenticated: false,
            signInUrlTemplate: '/accounts/login/?next=%2F%3Fcompany%3D__COMPANY_ID__',
        });
        await loaded();
        expect(screen.getByTestId('company-sign-in-cta')).toHaveTextContent('Sign in to see your fit and open jobs');
        expect(screen.getByTestId('company-sign-in-cta')).not.toHaveClass('btn-sm');
    });

    test('Not ranked is plain text and the empty score line is the muted one', async () => {
        renderDetails({organization: company(1, {ranking: undefined, avg_score: undefined, avg_scores: []})});
        await loaded();
        expect(screen.getByTestId('not-ranked')).not.toHaveClass('text-muted');
        await waitFor(() => expect(screen.getByTestId('no-scores')).toHaveClass('text-muted'));
    });

    test('Ask stays a plain link for modified clicks and without the workspace host', async () => {
        const {onAsk} = renderDetails();
        await loaded();
        const link = screen.getByTestId('company-chat-cta');

        // No workspace host on the page.
        expect(fireEvent.click(link)).toBe(true);

        addWorkspaceHost();
        expect(fireEvent.click(link, {metaKey: true})).toBe(true);
        expect(fireEvent.click(link, {ctrlKey: true})).toBe(true);
        expect(fireEvent.click(link, {shiftKey: true})).toBe(true);
        expect(fireEvent.click(link, {altKey: true})).toBe(true);
        expect(fireEvent.click(link, {button: 1})).toBe(true);

        expect(onAsk).not.toHaveBeenCalled();
    });

    test('a click something else already handled is left alone', async () => {
        addWorkspaceHost();
        const onAsk = jest.fn();
        render(
            <div onClickCapture={event => event.preventDefault()}>
                <CompanyDetails organization={company(1)} isAuthenticated onAsk={onAsk}
                                onSuggestCorrection={jest.fn()}/>
            </div>
        );
        await loaded();

        fireEvent.click(screen.getByTestId('company-chat-cta'));

        expect(onAsk).not.toHaveBeenCalled();
    });

    test('each correction trigger calls onSuggestCorrection with its source and field', async () => {
        const {onSuggestCorrection} = renderDetails();
        await loaded();

        fireEvent.click(screen.getByTestId('suggest-correction-link'));
        expect(onSuggestCorrection).toHaveBeenLastCalledWith('company_details');

        fireEvent.click(screen.getByTestId('suggest-correction-field-rto_policy'));
        expect(onSuggestCorrection).toHaveBeenLastCalledWith('company_evidence', 'rto_policy');
        expect(onSuggestCorrection).toHaveBeenCalledTimes(2);
    });

    test('the empty-evidence action calls onSuggestCorrection', async () => {
        mockFetch([
            ['/scores/', reply([])],
            ['/provenance/', reply(provenance(1, {fields: []}))],
            ['/api/company-corrections/', reply({corrections: []})],
        ]);
        const {onSuggestCorrection} = renderDetails();
        await loaded();

        fireEvent.click(screen.getByTestId('evidence-empty-action'));

        expect(onSuggestCorrection).toHaveBeenCalledWith('company_details');
    });

    test('signed out: sign-in links, no correction triggers and no pending-suggestions request', async () => {
        const {onAsk, onSuggestCorrection} = renderDetails({
            isAuthenticated: false,
            signInUrlTemplate: '/accounts/login/?next=/%3Fcompany%3D__COMPANY_ID__',
        });
        await loaded();

        expect(screen.getByTestId('company-sign-in-cta'))
            .toHaveAttribute('href', '/accounts/login/?next=/%3Fcompany%3D1');
        expect(screen.queryByTestId('company-chat-cta')).not.toBeInTheDocument();
        expect(screen.queryByTestId('suggest-correction-link')).not.toBeInTheDocument();
        expect(screen.queryByTestId('suggest-correction-field-rto_policy')).not.toBeInTheDocument();
        const urls = (global.fetch as jest.Mock).mock.calls.map(([url]) => url);
        expect(urls).toEqual(['/api/organizations/1/scores/', '/api/organizations/1/provenance/']);
        expect(onAsk).not.toHaveBeenCalled();
        expect(onSuggestCorrection).not.toHaveBeenCalled();
    });

    test('a retry that fails again returns focus to Retry', async () => {
        mockFetch([
            ['/scores/', reply([])],
            ['/provenance/', reply({}, 500)],
            ['/api/company-corrections/', reply({corrections: []})],
        ]);
        renderDetails();
        const retry = await screen.findByTestId('provenance-retry');
        // The first failure does not take focus.
        expect(retry).not.toHaveFocus();

        fireEvent.click(retry);
        await waitFor(() => expect(screen.getByTestId('provenance-retry')).toHaveFocus());
    });

    // The date helpers moved with the markup. Dates are placed relative to
    // the real clock, an hour inside each range, so no timer is replaced.
    describe('dates in "Data Freshness & Sources"', () => {
        const HOUR = 60 * 60 * 1000;
        const ago = (days: number) => new Date(Date.now() - days * 24 * HOUR - HOUR).toISOString();
        const showProvenance = async (overrides: Record<string, unknown>) => {
            mockFetch([
                ['/scores/', reply([])],
                ['/provenance/', reply(provenance(1, overrides))],
                ['/api/company-corrections/', reply({corrections: []})],
            ]);
            renderDetails();
            await loaded();
        };

        test.each([
            [0, 'Today ('],
            [1, '1 day ago ('],
            [3, '3 days ago ('],
        ])('a record edited %i day(s) ago reads "%s…"', async (days, text) => {
            await showProvenance({organization_modified: ago(days)});

            expect(screen.getByTestId('last-updated').textContent).toContain(text);
        });

        test('a missing date reads "Unknown"', async () => {
            await showProvenance({
                organization_modified: null,
                organization_created: null,
                latest_observation: {
                    source_url: 'https://example.com/careers', observed_domain: 'example.com', observed_at: null,
                    extraction_version: 'v1', status: 'accepted',
                },
            });

            expect(screen.getByTestId('last-updated')).toHaveTextContent(/^Unknown$/);
            expect(screen.getByTestId('added-to-catalog')).toHaveTextContent(/^Unknown$/);
            expect(screen.getByTestId('last-observed')).toHaveTextContent('Last observed Unknown (Unknown)');
        });
    });

    // Issue #486: the score breakdown of one company must never be shown for
    // another. Rendered through the dialog, whose props did not change, so the
    // same tests run against the code before the extraction.
    describe('scores do not carry over between companies', () => {
        const openDialog = (organization: CompanyDetailsOrganization) => (
            <CompanyView organizationId={organization.id} status="ready" organization={organization}
                         onBack={() => {}} onAsk={() => {}} onSuggestCorrection={() => {}}/>
        );

        test('open A (scores load), open B with a failing scores request: B shows no scores of A', async () => {
            mockFetch([
                ['/api/organizations/1/scores/', reply([{type__name: 'Culture', avg_score: 4.5}])],
                // What a server error looks like here: an HTML page, so
                // reading it as JSON fails.
                ['/api/organizations/2/scores/', {
                    ok: false, status: 500, json: () => Promise.reject(new SyntaxError('Unexpected token <')),
                }],
                ['/provenance/', reply(provenance(1))],
            ]);
            const {rerender} = render(openDialog(company(1)));
            await loaded();
            expect(screen.getByText('Culture')).toBeInTheDocument();

            rerender(openDialog(company(2, {avg_score: 3.1})));
            await loaded();

            expect(screen.getByRole('heading', {name: 'Company 2'})).toBeInTheDocument();
            expect(screen.queryByText('Culture')).not.toBeInTheDocument();
            expect(screen.queryByText('4.50')).not.toBeInTheDocument();
            // With no breakdown, the card still shows the company's own overall score, once.
            expect(screen.getByTestId('popup-details-score-card')).toHaveTextContent('3.10 / 5');
            expect(screen.getByText('3.10')).toBeInTheDocument();
        });

        // The path a modal dialog actually takes: A is closed before B is opened (Back to results, then another row).
        test('open A, close the dialog, open B with a failing scores request: B shows no scores of A', async () => {
            mockFetch([
                ['/api/organizations/1/scores/', reply([{type__name: 'Culture', avg_score: 4.5}])],
                ['/api/organizations/2/scores/', {
                    ok: false, status: 500, json: () => Promise.reject(new SyntaxError('Unexpected token <')),
                }],
                ['/provenance/', reply(provenance(1))],
            ]);
            const {rerender} = render(openDialog(company(1)));
            await loaded();
            expect(screen.getByText('Culture')).toBeInTheDocument();

            // Closing keeps the company selected, as the list does.
            rerender(<div/>);
            expect(screen.queryByTestId('company-view')).not.toBeInTheDocument();
            rerender(openDialog(company(2, {avg_score: 3.1})));
            await loaded();

            expect(screen.getByRole('heading', {name: 'Company 2'})).toBeInTheDocument();
            expect(screen.queryByText('Culture')).not.toBeInTheDocument();
            expect(screen.queryByText('4.50')).not.toBeInTheDocument();
            expect(screen.getByTestId('popup-details-score-card')).toHaveTextContent('3.10 / 5');
            expect(screen.getByText('3.10')).toBeInTheDocument();
        });

        test('B never shows A\'s scores while its own are still loading', async () => {
            let answerB: (response: Reply) => void = () => {};
            mockFetch([
                ['/api/organizations/1/scores/', reply([{type__name: 'Culture', avg_score: 4.5}])],
                ['/api/organizations/2/scores/', new Promise<Reply>(resolve => { answerB = resolve; })],
                ['/provenance/', reply(provenance(1))],
            ]);
            const {rerender} = render(openDialog(company(1)));
            await loaded();

            rerender(openDialog(company(2)));

            expect(screen.getByTestId('scores-loading')).toBeInTheDocument();
            expect(screen.queryByText('Culture')).not.toBeInTheDocument();
            answerB(reply([{type__name: 'Leadership', avg_score: 3.8}]));
            await loaded();
            expect(screen.getByText('Leadership')).toBeInTheDocument();
            expect(screen.queryByText('Culture')).not.toBeInTheDocument();
        });

        test('a late answer for A does not replace B\'s scores', async () => {
            let answerA: (response: Reply) => void = () => {};
            mockFetch([
                ['/api/organizations/1/scores/', new Promise<Reply>(resolve => { answerA = resolve; })],
                ['/api/organizations/2/scores/', reply([{type__name: 'Leadership', avg_score: 3.8}])],
                ['/provenance/', reply(provenance(1))],
            ]);
            const {rerender} = render(openDialog(company(1)));
            rerender(openDialog(company(2)));
            await loaded();
            expect(screen.getByText('Leadership')).toBeInTheDocument();

            answerA(reply([{type__name: 'Culture', avg_score: 4.5}]));
            await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('/api/organizations/1/scores/'));
            await new Promise(resolve => setTimeout(resolve, 0));

            expect(screen.getByText('Leadership')).toBeInTheDocument();
            expect(screen.queryByText('Culture')).not.toBeInTheDocument();
        });
    });
});

describe('CompanyDetails: fit, jobs and View jobs (issue #486, AC 15-18)', () => {
    const answer = (body: unknown) => ({ok: true, status: 200, redirected: false, json: () => Promise.resolve(body)});
    let errorSpy: jest.SpyInstance;

    beforeEach(() => {
        errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        resetWorkspaceForTests();
        mockFetch([
            ['/api/organizations/1/scores/', reply([{type__name: 'Culture', avg_score: 4.5}])],
            ['/api/organizations/1/provenance/', reply(provenance(1))],
            ['/api/organizations/1/fit/', answer({
                organization_id: 1, has_preferences: false, priorities_met: null, company_score: null, coverage: null,
                requirements: [],
            }) as unknown as Reply],
            ['/api/organizations/1/jobs/', answer({
                organization_id: 1, inventory: 'available', count: 0, results: [],
            }) as unknown as Reply],
            ['/api/company-corrections/', reply({corrections: []})],
        ]);
    });

    afterEach(() => {
        errorSpy.mockRestore();
        resetWorkspaceForTests();
    });

    const renderDetails = (props: Partial<React.ComponentProps<typeof CompanyDetails>> = {}) => render(
        <CompanyDetails organization={company(1)} isAuthenticated onAsk={() => {}} onSuggestCorrection={() => {}}
                        {...props}/>);

    test('the sections sit between the profile and the evidence, with headings in order', async () => {
        renderDetails();
        await screen.findByTestId('fit-no-priorities');
        await screen.findByTestId('jobs-empty');
        const order = ['popup-details-grid', 'company-handoff-actions', 'company-fit', 'company-jobs', 'provenance-section'];
        await screen.findByTestId('provenance-section');
        const nodes = order.map(id => screen.getByTestId(id));
        for (let i = 1; i < nodes.length; i += 1) {
            expect(nodes[i - 1].compareDocumentPosition(nodes[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        }
        const headings = screen.getAllByRole('heading').map(heading => heading.textContent);
        expect(headings.indexOf('Fit with your priorities')).toBeLessThan(headings.indexOf('Open jobs'));
        expect(headings.indexOf('Open jobs')).toBeLessThan(headings.indexOf('Data Freshness & Sources'));
    });

    test('View jobs moves focus to the Jobs heading and scrolls it into view', async () => {
        const scrollIntoView = jest.fn();
        Element.prototype.scrollIntoView = scrollIntoView;
        renderDetails();
        fireEvent.click(screen.getByTestId('company-view-jobs'));
        const heading = screen.getByRole('heading', {name: 'Open jobs'});
        expect(heading).toHaveFocus();
        expect(scrollIntoView).toHaveBeenCalledWith({block: 'start'});
        await screen.findByTestId('jobs-empty');
        expect(screen.getByTestId('company-view-jobs')).toHaveTextContent('View jobs');
    });

    test('signed out there is one sign-in control, no fit, jobs or jump buttons, and no private request', async () => {
        const {container} = renderDetails({
            isAuthenticated: false, signInUrlTemplate: '/accounts/login/?next=%2F%3Fcompany%3D__COMPANY_ID__',
        });
        await loaded();

        const signIn = Array.from(container.querySelectorAll('a, button'))
            .filter(node => /^\s*Sign in/.test(node.textContent || ''));
        expect(signIn).toEqual([screen.getByTestId('company-sign-in-cta')]);
        expect(signIn[0]).toHaveTextContent('Sign in to see your fit and open jobs');
        expect(signIn[0]).toHaveAttribute('href', '/accounts/login/?next=%2F%3Fcompany%3D1');
        for (const testId of ['company-fit', 'company-jobs', 'company-see-fit', 'company-view-jobs', 'evidence-empty-action']) {
            expect(screen.queryByTestId(testId)).not.toBeInTheDocument();
        }
        const urls = (global.fetch as jest.Mock).mock.calls.map(call => String(call[0]));
        expect(urls.filter(url => /\/(fit|jobs)\/$/.test(url))).toEqual([]);
    });

    test('the priorities control opens the editor and the assistant', async () => {
        renderDetails();
        fireEvent.click(await screen.findByTestId('fit-set-priorities'));
        expect(getWorkspaceSnapshot().prioritiesEditorOpenIn).toBe('sidebar');
        expect(getWorkspaceSnapshot().visibility).toBe('open');
    });

    test('View jobs does nothing visible without the jobs heading mounted', () => {
        // Defensive: the handler never throws if the heading is gone.
        renderDetails();
        const button = screen.getByTestId('company-view-jobs');
        screen.getByRole('heading', {name: 'Open jobs'}).remove();
        expect(() => fireEvent.click(button)).not.toThrow();
    });
    test('"See your fit" comes first in the action row, before "View jobs", and focuses the fit heading', async () => {
        const scrollIntoView = jest.fn();
        Element.prototype.scrollIntoView = scrollIntoView;
        renderDetails();
        const jumps = screen.getByTestId('company-see-fit').parentElement as HTMLElement;
        expect(Array.from(jumps.querySelectorAll('button')).map(button => button.textContent))
            .toEqual(['See your fit', 'View jobs']);
        fireEvent.click(screen.getByTestId('company-see-fit'));
        expect(screen.getByRole('heading', {name: 'Fit with your priorities'})).toHaveFocus();
        expect(scrollIntoView).toHaveBeenCalledWith({block: 'start'});
        await screen.findByTestId('fit-no-priorities');
    });

    describe('a late fit answer and the heading a jump focused (F7)', () => {
        let release: () => void;
        let scrollIntoView: jest.Mock;
        const holdFit = () => {
            const fitAnswer = answer({
                organization_id: 1, has_preferences: false, priorities_met: null, company_score: null, coverage: null,
                requirements: [],
            });
            const held = new Promise<Reply>(resolve => {
                release = () => resolve(fitAnswer as unknown as Reply);
            });
            mockFetch([
                ['/api/organizations/1/scores/', reply([])],
                ['/api/organizations/1/provenance/', reply(provenance(1))],
                ['/api/organizations/1/fit/', held],
                ['/api/organizations/1/jobs/', answer({
                    organization_id: 1, inventory: 'available', count: 0, results: [],
                }) as unknown as Reply],
                ['/api/company-corrections/', reply({corrections: []})],
            ]);
        };
        beforeEach(() => {
            scrollIntoView = jest.fn();
            Element.prototype.scrollIntoView = scrollIntoView;
            holdFit();
        });

        const settle = async () => {
            await act(async () => {
                release();
            });
            await screen.findByTestId('fit-no-priorities');
        };

        test('the heading is brought back into view when the answer lands and the reader has not moved', async () => {
            renderDetails();
            fireEvent.click(screen.getByTestId('company-view-jobs'));
            expect(scrollIntoView).toHaveBeenCalledTimes(1);
            await settle();
            expect(scrollIntoView).toHaveBeenCalledTimes(3);
            expect(scrollIntoView).toHaveBeenLastCalledWith({block: 'start'});
        });

        test.each([
            ['a wheel', () => fireEvent.wheel(window)],
            ['a touch drag', () => fireEvent.touchMove(window)],
            ['a pointer press', () => fireEvent.pointerDown(window)],
            ['Page Down', () => fireEvent.keyDown(window, {key: 'PageDown'})],
        ])('%s since the jump: the page is not moved', async (_name, move) => {
            renderDetails();
            fireEvent.click(screen.getByTestId('company-view-jobs'));
            move();
            await settle();
            expect(scrollIntoView).toHaveBeenCalledTimes(1);
        });

        test.each(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '])(
            'the scroll key %j since the jump: the page is not moved', async key => {
                renderDetails();
                fireEvent.click(screen.getByTestId('company-view-jobs'));
                fireEvent.keyDown(window, {key});
                await settle();
                expect(scrollIntoView).toHaveBeenCalledTimes(1);
            });

        test('every listener a jump adds is removed when the next jump replaces it and when the view unmounts', () => {
            const added = jest.spyOn(window, 'addEventListener');
            const removed = jest.spyOn(window, 'removeEventListener');
            const names = ['wheel', 'touchmove', 'pointerdown', 'keydown'];
            const count = (spy: jest.SpyInstance, name: string) => spy.mock.calls.filter(call => call[0] === name).length;
            try {
                const view = renderDetails();
                fireEvent.click(screen.getByTestId('company-view-jobs'));
                for (const name of names) expect(count(added, name)).toBe(1);
                for (const name of names) expect(count(removed, name)).toBe(0);
                fireEvent.click(screen.getByTestId('company-see-fit'));
                // The second jump stops the first before it starts its own.
                for (const name of names) expect(count(added, name)).toBe(2);
                for (const name of names) expect(count(removed, name)).toBe(1);
                view.unmount();
                for (const name of names) expect(count(removed, name)).toBe(2);
            } finally {
                added.mockRestore();
                removed.mockRestore();
            }
        });

        test('a key that does not scroll leaves the guard on', async () => {
            renderDetails();
            fireEvent.click(screen.getByTestId('company-view-jobs'));
            fireEvent.keyDown(window, {key: 'a'});
            await settle();
            expect(scrollIntoView).toHaveBeenCalledTimes(3);
        });

        test('focus elsewhere: the page is not moved', async () => {
            renderDetails();
            fireEvent.click(screen.getByTestId('company-view-jobs'));
            screen.getByTestId('company-see-fit').focus();
            await settle();
            expect(scrollIntoView).toHaveBeenCalledTimes(1);
        });

        test('a second jump replaces the first; leaving the view releases the listeners', async () => {
            const view = renderDetails();
            fireEvent.click(screen.getByTestId('company-view-jobs'));
            fireEvent.click(screen.getByTestId('company-see-fit'));
            expect(scrollIntoView).toHaveBeenCalledTimes(2);
            await settle();
            expect(scrollIntoView).toHaveBeenCalledTimes(4);
            view.unmount();
            const before = scrollIntoView.mock.calls.length;
            fireEvent.wheel(window);
            expect(scrollIntoView).toHaveBeenCalledTimes(before);
        });

        test('without a jump the answer moves nothing', async () => {
            renderDetails();
            await settle();
            expect(scrollIntoView).not.toHaveBeenCalled();
        });
    });
});

describe('CompanyDetails: the stored website address (issue #587)', () => {
    beforeEach(() => {
        global.fetch = jest.fn().mockImplementation(() => new Promise(() => {}));
    });

    const renderWith = (url: string) => render(
        <CompanyDetails organization={company(1, {url})} isAuthenticated onAsk={() => {}}
                        onSuggestCorrection={() => {}}/>);

    test.each(['javascript:alert(1)', 'data:text/html,x', '/about', 'acme.com'])(
        '%p is printed without a link', (url) => {
            renderWith(url);
            const text = screen.getByText(url);
            expect(text.closest('a')).toBeNull();
            expect(text.querySelector('a')).toBeNull();
        });

    test.each([
        ['https://acme.example.test', 'acme.example.test'],
        ['https://acme.example.test/about/', 'acme.example.test/about'],
        // Only the secure prefix is left out; an insecure address still says so.
        ['http://acme.example.test', 'http://acme.example.test'],
    ])('a good address is linked: %s reads "%s"', (stored, shown) => {
        renderWith(stored);
        const link = screen.getByRole('link', {name: shown});
        expect(link).toHaveAttribute('href', new URL(stored).href);
        expect(link).toHaveAttribute('target', '_blank');
        expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    });
});

describe('CompanyDetails: header details, chips and score card (issue #619a)', () => {
    let errorSpy: jest.SpyInstance;
    const summary = {verified: 2, stale: 0, unknown: 5, total: 7, fact_coverage: 2,
        last_verified_at: '2026-11-20T01:00:00Z', pending_review: 0};

    beforeEach(() => {
        errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => errorSpy.mockRestore());

    const show = (organization: CompanyDetailsOrganization, body: Reply | Promise<Reply> = reply(provenance(organization.id)),
                  props: Partial<React.ComponentProps<typeof CompanyDetails>> = {}) => {
        mockFetch([
            ['/scores/', reply([{type__name: 'Culture', avg_score: 4.5}])],
            ['/provenance/', body],
            ['/api/company-corrections/', reply({corrections: []})],
        ]);
        return render(<CompanyDetails organization={organization} onAsk={() => {}}
                                      onSuggestCorrection={() => {}} {...props}/>);
    };

    test('each detail has a decorative icon and a spoken label, and the https prefix is not shown', async () => {
        show(company(1, {url: 'https://company-1.example/', type: 'N'}));
        await loaded();
        for (const [key, label] of [['funding_round', 'Funding Round: '], ['rto_policy', 'RTO Policy: '],
            ['url', 'Website: ']]) {
            const item = screen.getByTestId(`company-detail-${key}`);
            expect(item.querySelector('i')).toHaveAttribute('aria-hidden', 'true');
            expect(item.querySelector('.visually-hidden')?.textContent).toBe(label);
        }
        const link = within(screen.getByTestId('company-detail-url')).getByRole('link');
        expect(link).toHaveTextContent('company-1.example');
        expect(link).toHaveAttribute('href', 'https://company-1.example/');
    });

    test('a non-profit says its type in the fact cells, not in the details row the skeleton drew', async () => {
        show(company(1, {type: 'N'}));
        await loaded();
        expect(screen.getByTestId('company-cell-type')).toHaveTextContent('TypeNon-Profit Organization');
        expect(screen.queryByTestId('company-detail-type')).not.toBeInTheDocument();
    });

    test.each([
        ['a ranked company draws one bar a dimension', 1, 'TABLE', 3],
        ['an unranked company says so in the note that replaces it', undefined, 'P', 0],
    ])('while scores load, %s', async (_case, ranking, tag, bars) => {
        show(company(1, {ranking, rating_dimensions_covered: 3, rating_dimensions_total: 9}));
        const scores = screen.getByTestId('scores-loading');
        expect(scores.tagName).toBe(tag);
        expect(scores).toHaveAttribute('aria-busy', 'true');
        expect(scores).toHaveTextContent('Loading scores...');
        expect(scores.querySelectorAll('.company-view-bone--row')).toHaveLength(bars);
        await loaded();
    });

    test('a detail without a value is not rendered', async () => {
        show(company(1, {funding_round: '', rto_policy: '', type: undefined, url: ''}));
        await loaded();
        expect(screen.queryAllByTestId(/^company-detail-/)).toEqual([]);
    });

    test('no fact is printed twice above the evidence section', async () => {
        // No accepted evidence, so no "source says" note repeats a word of the value.
        show(company(1, {ranking: 1, avg_score: 4.85, avg_scores: []}), reply(provenance(1, {fields: []})));
        await loaded();
        const above = screen.getByTestId('popup-details-grid').textContent as string;
        for (const text of ['Seed', 'Remote', '4.85', 'Gives Ratings']) {
            expect(above.split(text)).toHaveLength(2);
        }
        expect(above).not.toContain('Company (for profit)');
        expect(screen.queryByTestId('company-cell-type')).not.toBeInTheDocument();
        expect(screen.queryByText('Overall Score')).not.toBeInTheDocument();
        expect(screen.queryByText(/Vests/)).not.toBeInTheDocument();
    });

    test('the checked date is the reader\'s day, not the UTC one', async () => {
        const format = jest.spyOn(Date.prototype, 'toLocaleDateString');
        show(company(1, {evidence: {...summary, last_verified_at: '2026-12-31T02:00:00Z'}}),
            reply(provenance(1, {summary: {...summary, last_verified_at: '2026-12-31T02:00:00Z'}})));
        await loaded();
        const shown = new Date('2026-12-31T02:00:00Z').toLocaleDateString(undefined, {year: 'numeric', month: 'short', day: 'numeric'});
        expect(screen.getByTestId('company-view-chips')).toHaveTextContent(`Checked ${shown}`);
        expect(format.mock.calls.filter(([, options]) => options?.timeZone)).toEqual([]);
        format.mockRestore();
    });

    describe('source limits', () => {
        test.each([
            ['Remote', 'Remote', {countries: ['US']}, 'Source covers US only'],
            ['remote ', 'Remote', {countries: ['US', 'CA'], claimed_domain: 'x.example'}, 'Source covers US, CA only'],
            ['Remote', 'Remote', {countries: 'US'}, 'Source covers US only'],
            ['Remote', 'Remote', {role_families: ['eng']}, 'Source covers only part of the company'],
            ['Remote', 'Remote', {countries: ['US'], role_families: ['eng']}, 'Source covers only part of the company'],
            ['Remote', 'Remote', {claimed_domain: 'x.example'}, null],
            ['Remote', 'Remote', null, null],
            ['Hybrid', 'Remote', {countries: ['US']}, null],
            ['Remote', undefined, {countries: ['US']}, null],
        ])('%j against %j scoped %j reads %j', (value, shownValue, scope, words) => {
            expect(sourceLimitWords(value, shownValue, scope)).toBe(words);
        });
    });

    test('a company with a score but no rank shows no large figure or bar, and keeps the score line', async () => {
        const {container} = show(company(1, {ranking: undefined, avg_score: 3.5, avg_scores: []}));
        await loaded();
        expect(screen.getByTestId('not-ranked')).toBeInTheDocument();
        expect(container.querySelector('.organization-score-bar')).toBeNull();
        expect(screen.getByText('Overall Score')).toBeInTheDocument();
        expect(screen.getByText('3.50')).toBeInTheDocument();
    });

    test('the preset is named, coverage is counted in dimensions and the bar stays within its track', async () => {
        const {container} = show(company(1, {avg_score: 6, rating_dimensions_covered: 1, rating_dimensions_total: 2}),
            undefined, {presetName: 'E2E Default'});
        await loaded();
        expect(screen.getByTestId('company-score-preset')).toHaveTextContent('E2E Default preset');
        expect(screen.getByTestId('rating-coverage')).toHaveTextContent('Rated on 1 of 2 dimensions');
        expect((container.querySelector('.organization-score-bar > span') as HTMLElement).style.width).toBe('100%');
    });

    test('while evidence loads the row\'s counts are shown and the badges hold their room; the company\'s own replace them', async () => {
        let answer: (value: Reply) => void = () => {};
        const {container} = show(company(1, {evidence: {...summary, verified: 1, unknown: 6}}),
            new Promise<Reply>(resolve => { answer = resolve; }));
        expect(screen.getByTestId('company-view-chips')).toHaveTextContent('1 verified');
        expect(container.querySelectorAll('.company-view-badge-placeholder')).toHaveLength(3);
        await act(async () => answer(reply(provenance(1, {summary}))));
        expect(container.querySelector('.company-view-badge-placeholder')).toBeNull();
        expect(screen.getByTestId('company-view-chips')).toHaveTextContent('2 verified');
        // The UTC day, as on the rankings row.
        expect(screen.getByTestId('company-view-chips')).toHaveTextContent('Checked Nov 20, 2026');
    });

    test('with no row counts a shape stands in while evidence loads, never "Never checked"', async () => {
        show(company(1), new Promise<Reply>(() => {}));
        const chips = screen.getByTestId('company-view-chips');
        expect(chips.querySelector('.company-view-bone')).toBeInTheDocument();
        expect(chips).not.toHaveTextContent('Never checked');
    });

    test('a company never checked says so, with no "Checked" date', async () => {
        show(company(1), reply(provenance(1, {summary: {...summary, verified: 0, unknown: 7, last_verified_at: null}})));
        await loaded();
        const chips = screen.getByTestId('company-view-chips');
        expect(chips).toHaveTextContent('Never checked');
        expect(chips).not.toHaveTextContent(/Checked [A-Z]/);
    });

    test('evidence that failed to load leaves no chips when the list had none', async () => {
        show(company(1), reply({}, 500));
        await screen.findByTestId('provenance-unavailable');
        expect(screen.getByTestId('company-view-chips')).toBeEmptyDOMElement();
        expect(screen.queryByTestId('company-handoff-actions')).not.toBeInTheDocument();
    });

    test('without coverage figures the card says zero percent; the yes/no facts read either way', async () => {
        show(company(1, {profile_completeness: undefined, gives_ratings: false, accelerated_vesting: false}));
        await loaded();
        expect(screen.getByTestId('rating-coverage')).toHaveTextContent('Rated on 0% of dimensions');
        expect(screen.getByTestId('company-cell-gives_ratings')).toHaveTextContent('No');
        expect(screen.getByTestId('company-cell-accelerated_vesting')).toHaveTextContent('No');
    });

    test('a record without the yes/no facts has no cells for them', async () => {
        show(company(1, {gives_ratings: undefined, accelerated_vesting: undefined as unknown as boolean}));
        await loaded();
        expect(screen.queryByTestId('company-cell-gives_ratings')).not.toBeInTheDocument();
        expect(screen.queryByTestId('company-cell-accelerated_vesting')).not.toBeInTheDocument();
    });
});

describe('CompanyDetails: review round 1 of the top half (issue #619a)', () => {
    let errorSpy: jest.SpyInstance;
    let scrollIntoView: jest.Mock;

    beforeEach(() => {
        errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        scrollIntoView = jest.fn();
        Element.prototype.scrollIntoView = scrollIntoView;
    });
    afterEach(() => errorSpy.mockRestore());

    const show = (organization: CompanyDetailsOrganization) => {
        mockFetch([
            ['/scores/', reply([{type__name: 'Culture', avg_score: 4.5}])],
            ['/provenance/', reply(provenance(1))],
        ]);
        return render(<CompanyDetails organization={organization} onAsk={() => {}} onSuggestCorrection={() => {}}/>);
    };

    test('a fact has one name in the header detail, its badge and its note', async () => {
        show(company(1));
        await loaded();
        const item = screen.getByTestId('company-detail-rto_policy');
        const [spoken, badgeField] = Array.from(item.querySelectorAll('.visually-hidden')).map(node => node.textContent);
        expect(spoken).toBe('RTO Policy: ');
        expect(badgeField).toBe('RTO Policy: ');
        expect(screen.getByTestId('profile-differs-rto_policy'))
            .toHaveTextContent('RTO Policy: source says “Remote first” (see Field evidence)');
    });

    test('"Field evidence" in a note moves focus to the evidence heading and scrolls to it', async () => {
        show(company(1));
        await loaded();
        fireEvent.click(within(screen.getByTestId('profile-differs-rto_policy'))
            .getByRole('button', {name: 'Field evidence'}));
        const heading = screen.getByRole('heading', {name: 'Data Freshness & Sources'});
        expect(heading).toHaveFocus();
        expect(scrollIntoView).toHaveBeenCalledWith({block: 'start'});
        expect(scrollIntoView.mock.contexts[0]).toBe(heading);
    });

    test('a ranked row with a null preset average shows zero, as its rankings row does', async () => {
        show(company(1, {avg_score: null as unknown as number}));
        await loaded();
        const card = screen.getByTestId('popup-details-score-card');
        expect(card.querySelector('.organization-score-value')).toHaveTextContent('0.00');
        expect(card.querySelector<HTMLElement>('.organization-score-bar > span')!.style.width).toBe('0%');
    });
});

describe('CompanyDetails: the lower half (issue #619b)', () => {
    const answer = (body: unknown) => ({ok: true, status: 200, redirected: false, json: () => Promise.resolve(body)});
    const fact = (field_key: string, extra: Record<string, unknown> = {}) => ({
        field_key, value: 'Remote', source_domain: 'example.com', source_url: 'https://example.com/a',
        observed_at: '2026-01-01T00:00:00Z', scope: {}, last_checked_at: null, last_successful_fetch_at: null,
        last_changed_at: null, last_verified_at: '2026-01-02T00:00:00Z', stale: false, policy_days: 90, ...extra,
    });
    const show = (payload: Record<string, unknown>, isAuthenticated = true) => {
        const onSuggestCorrection = jest.fn();
        mockFetch([
            ['/api/organizations/1/scores/', reply([])],
            ['/api/organizations/1/provenance/', reply(provenance(1, payload))],
            ['/api/organizations/1/fit/', answer({
                organization_id: 1, has_preferences: false, priorities_met: null, company_score: null, coverage: null,
                requirements: [],
            }) as unknown as Reply],
            ['/api/organizations/1/jobs/', answer({
                organization_id: 1, inventory: 'available', count: 0, results: [],
            }) as unknown as Reply],
            ['/api/company-corrections/', reply({corrections: []})],
        ]);
        render(<CompanyDetails organization={company(1)} isAuthenticated={isAuthenticated} onAsk={() => {}}
                               onSuggestCorrection={onSuggestCorrection}/>);
        return {onSuggestCorrection};
    };

    test('facts without evidence are one row, with one general control for all of them', async () => {
        const {onSuggestCorrection} = show({
            fields: [fact('rto_policy')], unverified_fields: ['funding_round', 'locations'],
        });
        await screen.findByTestId('field-evidence-rto_policy');
        const block = screen.getByTestId('unverified-fields');
        expect(block.querySelectorAll('.evidence-row')).toHaveLength(1);
        expect(block).toHaveTextContent('Not yet verifiedFunding Round, Locations');
        expect(block).toHaveTextContent('No source confirms these yet.');
        // The one control sits beside the row that names them, not in it.
        expect(within(block.querySelector<HTMLElement>('.evidence-row')!).queryByRole('button')).toBeNull();
        const buttons = within(block).getAllByRole('button');
        expect(buttons).toHaveLength(1);
        expect(buttons[0]).toHaveAccessibleName('Suggest a value');
        expect(screen.getAllByRole('button', {name: 'Suggest a value'})).toHaveLength(1);
        fireEvent.click(buttons[0]);
        expect(onSuggestCorrection).toHaveBeenCalledWith('company_details');
    });

    test('one unknown fact is said in the singular', async () => {
        show({fields: [fact('rto_policy')], unverified_fields: ['locations']});
        await screen.findByTestId('field-evidence-rto_policy');
        expect(screen.getByTestId('unverified-fields')).toHaveTextContent('No source confirms this yet.');
    });

    test('with every fact verified the facts\' own links are the only correction controls', async () => {
        show({fields: [fact('rto_policy')], unverified_fields: []});
        await screen.findByTestId('field-evidence-rto_policy');
        expect(screen.getByTestId('suggest-correction-field-rto_policy')).toBeInTheDocument();
        expect(screen.queryByTestId('suggest-correction-link')).toBeNull();
        expect(screen.queryByRole('button', {name: /Suggest a value|Choose a field/})).toBeNull();
    });

    test('every label in the section is a term above its value', async () => {
        show({fields: [fact('rto_policy')], unverified_fields: ['locations']}, false);
        await screen.findByTestId('field-evidence-rto_policy');
        const section = screen.getByTestId('provenance-section');
        expect(section.querySelectorAll('.text-end')).toHaveLength(0);
        const labels = Array.from(section.querySelectorAll('.evidence-record dt, .evidence-fact dt'));
        expect(labels.map(node => node.textContent)).toEqual([
            'Record last edited', 'Added to Catalog', 'Observed Source', 'RTO Policy', 'Not yet verified',
        ]);
        for (const label of labels) expect(label.nextElementSibling?.tagName).toBe('DD');
    });

    test.each([
        [true, 'Accepted as evidence'],
        [false, 'Not accepted evidence — shown for inspection only.'],
    ])('the latest observation says whether it was accepted (%s), without the crawler\'s own words', async (accepted, words) => {
        show({latest_observation: {
            observed_domain: 'example.com', observed_at: '2026-01-01T00:00:00Z', extraction_version: 'v9-internal',
            status: 'pending_internal', is_verified: accepted,
        }});
        const cell = await screen.findByTestId('observation-details');
        expect(cell).toHaveTextContent('example.comLast observed ');
        expect(cell).toHaveTextContent(words);
        expect(screen.getByTestId('provenance-section')).not.toHaveTextContent('internal');
    });

    test.each([
        ['www.glassdoor.example', 'www.glassdoor.example', 0],
        ['careers.holdings.example.test', 'careers.<wbr>holdings.<wbr>example.test', 2],
    ])('the observed source %s is kept whole when short and breaks after a dot when long', async (domain, html, breaks) => {
        show({latest_observation: {observed_domain: domain, observed_at: '2026-01-01T00:00:00Z'}});
        const cell = (await screen.findByTestId('observation-details')).querySelector('dd')!;
        expect(cell.innerHTML).toContain(html);
        expect(cell.querySelectorAll('wbr')).toHaveLength(breaks as number);
    });

    test('an observation without a domain says so', async () => {
        show({latest_observation: {observed_domain: '', observed_at: '2026-01-01T00:00:00Z'}});
        expect(await screen.findByTestId('observation-details')).toHaveTextContent('Unknown domain');
    });

    test('the observed date and a company-wide scope are kept in the check history', async () => {
        show({fields: [fact('rto_policy'), fact('locations', {scope: {countries: ['US']}, source_url: null})]});
        const whole = await screen.findByTestId('field-evidence-rto_policy');
        const history = whole.querySelector('.evidence-history') as HTMLElement;
        expect(history).toHaveTextContent(/Observed(Jan 1, 2026|Dec 31, 2025)/);
        expect(history).toHaveTextContent('CoversCompany-wide');
        expect(history).toHaveTextContent('Re-checkEvery 90 days');
        const limited = screen.getByTestId('field-evidence-locations');
        expect(limited.querySelector('.evidence-history')).not.toHaveTextContent('Covers');
        expect(within(limited).getByTestId('field-scope-locations').closest('.evidence-history')).toBeNull();
    });

    test('the closing bracket after "Field evidence" stays on the line with the link', async () => {
        show({fields: [fact('rto_policy', {value: 'Elsewhere', agrees_with_displayed: false})]});
        const note = await screen.findByTestId('profile-differs-rto_policy');
        const link = within(note).getByRole('button', {name: 'Field evidence'});
        expect(link.parentElement).toHaveClass('text-nowrap');
        expect(link.parentElement).toHaveTextContent('Field evidence)');
    });

    test('a conflict at a fact shows the short word and speaks the whole one', async () => {
        show({fields: [fact('rto_policy')], review_by_field: {rto_policy: 'conflicted'}});
        await screen.findByTestId('field-evidence-rto_policy');
        const badge = screen.getByTestId('company-detail-rto_policy').querySelector('.evidence-badge-conflicted')!;
        expect(badge).toHaveTextContent('RTO Policy: \u26A0\uFE0E Conflicting observation');
        expect(Array.from(badge.querySelectorAll('.visually-hidden'), node => node.textContent))
            .toEqual(['RTO Policy: ', ' observation']);
    });

    test('a long web address is cut on screen and whole in its title', async () => {
        show({});
        await screen.findByTestId('provenance-section');
        expect(within(screen.getByTestId('company-detail-url')).getByRole('link'))
            .toHaveAttribute('title', 'https://company-1.example');
    });

    test('each verified fact\'s correction link carries that row\'s own field', async () => {
        const onSuggestCorrection = jest.fn();
        mockFetch([
            ['/api/organizations/1/scores/', reply([])],
            ['/api/organizations/1/provenance/', reply(provenance(1, {
                fields: [fact('rto_policy', {value: 'Hybrid'}), fact('funding_round', {value: 'Public'})],
            }))],
        ]);
        render(<CompanyDetails organization={company(1)} isAuthenticated onAsk={() => {}}
                               onSuggestCorrection={onSuggestCorrection}/>);
        for (const key of ['rto_policy', 'funding_round']) {
            const row = await screen.findByTestId(`field-evidence-${key}`);
            fireEvent.click(within(row).getByTestId(`suggest-correction-field-${key}`));
            expect(onSuggestCorrection).toHaveBeenLastCalledWith('company_evidence', key);
        }
    });

    test.each([
        ['ordinary', 'www.example.test', null],
        ['long, with parts that fit', 'careers.international-holdings.example.test', null],
        ['with a part no cell can hold', `${'a'.repeat(63)}.example.test`, 'evidence-long-part'],
    ])('an observed address that is %s', async (_kind, domain, wrapper) => {
        mockFetch([
            ['/api/organizations/1/scores/', reply([])],
            ['/api/organizations/1/provenance/', reply(provenance(1, {
                latest_observation: {observed_domain: domain, observed_at: '2026-01-01T00:00:00Z'},
            }))],
        ]);
        render(<CompanyDetails organization={company(1)} isAuthenticated={false} onAsk={() => {}}
                               onSuggestCorrection={() => {}}/>);
        const cell = (await screen.findByTestId('observation-details')).querySelector('dd')!;
        expect(cell).toHaveTextContent(domain);
        expect(cell.querySelector('.evidence-long-part')?.className ?? null).toBe(wrapper);
    });

    test.each([
        ['https://www.example.test/', 'www.example.test', false],
        ['https://acme-manufacturing.wd5.myworkdayjobs.example/careers', 'acme-manufacturing.wd5.myworkdayjobs.example/careers', true],
    ])('the website %s, marked when it is long', async (url, address, long) => {
        mockFetch([['/api/organizations/1/scores/', reply([])]]);
        render(<CompanyDetails organization={company(1, {url})} isAuthenticated={false} onAsk={() => {}}
                               onSuggestCorrection={() => {}}/>);
        const link = within(screen.getByTestId('company-detail-url')).getByRole('link');
        expect(link).toHaveAccessibleName(address);
        expect(link.classList.contains('company-view-url--long')).toBe(long);
        await act(async () => {});
    });

    test.each([
        ['a short address that is cut', 'www.example.test', 101, true],
        ['a long address that fits', 'acme-manufacturing.wd5.myworkdayjobs.example/careers', 100, false],
    ])('keyboard focus copies %s only if cut', async (_kind, address, scrollWidth, cut) => {
        mockFetch([['/api/organizations/1/scores/', reply([])]]);
        render(<CompanyDetails organization={company(1, {url: `https://${address}`})} isAuthenticated={false}
                               onAsk={() => {}} onSuggestCorrection={() => {}}/>);
        const detail = screen.getByTestId('company-detail-url');
        const link = within(detail).getByRole('link');
        Object.defineProperties(link, {scrollWidth: {value: scrollWidth}, clientWidth: {value: 100}});
        const copy = () => detail.querySelector('.company-view-url-full[aria-hidden="true"]')?.textContent ?? null;
        expect(copy()).toBeNull();
        fireEvent.focus(link);
        expect(copy()).toBe(cut ? address : null);
        await act(async () => {});
    });

    test('a jump to the evidence holds when the open jobs answer arrives late', async () => {
        const scrollIntoView = jest.fn();
        Element.prototype.scrollIntoView = scrollIntoView;
        let release: () => void = () => {};
        const held = new Promise<Reply>(resolve => {
            release = () => resolve(answer({
                organization_id: 1, inventory: 'available', count: 0, results: [],
            }) as unknown as Reply);
        });
        mockFetch([
            ['/api/organizations/1/scores/', reply([])],
            ['/api/organizations/1/provenance/', reply(provenance(1, {
                fields: [fact('rto_policy', {value: 'Elsewhere', agrees_with_displayed: false})],
            }))],
            ['/api/organizations/1/fit/', answer({
                organization_id: 1, has_preferences: false, priorities_met: null, company_score: null, coverage: null,
                requirements: [],
            }) as unknown as Reply],
            ['/api/organizations/1/jobs/', held],
            ['/api/company-corrections/', reply({corrections: []})],
        ]);
        render(<CompanyDetails organization={company(1)} isAuthenticated onAsk={() => {}}
                               onSuggestCorrection={() => {}}/>);
        await screen.findByTestId('fit-no-priorities');
        fireEvent.click(within(await screen.findByTestId('profile-differs-rto_policy'))
            .getByRole('button', {name: 'Field evidence'}));
        expect(scrollIntoView).toHaveBeenCalledTimes(1);
        await act(async () => {
            release();
        });
        await screen.findByTestId('jobs-empty');
        expect(scrollIntoView).toHaveBeenCalledTimes(2);
        expect(scrollIntoView.mock.contexts[1])
            .toBe(screen.getByRole('heading', {name: 'Data Freshness & Sources'}));
    });
});
