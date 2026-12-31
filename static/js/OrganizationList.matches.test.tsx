// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
//
// "Back to job matches" on a company page reached from /chat/ (issue #619).
import '@testing-library/jest-dom';
import * as React from 'react';
import {act, fireEvent, render, screen, waitFor} from '@testing-library/react';
import OrganizationList from './OrganizationList';
import {resetWorkspaceForTests} from './workspace/store';

const organizations = [{
    id: 1, name: 'Acme', type: 'C', url: 'https://acme.example', ranking: 1, avg_score: 4,
    funding_round: 'S', rto_policy: 'R', profile_completeness: 50, accelerated_vesting: false,
}];
const CHAT = `${window.location.origin}/chat/`;
const originalLocation = window.location;
const originalBack = window.history.back;

let referrer = '';
let entries = 2;
let back: jest.Mock;

function loadAt(url: string, from: string, state: object | null = null, props = {}) {
    referrer = from;
    window.history.replaceState(state, '', url);
    return render(<OrganizationList organizations={organizations as never} {...props}/>);
}

const button = () => screen.getByTestId('company-back');

beforeEach(() => {
    resetWorkspaceForTests();
    entries = 2;
    back = jest.fn();
    window.history.back = back;
    Object.defineProperty(document, 'referrer', {configurable: true, get: () => referrer});
    Object.defineProperty(window.history, 'length', {configurable: true, get: () => entries});
    window.scrollTo = jest.fn();
    global.fetch = jest.fn().mockImplementation((url: string) => Promise.resolve(
        url === '/api/organizations/9/'
            ? {status: 404, ok: false, json: () => Promise.resolve({})}
            : url === '/api/organizations/8/'
                ? {status: 500, ok: false, json: () => Promise.resolve({})}
                : {status: 200, ok: true, json: () => Promise.resolve({})},
    ));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
    window.history.back = originalBack;
    delete (window.history as {length?: number}).length;
    delete (document as {referrer?: string}).referrer;
    Object.defineProperty(window, 'location', {value: originalLocation, writable: true, configurable: true});
    window.history.replaceState(null, '', '/');
    jest.restoreAllMocks();
});

test('reached from the matches: the button names them and goes back once', () => {
    loadAt('/?company=1', CHAT);
    expect(button()).toHaveTextContent('Back to job matches');
    fireEvent.click(button());
    fireEvent.click(button());
    expect(back).toHaveBeenCalledTimes(1);
    // Restored from the back/forward cache, it answers again.
    act(() => {
        window.dispatchEvent(new Event('pageshow'));
    });
    fireEvent.click(button());
    expect(back).toHaveBeenCalledTimes(2);
});

test('a reload keeps the way back, whatever the referrer then says', () => {
    loadAt('/?company=1', CHAT).unmount();
    loadAt('/?company=1', '', window.history.state);
    expect(button()).toHaveTextContent('Back to job matches');
});

test('in a new tab there is no entry behind, so it goes to the matches by address', () => {
    entries = 1;
    loadAt('/?company=1', CHAT);
    // Later history in this tab does not make an entry appear behind this one.
    entries = 3;
    const state = window.history.state;
    const assign = jest.fn();
    Object.defineProperty(window, 'location', {
        value: {...originalLocation, origin: originalLocation.origin, pathname: '/', search: '?company=1', hash: '', assign},
        writable: true, configurable: true,
    });
    expect(state).toEqual({crankFromMatches: 'open'});
    fireEvent.click(button());
    expect(assign).toHaveBeenCalledWith('/chat/#job-matches');
    expect(back).not.toHaveBeenCalled();
});

test.each([
    ['a direct link', '/?company=1', '', null],
    ['another site with a /chat/ page', '/?company=1', 'https://elsewhere.example/chat/', null],
    ['another page of this site', '/?company=1', `${window.location.origin}/help/`, null],
    ['a company opened in this page, then reloaded', '/?company=1', CHAT, {crankCompanyView: true}],
])('%s leads to the results', (_name, url, from, state) => {
    loadAt(url, from, state);
    expect(button()).toHaveTextContent('Back to results');
});

test('results reached from the matches do not make a later company one of them', async () => {
    loadAt('/', CHAT);
    fireEvent.click(screen.getByText('Acme'));
    expect(button()).toHaveTextContent('Back to results');
});

test.each([[9, 'company-not-found'], [8, 'company-view-error']])(
    'company %i keeps the way back when it cannot be shown', async (id, testid) => {
        loadAt(`/?company=${id}`, CHAT);
        await waitFor(() => expect(screen.getByTestId(testid as string)).toBeInTheDocument());
        expect(button()).toHaveTextContent('Back to job matches');
        fireEvent.click(button());
        expect(back).toHaveBeenCalled();
    });

test('moving on to another company keeps the way back', () => {
    loadAt('/?company=1', CHAT);
    act(() => {
        window.dispatchEvent(new CustomEvent('crank:company-open', {detail: {organizationId: 9}}));
    });
    // The event is ignored while a view is open only for the same company.
    expect(window.location.search).toBe('?company=9');
    expect(button()).toHaveTextContent('Back to job matches');
});
