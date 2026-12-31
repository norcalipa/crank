// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
//
// Issue #626: an open form must not keep the previous person's text after a
// sign-out or account switch. app-nav.js announces both with the one
// `crank:private-state-purged` event, and only those.
import '@testing-library/jest-dom';
import {act, fireEvent, render, screen} from '@testing-library/react';
import * as React from 'react';
import SuggestCompanyHost from './SuggestCompanyHost';
import {
    closeSuggestCompany,
    getSuggestCompanySnapshot,
    installSuggestCompanyBridge,
    openSuggestCompany,
} from './controller';
import {getWorkspaceSnapshot, openAssistant, closeAssistant, resetWorkspaceForTests} from '../workspace/store';

const SECRET = 'Secret Holdings';
const purge = () => act(() => {
    document.dispatchEvent(new CustomEvent('crank:private-state-purged'));
});
const flush = () => act(async () => {
    await new Promise(resolve => setTimeout(resolve, 50));
});
const open = (context: Parameters<typeof openSuggestCompany>[0] = {source: 'rankings'}) => act(() => {
    openSuggestCompany(context);
});
const correction = {kind: 'correction' as const, source: 'company_details' as const, organizationId: 1};

const nameField = () => document.getElementById('suggest-company-name') as HTMLInputElement;
const type = (id: string, value: string) => fireEvent.change(document.getElementById(id)!, {target: {value}});
const fillSuggestion = () => {
    type('suggest-company-name', SECRET);
    type('suggest-website-url', 'https://secret.example.test');
    type('suggest-careers-url', 'https://secret.example.test/careers');
    type('suggest-reason', 'Because of my own reasons');
};
const expectEmptySuggestion = () => {
    for (const id of ['suggest-company-name', 'suggest-website-url', 'suggest-careers-url', 'suggest-reason']) {
        expect(document.getElementById(id)).toHaveValue('');
    }
};
const proposed = () => screen.getByTestId('correction-proposed-value') as HTMLInputElement;
const submit = () => act(async () => {
    fireEvent.click(screen.getByTestId('suggest-submit-btn'));
});

