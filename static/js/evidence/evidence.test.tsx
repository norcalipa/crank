// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
import '@testing-library/jest-dom';
import {fireEvent, render, screen, within} from '@testing-library/react';
import * as fs from 'fs';
import * as path from 'path';
import * as React from 'react';

import EvidenceBadge from './EvidenceBadge';
import EvidenceDetails, {BreakableHost, EvidenceData, EvidenceSkeleton} from './EvidenceDetails';
import EvidenceSummary from './EvidenceSummary';
import {EVIDENCE_STATUS_META, EvidenceStatusKey, formatEvidenceDate} from '../labels';

const field = (overrides: Record<string, unknown> = {}) => ({
    field_key: 'rto_policy', value: 'Remote first', source_domain: 'example.com',
    source_url: 'https://example.com/about', observed_at: '2025-01-10T12:00:00Z', scope: {countries: ['US']},
    last_checked_at: '2025-02-01T00:00:00Z', last_successful_fetch_at: null, last_changed_at: null,
    last_verified_at: '2025-02-01T00:00:00Z', stale: false, status: 'verified', review: 'none', policy_days: 90,
    ...overrides,
});

describe('EvidenceBadge', () => {
    test.each(Object.keys(EVIDENCE_STATUS_META) as EvidenceStatusKey[])('%s renders word, marker and name', status => {
        render(<EvidenceBadge status={status} fieldLabel="RTO Policy" lastVerifiedAt="2024-08-08T00:00:00Z"/>);
        const meta = EVIDENCE_STATUS_META[status];
        const badge = document.querySelector('.evidence-badge') as HTMLElement;
        expect(badge).toHaveTextContent(meta.label);
        expect(badge).toHaveTextContent(meta.marker);
        expect(badge.querySelector('[aria-hidden="true"]')).toHaveTextContent(meta.marker);
        expect(badge).toHaveTextContent('RTO Policy: ');
        expect(badge).toHaveTextContent('last verified August 8, 2024');
    });

    test('omits optional context', () => {
        render(<EvidenceBadge status="stale"/>);
        expect(document.querySelector('.visually-hidden')).toBeNull();
    });

    test('formatEvidenceDate handles missing and invalid dates', () => {
        expect(formatEvidenceDate(null)).toBe('Unknown');
        expect(formatEvidenceDate('nope')).toBe('Unknown');
        expect(formatEvidenceDate('2024-08-08T00:00:00Z')).toBe('Aug 8, 2024');
    });

    test('formatEvidenceDate formats in the reader\'s time zone, not UTC', () => {
        // Simulate a reader in Los Angeles whatever TZ the runner uses: 03:00Z
        // is still Aug 7 there. A formatter that pinned timeZone to UTC would
        // read Aug 8.
        const original = Date.prototype.toLocaleDateString;
        const spy = jest.spyOn(Date.prototype, 'toLocaleDateString').mockImplementation(
            function (this: Date, locale?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) {
                return original.call(this, locale, {timeZone: 'America/Los_Angeles', ...options});
            });
        try {
            expect(formatEvidenceDate('2024-08-08T03:00:00Z')).toBe('Aug 7, 2024');
        } finally {
            spy.mockRestore();
        }
    });

    test('formatEvidenceDate with a time zone prints that zone\'s day for a Pacific reader', () => {
        // The rankings pass 'UTC' (the day their revision digests): 03:00Z is
        // Aug 8 there for a reader in Los Angeles, where the plain call says Aug 7.
        const original = Date.prototype.toLocaleDateString;
        const spy = jest.spyOn(Date.prototype, 'toLocaleDateString').mockImplementation(
            function (this: Date, locale?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) {
                return original.call(this, locale, {timeZone: 'America/Los_Angeles', ...options});
            });
        try {
            expect(formatEvidenceDate('2024-08-08T03:00:00Z')).toBe('Aug 7, 2024');
            expect(formatEvidenceDate('2024-08-08T03:00:00Z', false, 'UTC')).toBe('Aug 8, 2024');
            expect(formatEvidenceDate('2024-08-08T03:00:00Z', true, 'UTC')).toBe('August 8, 2024');
        } finally {
            spy.mockRestore();
        }
    });

    test('no other component renders the status vocabulary', () => {
        const root = path.resolve(__dirname, '..');
        const files: string[] = [];
        const walk = (dir: string) => {
            for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    if (entry.name !== 'evidence' && entry.name !== 'e2e') walk(full);
                } else if (/\.tsx?$/.test(entry.name) && !/\.test\./.test(entry.name) && entry.name !== 'labels.ts') {
                    files.push(full);
                }
            }
        };
        walk(root);
        const labels = Object.values(EVIDENCE_STATUS_META).map(meta => meta.label);
        const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        // JSX text containing the word (also with extra text around it), and a
        // string or template literal that is exactly the word. "Unknown" as a
        // bare literal is also generic English (date fallbacks), so only the
        // JSX-text form is checked for it.
        // Plain-text uses that cannot render a badge (an <option>, a live-region
        // announcement, a section heading naming a different noun). Anything
        // new must be added here deliberately.
        const allowed: Record<string, string[]> = {
            'CompanyCorrectionForm.tsx': ['Stale', 'Pending review'],
        };
        const patterns = labels.map(label => ({
            label,
            jsx: new RegExp(`>[^<>{}]*\\b${escape(label)}\\b[^<>{}]*<`),
            literal: label === 'Unknown' ? null : new RegExp(`(['"\`])${escape(label)}\\1`),
        }));
        for (const file of files) {
            const source = fs.readFileSync(file, 'utf8').replace(/>\s+/g, '>').replace(/\s+</g, '<');
            for (const {label, jsx, literal} of patterns) {
                if (allowed[path.basename(file)]?.includes(label)) continue;
                expect({file: path.basename(file), label, jsx: jsx.test(source)})
                    .toEqual({file: path.basename(file), label, jsx: false});
                if (literal) {
                    expect({file: path.basename(file), label, literal: literal.test(source)})
                        .toEqual({file: path.basename(file), label, literal: false});
                }
            }
        }
    });

    test('the vocabulary scan catches braces, template literals and surrounding text', () => {
        const jsx = new RegExp('>[^<>{}]*\\bStale\\b[^<>{}]*<');
        expect(jsx.test('<b>Stale facts</b>')).toBe(true);
        expect(/(['"`])Stale\1/.test("const x = {'Stale'}")).toBe(true);
        expect(/(['"`])Stale\1/.test('const x = `Stale`')).toBe(true);
    });
});

describe('EvidenceSummary', () => {
    const base = {verified: 0, stale: 0, unknown: 7, total: 7, fact_coverage: 0, last_verified_at: null, pending_review: 0};

    test('missing summary reads Unknown', () => {
        render(<EvidenceSummary evidence={undefined}/>);
        expect(screen.getByTestId('evidence-summary')).toHaveTextContent('Unknown');
        expect(screen.queryByText(/Verified/)).toBeNull();
    });

    test('complete-but-stale reads stale in text', () => {
        render(<EvidenceSummary variant="card" evidence={{...base, stale: 2, unknown: 5, fact_coverage: 2,
            last_verified_at: '2024-08-08T00:00:00Z'}}/>);
        const root = screen.getByTestId('evidence-summary');
        expect(root).toHaveClass('evidence-summary-card');
        expect(root.querySelector('.evidence-badge-stale')).toHaveTextContent('Stale');
        expect(screen.getByTestId('evidence-facts')).toHaveTextContent('0 verified · 2 stale · 5 unknown');
        expect(screen.getByTestId('evidence-last-verified')).toHaveTextContent('Last verified Aug 8, 2024');
    });

    test('a partly verified profile leads with counts, never a Verified verdict', () => {
        render(<EvidenceSummary evidence={{...base, verified: 3, unknown: 4, fact_coverage: 3,
            last_verified_at: '2025-01-01T00:00:00Z', pending_review: 1}}/>);
        const root = screen.getByTestId('evidence-summary');
        expect(root.querySelector('.evidence-badge-verified')).toBeNull();
        expect(root.querySelector('.evidence-badge-unknown')).toBeNull();
        expect(screen.getByTestId('evidence-facts')).toHaveTextContent('3 verified · 0 stale · 4 unknown');
        expect(screen.getByTestId('evidence-pending')).toHaveTextContent('Pending review');
    });

    test('every fact verified reads Verified', () => {
        render(<EvidenceSummary evidence={{...base, verified: 7, unknown: 0, fact_coverage: 7,
            last_verified_at: '2025-01-01T00:00:00Z'}}/>);
        expect(screen.getByTestId('evidence-summary').querySelector('.evidence-badge-verified')).toHaveTextContent('Verified');
    });

    test('a recorded snapshot keeps its counts and date but drops only the Verified verdict', () => {
        const verified = {verified: 7, stale: 0, unknown: 0, total: 7, fact_coverage: 7,
            last_verified_at: '2026-09-01T00:00:00Z', pending_review: 0};
        const {rerender} = render(<EvidenceSummary evidence={verified} variant="card" snapshot/>);
        const root = screen.getByTestId('evidence-summary');
        expect(root.querySelector('.evidence-badge')).toBeNull();
        expect(screen.getByTestId('evidence-facts')).toHaveTextContent('7 verified · 0 stale · 0 unknown');
        expect(screen.getByTestId('evidence-last-verified')).toHaveTextContent('Last verified Sep 1, 2026');
        // A verdict that cannot over-claim later is kept.
        rerender(<EvidenceSummary evidence={{...verified, verified: 5, stale: 2}} variant="card" snapshot/>);
        expect(screen.getByTestId('evidence-summary').querySelector('.evidence-badge-stale')).toHaveTextContent('Stale');
        rerender(<EvidenceSummary evidence={{...verified, verified: 0, unknown: 7}} variant="card" snapshot/>);
        expect(screen.getByTestId('evidence-summary').querySelector('.evidence-badge-unknown')).toBeInTheDocument();
    });

    test('never verified', () => {
        render(<EvidenceSummary evidence={base}/>);
        expect(screen.getByTestId('evidence-last-verified')).toHaveTextContent('Never verified');
        expect(screen.queryByTestId('evidence-pending')).toBeNull();
    });
});

describe('EvidenceDetails', () => {
    const evidence = (extra: Record<string, unknown> = {}): EvidenceData => ({
        fields: [field() as never],
        unverified_fields: ['funding_round'],
        pending_review: [],
        summary: {verified: 1, stale: 0, unknown: 6, total: 7, fact_coverage: 1, last_verified_at: null, pending_review: 0},
        ...extra,
    });

    test('verified row has a validated link with safe attributes', () => {
        render(<EvidenceDetails evidence={evidence()}
                                renderFieldAction={key => <button>fix {key}</button>}/>);
        const link = screen.getByTestId('field-source-link-rto_policy');
        expect(link).toHaveAttribute('href', 'https://example.com/about');
        expect(link).toHaveAttribute('target', '_blank');
        expect(link).toHaveAttribute('rel', 'noopener noreferrer nofollow');
        expect(link).toHaveTextContent('example.com');
        expect(link).toHaveAccessibleName('example.com (opens in a new tab)');
        expect(screen.queryByTestId('coverage-rating')).toBeNull();
        expect(screen.getByTestId('coverage-facts')).toHaveTextContent('1 of 7 tracked facts');
        expect(screen.getByTestId('field-status-rto_policy')).toHaveTextContent('Verified');
        expect(screen.queryByTestId('field-stale-rto_policy')).toBeNull();
        expect(screen.getByTestId('field-evidence-rto_policy')).toHaveTextContent('Re-checkEvery 90 days');
        expect(screen.getByTestId('field-evidence-rto_policy')).toHaveTextContent('Location: US');
        expect(screen.getByText('fix rto_policy')).toBeInTheDocument();
        expect(screen.getByTestId('field-unverified-funding_round')).toHaveTextContent('Funding Round');
    });

    test('every fact names what it covers in words, never the raw keys (issue #486, AC 19)', () => {
        render(<EvidenceDetails evidence={evidence({fields: [
            field({field_key: 'rto_policy', scope: {countries: ['US'], role_families: ['Engineering']}}),
            field({field_key: 'funding_round', scope: {}}),
            field({field_key: 'locations', scope: null as unknown as Record<string, unknown>}),
        ]})}/>);
        expect(screen.getByTestId('field-scope-rto_policy')).toHaveTextContent('Covers only Location: US; Roles: Engineering');
        expect(screen.getByTestId('field-scope-funding_round')).toHaveTextContent('Company-wide');
        expect(screen.getByTestId('field-scope-locations')).toHaveTextContent('Company-wide');
        expect(document.body.textContent).not.toMatch(/countries|role_families/);
    });

    test('the summary names the facts counted as unknown because they cover only part of the company (issue #486, F3)', () => {
        const one = evidence({fields: [
            field({field_key: 'funding_round', scope: {countries: ['US']}}),
            field({field_key: 'rto_policy', scope: {}}),
        ]});
        const {rerender} = render(<EvidenceDetails evidence={one}/>);
        const line = screen.getByTestId('coverage-scoped');
        expect(line).toHaveTextContent(
            'Counted as unknown because it covers only part of the company: Funding Round (Location: US).');
        expect(line).toHaveClass('evidence-scope-limited');
        expect(line).not.toHaveClass('text-muted');
        // Where the badge is read, the limit is said in the same colour, not as another muted line.
        const scoped = screen.getByTestId('field-scope-funding_round');
        expect(scoped).toHaveTextContent('Covers only Location: US');
        expect(scoped.closest('.evidence-history')).toBeNull();
        expect(scoped).toHaveClass('evidence-scope-limited');
        expect(scoped).not.toHaveClass('text-muted');
        // A company-wide fact says so in its history; only a limit stands in the row.
        expect(screen.getByTestId('field-scope-rto_policy').closest('.evidence-history')).not.toBeNull();
        expect(screen.getByTestId('field-scope-rto_policy')).toHaveTextContent('Company-wide');

        rerender(<EvidenceDetails evidence={evidence({fields: [
            field({field_key: 'funding_round', scope: {countries: ['US']}}),
            field({field_key: 'rto_policy', scope: {countries: ['US', 'CA'], role_families: ['Engineering']}}),
        ]})}/>);
        expect(screen.getByTestId('coverage-scoped')).toHaveTextContent(
            'Counted as unknown because it covers only part of the company: Funding Round (Location: US); '
            + 'RTO Policy (Location: US, CA; Roles: Engineering).');
    });

    test('no such line when every fact covers the whole company, and a crawler\'s claimed domain is not a limit', () => {
        render(<EvidenceDetails evidence={evidence({fields: [
            field({field_key: 'funding_round', scope: {}}),
            field({field_key: 'rto_policy', scope: {claimed_domain: 'example.com'}}),
            field({field_key: 'locations', scope: null as unknown as Record<string, unknown>}),
        ]})}/>);
        expect(screen.queryByTestId('coverage-scoped')).toBeNull();
        expect(screen.getByTestId('field-scope-rto_policy')).toHaveTextContent('Company-wide');
        expect(screen.getByTestId('coverage-facts')).toHaveTextContent('1 of 7 tracked facts');
    });

    test('no summary line without a summary', () => {
        render(<EvidenceDetails evidence={evidence({summary: undefined, fields: [
            field({field_key: 'funding_round', scope: {countries: ['US']}}),
        ]})}/>);
        expect(screen.queryByTestId('coverage-scoped')).toBeNull();
        expect(screen.getByTestId('field-scope-funding_round')).toHaveTextContent('Covers only Location: US');
    });

    test('no link without a validated source_url, long text wraps via class', () => {
        const long = 'x'.repeat(400);
        render(<EvidenceDetails evidence={evidence({fields: [field({source_url: null, value: long,
            source_domain: ''}) as never]})}/>);
        expect(screen.queryByTestId('field-source-link-rto_policy')).toBeNull();
        expect(screen.getByTestId('field-value-rto_policy')).toHaveClass('evidence-value');
        expect(screen.getByTestId('field-evidence-rto_policy')).toHaveTextContent('Source: unknown source');
    });

    test('stale row and review marker, legacy row without status derives from stale flag', () => {
        render(<EvidenceDetails evidence={evidence({fields: [
            field({status: 'stale', stale: true, review: 'conflicted', last_verified_at: null, scope: {}}) as never,
            field({field_key: 'locations', status: undefined, stale: true, review: undefined,
                policy_days: undefined, last_verified_at: '2024-01-01T00:00:00Z'}) as never,
        ]})}/>);
        expect(screen.getByTestId('field-stale-rto_policy')).toHaveTextContent('Stale');
        expect(screen.getByTestId('field-review-rto_policy')).toHaveTextContent('Conflicting observation');
        expect(screen.getByTestId('field-evidence-rto_policy')).toHaveTextContent('Never verified');
        expect(screen.getByTestId('field-status-locations')).toHaveTextContent('Stale');
        expect(screen.queryByTestId('field-review-locations')).toBeNull();
        expect(screen.getByTestId('field-evidence-locations')).toHaveTextContent('Verified Jan 1, 2024');
    });

    test('"Check history" is a button that opens and closes its own panel of the four timestamps', () => {
        render(<EvidenceDetails evidence={evidence()}/>);
        const toggle = screen.getByRole('button', {name: 'Check history for RTO Policy'});
        const panel = document.getElementById(toggle.getAttribute('aria-controls')!) as HTMLElement;
        expect(toggle).toHaveAttribute('type', 'button');
        expect(toggle).toHaveAttribute('aria-expanded', 'false');
        expect(panel).not.toBeVisible();
        for (const label of ['Last checked', 'Last successful fetch', 'Last changed', 'Last verified']) {
            expect(within(panel).getByText(label)).toBeInTheDocument();
        }
        fireEvent.click(toggle);
        expect(toggle).toHaveAttribute('aria-expanded', 'true');
        expect(panel).toBeVisible();
        fireEvent.click(toggle);
        expect(toggle).toHaveAttribute('aria-expanded', 'false');
        expect(panel).not.toBeVisible();
    });

    test('two rows for one field each open their own history', () => {
        const error = jest.spyOn(console, 'error').mockImplementation(() => {});
        render(<EvidenceDetails evidence={evidence({fields: [field() as never, field({value: 'Office'}) as never]})}/>);
        const [first, second] = screen.getAllByRole('button', {name: 'Check history for RTO Policy'});
        const [one, two] = [first, second].map(button => button.getAttribute('aria-controls')!);
        expect(one).not.toBe(two);
        fireEvent.click(second);
        expect(document.getElementById(two)).toBeVisible();
        expect(document.getElementById(one)).not.toBeVisible();
        expect(first).toHaveAttribute('aria-expanded', 'false');
        // No duplicate React keys either.
        expect(error).not.toHaveBeenCalled();
        error.mockRestore();
    });

    test('a fact without a re-check window has none in its history', () => {
        render(<EvidenceDetails evidence={evidence({fields: [field({policy_days: undefined}) as never]})}/>);
        expect(screen.getByTestId('field-evidence-rto_policy')).not.toHaveTextContent('Re-check');
    });

    test.each([
        [{verified: 5, stale: 0, unknown: 2}, '5 verified · 2 unknown'],
        [{verified: 0, stale: 1, unknown: 0}, '1 stale'],
        [{verified: 3, stale: 2, unknown: 2}, '3 verified · 2 stale · 2 unknown'],
    ])('fact coverage leaves out zero counts and keeps each count whole (%o)', (counts, words) => {
        render(<EvidenceDetails evidence={evidence({summary: {...evidence().summary!, ...counts}})}/>);
        const note = screen.getByTestId('coverage-facts').querySelector('.evidence-record-note')!;
        expect(note.textContent).toBe(words);
        for (const part of Array.from(note.children)) expect(part).toHaveClass('text-nowrap');
    });

    test('the unknown facts are named once, under their own label, with no badge', () => {
        render(<EvidenceDetails evidence={evidence({unverified_fields: ['funding_round', 'locations']})}
                                emptyAction={<button>Suggest a value</button>}/>);
        const block = screen.getByTestId('unverified-fields');
        expect(block).toHaveTextContent(
            'Not yet verifiedFunding Round, LocationsNo source confirms these yet.Suggest a value');
        expect(block.querySelector('.evidence-badge')).toBeNull();
        expect(screen.queryByTestId('evidence-empty')).toBeNull();
    });

    test('with no evidence the row that names the facts says why, with the action beside it', () => {
        render(<EvidenceDetails evidence={evidence({fields: [], unverified_fields: ['rto_policy']})}
                                emptyAction={<button>Suggest a value</button>}/>);
        const row = screen.getByTestId('unverified-fields').querySelector<HTMLElement>('.evidence-unknown-row')!;
        expect(within(row).getByTestId('evidence-empty')).toHaveTextContent('No accepted evidence for any tracked fact');
        expect(row.nextElementSibling).toBe(screen.getByRole('button', {name: 'Suggest a value'}));
    });

    test.each([
        ['www.glassdoor.com', ['www.', 'glassdoor.com']],
        ['careers.jobs.example.co', ['careers.', 'jobs.', 'example.co']],
        ['localhost', ['localhost']],
    ])('the address %s can break after a dot, but not before its last part', (host, parts) => {
        const {container} = render(<BreakableHost host={host}/>);
        expect(container.innerHTML).toBe(parts.join('<wbr>'));
    });

    test('a pending row leads with the observed words and keeps "Not yet reviewed" whole', () => {
        render(<EvidenceDetails evidence={evidence({pending_review: [{field_key: 'rto_policy', review: 'pending',
            observed_at: '2025-03-01T00:00:00Z', source_domain: 'other.com', observed_value: 'In office'}]})}/>);
        const meta = screen.getByTestId('pending-review-rto_policy').querySelector('.evidence-row-meta')!;
        expect(meta.firstElementChild).toHaveClass('evidence-observed-value');
        expect(within(meta as HTMLElement).getByText('Not yet reviewed')).toHaveClass('text-nowrap');
    });

    test('pending review lists observed values as unverified text', () => {
        render(<EvidenceDetails evidence={evidence({pending_review: [
            {field_key: 'rto_policy', review: 'conflicted', observed_at: '2025-03-01T00:00:00Z',
                source_domain: 'other.com', observed_value: 'In office'},
            {field_key: 'locations', review: 'pending', observed_at: '2025-03-02T00:00:00Z',
                source_domain: '', observed_value: ''},
        ]})}/>);
        const section = screen.getByTestId('pending-review');
        const item = within(section).getByTestId('pending-review-rto_policy');
        expect(item).toHaveTextContent('Conflicting observation');
        expect(item).toHaveTextContent('Not yet reviewed');
        expect(item).toHaveTextContent('Observed, not verified: “In office”');
        expect(item).not.toHaveTextContent('✓');
        expect(within(section).getByTestId('pending-review-locations')).toHaveTextContent('unknown source');
    });

    test('empty state explains and offers the primary action', () => {
        render(<EvidenceDetails evidence={{fields: [], unverified_fields: [], pending_review: []}}
                                emptyAction={<button>Suggest a correction</button>}/>);
        expect(screen.getByTestId('evidence-empty')).toHaveTextContent('No accepted evidence for any tracked fact');
        expect(screen.getByRole('button', {name: 'Suggest a correction'})).toBeInTheDocument();
        expect(screen.queryByTestId('coverage-rating')).toBeNull();
    });

    test('skeleton is a polite busy status', () => {
        render(<EvidenceSkeleton/>);
        expect(screen.getByTestId('provenance-loading')).toHaveAttribute('aria-busy', 'true');
        expect(screen.getByRole('status')).toHaveTextContent('Loading evidence…');
    });
});

describe('company view CSS (#473a, #486)', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../../css/popup.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const rules = (selector: string) => css.split('}').filter(block => block.trim().startsWith(selector + ' {'));

    test('the card body is positioned so the visually hidden spans stay inside it', () => {
        expect(rules('.popup-details .card-body').join('\n')).toMatch(/position:\s*relative/);
    });

    test('popup-overlay has no consumer left: the company is a view, not a dialog', () => {
        const roots = [path.resolve(__dirname, '..'), path.resolve(__dirname, '../../../templates')];
        const users: string[] = [];
        const walk = (dir: string) => {
            for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    walk(full);
                } else if (/\.(tsx?|html)$/.test(entry.name) && !/\.test\./.test(entry.name)) {
                    if (fs.readFileSync(full, 'utf8').includes('popup-overlay')) {
                        users.push(path.basename(full));
                    }
                }
            }
        };
        roots.forEach(walk);
        expect(users).toEqual([]);
        expect(rules('.popup-overlay')).toEqual([]);
    });
});
