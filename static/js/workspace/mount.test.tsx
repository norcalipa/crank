// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
import '@testing-library/jest-dom';
import {waitFor} from '@testing-library/react';
import {getWorkspaceSnapshot, resetWorkspaceForTests} from './store';

describe('surfaceFromPath', () => {
    test.each([
        ['/chat/', 'chat'],
        ['/help/', 'help'],
        ['/privacy/', 'help'],
        ['/organization/7/', 'company'],
        ['/', 'rankings'],
        ['/algo/3/', 'rankings'],
    ])('%s → %s', (pathname, expected) => {
        jest.isolateModules(() => {
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const {surfaceFromPath} = require('./mount');
            expect(surfaceFromPath(pathname)).toBe(expected);
        });
    });
});

describe('workspace mount', () => {
    beforeEach(() => {
        resetWorkspaceForTests();
        document.body.innerHTML = '';
        jest.resetModules();
    });

    test('host present → mounts the shell', async () => {
        const host = document.createElement('div');
        host.id = 'assistant-workspace';
        document.body.appendChild(host);
        jest.isolateModules(() => {
            require('./mount');
        });
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await waitFor(() => expect(host.querySelector('[data-testid="assistant-launcher"]')).toBeTruthy());
    });

    test('a pinned host opens the assistant on load', async () => {
        const host = document.createElement('div');
        host.id = 'assistant-workspace';
        host.dataset.assistantPinned = 'true';
        document.body.appendChild(host);
        jest.isolateModules(() => {
            require('./mount');
        });
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await waitFor(() => expect(host.querySelector('[data-testid="assistant-panel"]')).toBeTruthy());
    });

    test('host absent → no-op, no throw', () => {
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        jest.isolateModules(() => {
            require('./mount');
        });
        expect(() => document.dispatchEvent(new Event('DOMContentLoaded'))).not.toThrow();
        expect(document.body.querySelector('[data-testid="assistant-launcher"]')).toBeNull();
        expect(errorSpy).not.toHaveBeenCalled();
        errorSpy.mockRestore();
    });

    function mountPinned(dataset: Record<string, string>): HTMLElement {
        const host = document.createElement('div');
        host.id = 'assistant-workspace';
        host.dataset.assistantPinned = 'true';
        Object.assign(host.dataset, dataset);
        document.body.appendChild(host);
        jest.isolateModules(() => {
            require('./mount');
        });
        document.dispatchEvent(new Event('DOMContentLoaded'));
        return host;
    }

    describe('going back to the matches on a phone (issue #619)', () => {
        const record = (visibility: string, key = 'alice') => window.sessionStorage.setItem('crank:workspace:v1', JSON.stringify({
            v: 1, account: {status: 'authenticated', key}, visibility, context: {}, savedAt: 0,
        }));
        const loadedBy = (type: string) => {
            window.performance.getEntriesByType = jest.fn(() => [{type}]) as never;
        };
        const original = window.performance.getEntriesByType;
        const load = async (hash = '') => {
            window.history.replaceState({}, '', `/chat/${hash}`);
            // The mount decides synchronously; the panel itself is not under test.
            jest.doMock('./WorkspaceShell', () => ({__esModule: true, default: () => null}));
            mountPinned({authenticated: 'true', accountKey: 'alice'});
            return getWorkspaceSnapshot().visibility;
        };
        afterEach(() => {
            window.performance.getEntriesByType = original;
            delete (window as {matchMedia?: unknown}).matchMedia;
            window.sessionStorage.clear();
            window.history.replaceState({}, '', '/');
            jest.dontMock('./WorkspaceShell');
        });

        test.each([
            ['back_forward', 'closed', 'closed'],
            ['back_forward', 'open', 'open'],
            ['back_forward', 'minimized', 'open'],
            ['navigate', 'closed', 'open'],
            ['reload', 'closed', 'open'],
        ])('a %s load with the panel saved %s leaves it %s', async (type, saved, expected) => {
            loadedBy(type);
            record(saved);
            expect(await load()).toBe(expected);
        });

        test("another account's closed panel says nothing", async () => {
            loadedBy('back_forward');
            record('closed', 'bob');
            expect(await load()).toBe('open');
        });

        test('with no saved record, or no navigation timing, it opens', async () => {
            loadedBy('back_forward');
            expect(await load()).toBe('open');
        });

        test('a browser without navigation timing opens it', async () => {
            window.performance.getEntriesByType = undefined as never;
            record('closed');
            expect(await load()).toBe('open');
        });

        test('"Back to job matches" by address leaves it shut', async () => {
            loadedBy('navigate');
            expect(await load('#job-matches')).toBe('closed');
        });

        test('a wider screen opens it as before', async () => {
            window.matchMedia = ((query: string) => ({
                matches: true, media: query, addEventListener: () => undefined, removeEventListener: () => undefined,
            })) as never;
            loadedBy('back_forward');
            record('closed');
            expect(await load('#job-matches')).toBe('open');
        });
    });

    test('seeds the company context and account from the pinned host before opening', () => {
        window.history.replaceState({}, '', '/chat/?company=12');
        mountPinned({authenticated: 'true', accountKey: 'alice', selectedCompanyId: '12'});
        const snapshot = getWorkspaceSnapshot();
        expect(snapshot.context).toMatchObject({surface: 'chat', organizationId: 12});
        expect(snapshot.account).toEqual({status: 'authenticated', key: 'alice'});
        expect(snapshot.visibility).toBe('open');
        window.history.replaceState({}, '', '/');
    });

    test('seeds the server-rendered company name together with the id (issue #479 AC-2)', () => {
        window.history.replaceState({}, '', '/chat/?company=12');
        mountPinned({
            authenticated: 'true', accountKey: 'alice', selectedCompanyId: '12', selectedCompanyName: 'Gamma Corp',
        });
        expect(getWorkspaceSnapshot().context)
            .toEqual({surface: 'chat', organizationId: 12, organizationName: 'Gamma Corp'});
        window.history.replaceState({}, '', '/');
    });

    test('URL-seeded company replaces a conflicting persisted entity in the real mount order', () => {
        window.sessionStorage.setItem('crank:workspace:v1', JSON.stringify({
            v: 1,
            account: {status: 'authenticated', key: 'alice'},
            visibility: 'open',
            context: {organizationId: 7, organizationName: 'Acme'},
            savedAt: 1,
        }));
        window.history.replaceState({}, '', '/chat/?company=12');
        mountPinned({authenticated: 'true', accountKey: 'alice', selectedCompanyId: '12'});
        const context = getWorkspaceSnapshot().context;
        expect(context).toEqual({surface: 'chat', organizationId: 12});
        const saved = JSON.parse(window.sessionStorage.getItem('crank:workspace:v1') as string);
        expect(saved.context).toEqual({organizationId: 12});
        window.sessionStorage.clear();
        window.history.replaceState({}, '', '/');
    });

    test('ignores an invalid selected company id and seeds an anonymous account', () => {
        mountPinned({authenticated: 'false', selectedCompanyId: 'abc'});
        const snapshot = getWorkspaceSnapshot();
        expect(snapshot.context?.organizationId).toBeUndefined();
        expect(snapshot.account).toEqual({status: 'anonymous', key: ''});
    });

    test('a non-pinned host leaves the account unknown until hydration', () => {
        const host = document.createElement('div');
        host.id = 'assistant-workspace';
        document.body.appendChild(host);
        jest.isolateModules(() => {
            require('./mount');
        });
        document.dispatchEvent(new Event('DOMContentLoaded'));
        expect(getWorkspaceSnapshot().account.status).toBe('unknown');
        document.dispatchEvent(new CustomEvent('crank:auth-hydrated', {detail: {authenticated: true, username: 'alice'}}));
        expect(getWorkspaceSnapshot().account).toEqual({status: 'authenticated', key: 'alice'});
    });
});