describe('suggest dialogs after an account change (issue #626)', () => {
    let teardown: () => void;
    let main: HTMLElement;
    let opener: HTMLButtonElement;
    let posts: Array<{resolve: (status: number) => void; reject: () => void}>;

    beforeEach(() => {
        teardown = installSuggestCompanyBridge();
        main = document.createElement('main');
        main.id = 'main-content';
        main.tabIndex = -1;
        opener = document.createElement('button');
        opener.textContent = 'opener';
        document.body.append(main, opener);
        posts = [];
        global.fetch = jest.fn((url: string, init?: RequestInit) => {
            if (init?.method !== 'POST') {
                return Promise.resolve({ok: true, json: () => Promise.resolve({})});
            }
            return new Promise((resolve, reject) => posts.push({
                resolve: (status) => resolve({
                    ok: status < 300, status, headers: {get: () => null},
                    json: () => Promise.resolve({error: 'earlier error', proposed_value: SECRET, status_label: 'Pending'}),
                }),
                reject: () => reject(new Error('offline')),
            }));
        }) as unknown as typeof fetch;
        render(<SuggestCompanyHost/>);
    });

    afterEach(() => {
        act(() => closeSuggestCompany());
        teardown();
        main.remove();
        opener.remove();
        resetWorkspaceForTests();
    });

    test('the open Suggest dialog closes and reopens empty, and the controller keeps no context', () => {
        open({source: 'rankings_empty', searchTerm: SECRET, companyName: SECRET});
        fillSuggestion();
        purge();
        expect(screen.queryByTestId('suggest-company-modal')).toBeNull();
        expect(getSuggestCompanySnapshot()).toEqual({open: false, context: null, purgeCount: expect.any(Number)});
        expect(main).not.toHaveAttribute('inert');
        open();
        expectEmptySuggestion();
    });

    test('text left behind by a close the reader did not make is discarded too', () => {
        open();
        fillSuggestion();
        // What opening a company does (OrganizationList.openView).
        act(() => closeSuggestCompany());
        purge();
        open();
        expectEmptySuggestion();
    });

    test('an open correction form closes and reopens empty', () => {
        open(correction);
        fireEvent.change(proposed(), {target: {value: SECRET}});
        purge();
        expect(screen.queryByTestId('company-correction-modal')).toBeNull();
        expect(main).not.toHaveAttribute('inert');
        open(correction);
        expect(proposed()).toHaveValue('');
    });

    test('a form reopened before the close has rendered still starts empty', () => {
        open(correction);
        fireEvent.change(proposed(), {target: {value: SECRET}});
        act(() => {
            document.dispatchEvent(new CustomEvent('crank:private-state-purged'));
            openSuggestCompany(correction);
        });
        expect(proposed()).toHaveValue('');
    });

    test.each([
        ['success', 201], ['sign-in', 401], ['error', 500], ['network failure', 0],
    ])('a late %s answer to the earlier submit neither reopens nor shows', async (_name, status) => {
        open();
        fillSuggestion();
        await submit();
        purge();
        await act(async () => {
            if (status) posts[0].resolve(status as number);
            else posts[0].reject();
        });
        expect(screen.queryByTestId('suggest-company-modal')).toBeNull();
        open();
        expectEmptySuggestion();
        expect(screen.queryByTestId('suggest-success')).toBeNull();
        expect(screen.queryByTestId('suggest-auth-required')).toBeNull();
        expect(screen.queryByTestId('suggest-error')).toBeNull();
        expect(screen.getByTestId('suggest-submit-btn')).toBeEnabled();
    });

    test('a discarded submit does not release the double-submit guard of the next one', async () => {
        open();
        fillSuggestion();
        await submit();
        purge();
        open();
        fillSuggestion();
        const form = nameField().closest('form')!;
        await act(async () => {
            fireEvent.submit(form);
        });
        await act(async () => posts[0].resolve(201));
        await act(async () => {
            fireEvent.submit(form);
        });
        expect(posts).toHaveLength(2);
    });

    const closes: Array<[string, () => void]> = [
        ['Cancel', () => fireEvent.click(screen.getByRole('button', {name: 'Cancel'}))],
        ['Escape', () => fireEvent.keyDown(document, {key: 'Escape'})],
    ];

    test.each(closes)('%s during a submit keeps the answer for the reopened dialog', async (_name, close) => {
        open();
        fillSuggestion();
        await submit();
        close();
        expect(screen.queryByTestId('suggest-company-modal')).toBeNull();
        await act(async () => posts[0].resolve(201));
        open();
        expect(screen.getByTestId('suggest-success')).toBeInTheDocument();
    });

    test.each(closes)('a submit cancelled with %s cannot be sent twice', async (_name, close) => {
        open();
        fillSuggestion();
        await submit();
        close();
        open();
        expectEmptySuggestion();
        fillSuggestion();
        await submit();
        expect(posts).toHaveLength(1);
        await act(async () => posts[0].resolve(201));
        expect(screen.getByTestId('suggest-success')).toBeInTheDocument();
    });

    test.each(closes)('an account change after %s still discards the answer', async (_name, close) => {
        open();
        fillSuggestion();
        await submit();
        close();
        purge();
        await act(async () => posts[0].resolve(201));
        open();
        expectEmptySuggestion();
        expect(screen.queryByTestId('suggest-success')).toBeNull();
    });

    test('a late answer to a discarded correction shows nothing', async () => {
        open(correction);
        fireEvent.change(screen.getByTestId('correction-field'), {target: {value: 'rto_policy'}});
        fireEvent.change(proposed(), {target: {value: SECRET}});
        fireEvent.change(screen.getByTestId('correction-evidence-url'), {target: {value: 'https://example.test'}});
        await act(async () => {
            fireEvent.submit(screen.getByTestId('correction-form'));
        });
        purge();
        await act(async () => posts[0].resolve(201));
        expect(screen.queryByTestId('company-correction-modal')).toBeNull();
        open(correction);
        expect(proposed()).toHaveValue('');
        expect(screen.queryByTestId('correction-status')).toBeNull();
    });

    test.each([['Suggest', {source: 'rankings' as const}], ['correction', correction]])(
        'focus leaves the closed %s dialog for the main content, not an opener about to go', async (_name, context) => {
            opener.focus();
            const aimed = jest.spyOn(opener, 'focus');
            open(context);
            await flush();
            purge();
            // Removed well after the close, as the assistant's cards are.
            await flush();
            opener.remove();
            expect(aimed).not.toHaveBeenCalled();
            expect(main).toHaveFocus();
        });

    test.each([['Suggest', {source: 'rankings' as const}], ['correction', correction]])(
        'focus leaves the closed %s dialog for the main content when the opener is gone', async (_name, context) => {
            const row = document.createElement('div');
            row.setAttribute('data-organization-id', '1');
            row.tabIndex = 0;
            row.getBoundingClientRect = () => ({height: 20} as DOMRect);
            document.body.appendChild(row);
            opener.focus();
            open(context);
            await flush();
            opener.remove();
            purge();
            await flush();
            expect(main).toHaveFocus();
            row.remove();
        });

    test.each([['Suggest', {source: 'rankings' as const}], ['correction', correction]])(
        'a reader already outside the %s dialog is not moved', async (_name, context) => {
            opener.focus();
            open(context);
            await flush();
            const elsewhere = document.createElement('input');
            document.body.appendChild(elsewhere);
            elsewhere.focus();
            purge();
            await flush();
            expect(elsewhere).toHaveFocus();
            elsewhere.remove();
        });

    test('the assistant the account change closed is not reopened; focus goes to the main content', async () => {
        const card = document.createElement('button');
        card.setAttribute('data-testid', 'suggest-correction-org-1');
        document.body.appendChild(card);
        card.focus();
        act(() => openAssistant());
        open(correction);
        act(() => closeAssistant());
        await flush();
        card.remove();
        purge();
        await flush();
        expect(getWorkspaceSnapshot().visibility).toBe('closed');
        expect(main).toHaveFocus();
    });

    test.each([['Suggest', {source: 'rankings' as const}], ['correction', correction]])(
        'nothing closes the %s dialog short of an account change', async (name, context) => {
            open(context);
            const field = name === 'Suggest' ? nameField() : proposed();
            fireEvent.change(field, {target: {value: SECRET}});
            act(() => {
                window.dispatchEvent(new Event('focus'));
                window.dispatchEvent(new Event('blur'));
                document.dispatchEvent(new Event('visibilitychange'));
                // A failed account check, then one that finds the same account.
                document.dispatchEvent(new CustomEvent('crank:auth-hydrated', {
                    detail: {authenticated: false, username: null, unobserved: true},
                }));
                document.dispatchEvent(new CustomEvent('crank:auth-hydrated', {
                    detail: {authenticated: true, username: 'same', unobserved: false},
                }));
            });
            await flush();
            expect(field).toBeInTheDocument();
            expect(field).toHaveValue(SECRET);
        });

    test('removing the bridge stops listening for account changes', () => {
        teardown();
        open();
        purge();
        expect(screen.getByTestId('suggest-company-modal')).toBeInTheDocument();
        teardown = installSuggestCompanyBridge();
    });
});
