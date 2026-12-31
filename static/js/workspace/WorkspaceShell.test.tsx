// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
import '@testing-library/jest-dom';
import * as React from 'react';
import {act, fireEvent, render, screen, waitFor} from '@testing-library/react';
import WorkspaceShell from './WorkspaceShell';
import {
    closeAssistant,
    openAssistant,
    resetWorkspaceForTests,
} from './store';
import * as storeModule from './store';
import * as modalIsolation from '../modalIsolation';

jest.mock('../JobSearchChat', () => ({
    __esModule: true,
    default: (props: {autoFocusComposer?: boolean}) => mockChatInitError ? (
        <section data-testid="job-search-chat">
            <div role="alert">
                We couldn’t start the assistant.
                <button type="button" data-testid="chat-start-conversation">Start a conversation</button>
            </div>
        </section>
    ) : (
        <section data-testid="job-search-chat" data-autofocus={String(!!props.autoFocusComposer)}>
            <textarea
                data-testid="assistant-composer"
                aria-label="Message"
                disabled={mockComposerDisabled || undefined}
            />
            chat
        </section>
    ),
}));

let mockMode: 'docked' | 'drawer' | 'sheet' = 'sheet';
jest.mock('./useWorkspaceLayout', () => ({
    useWorkspaceLayout: () => mockMode,
}));

let mockComposerDisabled = false;
let mockChatInitError = false;

beforeEach(() => {
    resetWorkspaceForTests();
    document.body.className = '';
    mockMode = 'sheet';
    mockComposerDisabled = false;
    mockChatInitError = false;
    // The shell observer needs the background roots to exist.
    document.body.innerHTML = '<div class="app-shell"></div><main class="app-content"></main>';
});

function renderShell() {
    // RTL appends its container to document.body by default, so the
    // MutationObserver on .app-shell and the focus assertions see one tree.
    return render(<WorkspaceShell/>);
}

describe('WorkspaceShell', () => {
    test('closed renders only the launcher', () => {
        renderShell();
        expect(screen.getByTestId('assistant-launcher')).toBeInTheDocument();
        expect(screen.queryByTestId('assistant-panel')).not.toBeInTheDocument();
    });

    test('sheet open calls lockBackground once; close calls unlockBackground once', async () => {
        const lock = jest.spyOn(modalIsolation, 'lockBackground');
        const unlock = jest.spyOn(modalIsolation, 'unlockBackground');
        renderShell();
        act(() => openAssistant());
        await waitFor(() => expect(screen.getByTestId('assistant-panel')).toBeInTheDocument());
        expect(lock).toHaveBeenCalledTimes(1);
        act(() => closeAssistant());
        await waitFor(() => expect(screen.queryByTestId('assistant-panel')).not.toBeInTheDocument());
        expect(unlock).toHaveBeenCalledTimes(1);
        lock.mockRestore();
        unlock.mockRestore();
    });

    test('a mode change from sheet to docked while open releases the lock exactly once', async () => {
        const unlock = jest.spyOn(modalIsolation, 'unlockBackground');
        const {rerender} = renderShell();
        act(() => openAssistant());
        await waitFor(() => expect(screen.getByTestId('assistant-panel')).toBeInTheDocument());
        mockMode = 'docked';
        rerender(<WorkspaceShell/>);
        await waitFor(() => expect(unlock).toHaveBeenCalledTimes(1));
        expect(document.body.classList.contains('assistant-docked')).toBe(true);
        expect(document.body.classList.contains('assistant-sheet')).toBe(false);
        unlock.mockRestore();
    });

    test('sheet sets role=dialog + aria-modal; drawer and docked set neither', async () => {
        renderShell();
        act(() => openAssistant());
        await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());
        expect(screen.getByRole('dialog')).toHaveAttribute('aria-modal', 'true');
        act(() => closeAssistant());

        mockMode = 'drawer';
        act(() => openAssistant());
        await waitFor(() => expect(screen.getByTestId('assistant-panel')).toBeInTheDocument());
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(screen.getByTestId('assistant-panel')).not.toHaveAttribute('aria-modal');
    });

    test('Escape closes drawer and sheet but not docked', async () => {
        renderShell();
        act(() => openAssistant());
        await waitFor(() => expect(screen.getByTestId('assistant-panel')).toBeInTheDocument());
        fireEvent.keyDown(document, {key: 'Escape'});
        await waitFor(() => expect(screen.queryByTestId('assistant-panel')).not.toBeInTheDocument());

        mockMode = 'docked';
        act(() => openAssistant());
        await waitFor(() => expect(screen.getByTestId('assistant-panel')).toBeInTheDocument());
        fireEvent.keyDown(document, {key: 'Escape'});
        expect(screen.getByTestId('assistant-panel')).toBeInTheDocument();
    });

    test('body class is exactly one of the three mode classes at a time', async () => {
        renderShell();
        expect(document.body.className).toBe('');
        act(() => openAssistant());
        await waitFor(() => expect(document.body.classList.contains('assistant-sheet')).toBe(true));
        expect(document.body.classList.contains('assistant-docked')).toBe(false);
        expect(document.body.classList.contains('assistant-drawer')).toBe(false);
        act(() => closeAssistant());
        await waitFor(() => expect(document.body.className).toBe(''));
    });

    test('the main region scroll position is restored after a sheet close', async () => {
        const scrollTo = jest.fn();
        Object.defineProperty(window, 'scrollTo', {value: scrollTo, writable: true, configurable: true});
        Object.defineProperty(window, 'scrollY', {value: 240, writable: true, configurable: true});
        renderShell();
        act(() => openAssistant());
        await waitFor(() => expect(screen.getByTestId('assistant-panel')).toBeInTheDocument());
        act(() => closeAssistant());
        await waitFor(() => expect(scrollTo).toHaveBeenCalledWith(0, 240));
    });

    describe('the page changes under an open sheet (issue #486)', () => {
        let scrollTo: jest.Mock;

        const setView = (id: number | null): void => {
            const main = document.querySelector('main.app-content') as HTMLElement;
            main.innerHTML = id === null ? '' : `<section data-testid="company-view" data-organization-id="${id}">`
                + '<h2 id="organization-details-title" tabindex="-1">Company</h2></section>';
        };
        const openSheet = async (): Promise<void> => {
            act(() => openAssistant());
            await waitFor(() => expect(screen.getByTestId('assistant-panel')).toBeInTheDocument());
        };
        const closeSheet = async (): Promise<void> => {
            act(() => closeAssistant());
            await waitFor(() => expect(screen.queryByTestId('assistant-panel')).not.toBeInTheDocument());
        };

        beforeEach(() => {
            scrollTo = jest.fn();
            Object.defineProperty(window, 'scrollTo', {value: scrollTo, writable: true, configurable: true});
            Object.defineProperty(window, 'scrollY', {value: 900, writable: true, configurable: true});
        });

        test('a company view that opened under the sheet keeps its place and takes the focus on its heading', async () => {
            renderShell();
            await openSheet();
            setView(7);
            await closeSheet();

            expect(scrollTo).not.toHaveBeenCalled();
            expect(document.activeElement).toBe(document.getElementById('organization-details-title'));
        });

        test('a view replaced by another company under the sheet is treated the same way', async () => {
            setView(7);
            renderShell();
            await openSheet();
            setView(8);
            await closeSheet();

            expect(scrollTo).not.toHaveBeenCalled();
            expect(document.activeElement).toBe(document.getElementById('organization-details-title'));
        });

        test('a view removed under the sheet leaves the scroll alone and the focus goes to the launcher', async () => {
            setView(7);
            renderShell();
            await openSheet();
            setView(null);
            await closeSheet();

            expect(scrollTo).not.toHaveBeenCalled();
            await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('assistant-launcher')));
        });

        test('the same view under the sheet gets the saved scroll position and the launcher gets the focus', async () => {
            setView(7);
            renderShell();
            await openSheet();
            await closeSheet();

            expect(scrollTo).toHaveBeenCalledWith(0, 900);
            await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('assistant-launcher')));
        });

        test('the change is forgotten after one close: the next close restores the scroll again', async () => {
            renderShell();
            await openSheet();
            setView(7);
            await closeSheet();
            scrollTo.mockClear();

            await openSheet();
            await closeSheet();

            expect(scrollTo).toHaveBeenCalledWith(0, 900);
        });
    });

    // The rankings behind the sheet: without them there is no "Back to results".
    const addRankings = () => {
        const list = document.createElement('div');
        list.id = 'organization-list';
        document.body.appendChild(list);
    };

    test('focus moves into the sheet on open and returns to the launcher on close', async () => {
        addRankings();
        renderShell();
        act(() => openAssistant());
        await waitFor(() => expect(screen.getByTestId('assistant-back-to-results')).toBeInTheDocument());
        await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('assistant-back-to-results')));
        act(() => closeAssistant());
        await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('assistant-launcher')));
    });

    test('without the rankings behind it, focus moves to the sheet\'s Close button (issue #619)', async () => {
        renderShell();
        act(() => openAssistant());
        await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('assistant-close')));
        // A focus request in the sheet lands on the exit too, never on the
        // Minimize button the sheet does not show.
        await waitFor(() => expect(screen.getByTestId('assistant-composer')).toBeInTheDocument());
        screen.getByTestId('assistant-composer').focus();
        act(() => {
            window.dispatchEvent(new CustomEvent('crank:assistant-focus'));
        });
        await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('assistant-close')));
    });

    describe('the sheet\'s Menu button (issue #619)', () => {
        // The top bar's toggle, inside the shell the sheet makes inert; it
        // records what it saw at the moment it was asked to open the drawer.
        const addToggle = () => {
            const toggle = document.createElement('button');
            toggle.setAttribute('data-nav-toggle', '');
            const shell = document.querySelector<HTMLElement>('.app-shell')!;
            shell.appendChild(toggle);
            const seen: Array<{inert: boolean; focused: string | null; panel: boolean}> = [];
            toggle.addEventListener('click', () => seen.push({
                inert: shell.hasAttribute('inert'),
                focused: (document.activeElement as HTMLElement).getAttribute('data-testid'),
                panel: document.getElementById('assistant-panel') !== null,
            }));
            return seen;
        };

        test('closes the sheet, releases the page and focuses the pill before opening the drawer', async () => {
            const seen = addToggle();
            renderShell();
            act(() => openAssistant());
            fireEvent.click(await screen.findByTestId('assistant-menu'));
            await waitFor(() => expect(seen).toHaveLength(1));
            expect(seen[0]).toEqual({inert: false, focused: 'assistant-launcher', panel: false});
            // An ordinary close afterwards does not open the drawer again.
            act(() => openAssistant());
            await waitFor(() => expect(screen.getByTestId('assistant-panel')).toBeInTheDocument());
            act(() => closeAssistant());
            await waitFor(() => expect(screen.queryByTestId('assistant-panel')).not.toBeInTheDocument());
            expect(seen).toHaveLength(1);
        });

        test('returns to the pill, not a company heading, when a company opened under the sheet', async () => {
            const seen = addToggle();
            renderShell();
            act(() => openAssistant());
            await screen.findByTestId('assistant-menu');
            const view = document.createElement('section');
            view.setAttribute('data-testid', 'company-view');
            view.setAttribute('data-organization-id', '3');
            view.innerHTML = '<h1 id="organization-details-title" tabindex="-1">Acme</h1>';
            document.querySelector('main')!.appendChild(view);
            fireEvent.click(screen.getByTestId('assistant-menu'));
            await waitFor(() => expect(seen).toHaveLength(1));
            expect(seen[0].focused).toBe('assistant-launcher');
        });

        test('a page without a navigation toggle just closes the sheet', async () => {
            renderShell();
            act(() => openAssistant());
            fireEvent.click(await screen.findByTestId('assistant-menu'));
            await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('assistant-launcher')));
            expect(screen.queryByTestId('assistant-panel')).not.toBeInTheDocument();
        });
    });

    test('a focus request moves focus into the already-open assistant panel', async () => {
        // Issue #469 review MINOR: the "Focus assistant" affordance must move
        // keyboard focus to the assistant even when it is already open (e.g.
        // a docked panel has no open-transition focus effect).
        renderShell();
        mockMode = 'docked';
        act(() => openAssistant());
        await waitFor(() => expect(screen.getByTestId('assistant-panel')).toBeInTheDocument());
        await waitFor(() => expect(screen.getByTestId('assistant-composer')).toBeInTheDocument());
        act(() => {
            window.dispatchEvent(new CustomEvent('crank:assistant-focus'));
        });
        await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('assistant-composer')));
    });

    test('a consumed focus request does not re-focus on an ordinary reopen', async () => {
        // Issue #469 review MINOR: after one explicit focus request is
        // honoured, a later ordinary drawer/docked open leaves focus alone
        // (the established non-modal contract) instead of re-stealing the
        // composer because the stale counter was never consumed.
        renderShell();
        mockMode = 'docked';
        act(() => openAssistant());
        await waitFor(() => expect(screen.getByTestId('assistant-composer')).toBeInTheDocument());
        act(() => {
            window.dispatchEvent(new CustomEvent('crank:assistant-focus'));
        });
        await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('assistant-composer')));
        act(() => closeAssistant());
        await waitFor(() => expect(screen.queryByTestId('assistant-panel')).not.toBeInTheDocument());
        act(() => openAssistant());
        await waitFor(() => expect(screen.getByTestId('assistant-composer')).toBeInTheDocument());
        // Consumed request: a docked reopen must not steal focus to the composer.
        expect(document.activeElement).not.toBe(screen.getByTestId('assistant-composer'));
    });

    test('a focus request with the composer disabled falls back to an enabled control', async () => {
        // Issue #469 review MINOR: a pending/gated turn disables the composer;
        // the focus request must fall back to an enabled control instead of
        // being silently consumed with focus landing nowhere.
        mockComposerDisabled = true;
        renderShell();
        mockMode = 'docked';
        act(() => openAssistant());
        await waitFor(() => expect(screen.getByTestId('assistant-composer')).toBeInTheDocument());
        expect(screen.getByTestId('assistant-composer')).toBeDisabled();
        act(() => {
            window.dispatchEvent(new CustomEvent('crank:assistant-focus'));
        });
        // Focus lands on the first enabled control, never the disabled composer.
        await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('assistant-minimize')));
        expect(document.activeElement).not.toBe(screen.getByTestId('assistant-composer'));
        // The request was consumed so a later ordinary reopen does not re-focus.
        act(() => closeAssistant());
        await waitFor(() => expect(screen.queryByTestId('assistant-panel')).not.toBeInTheDocument());
        act(() => openAssistant());
        await waitFor(() => expect(screen.getByTestId('assistant-composer')).toBeInTheDocument());
        expect(document.activeElement).not.toBe(screen.getByTestId('assistant-minimize'));
    });

    test('a focus request during cold load focuses the composer once it is ready', async () => {
        // Issue #469 review MINOR: on a cold lazy load the composer is not yet
        // mounted, so the request must stay pending (not settle on a header
        // fallback) and be retried when ``snapshot.loaded`` commits.
        const markLoaded = jest.spyOn(storeModule, 'markWorkspaceLoaded');
        markLoaded.mockImplementation(() => {});
        renderShell();
        mockMode = 'docked';
        act(() => openAssistant());
        await waitFor(() => expect(screen.getByTestId('assistant-composer')).toBeInTheDocument());
        act(() => {
            window.dispatchEvent(new CustomEvent('crank:assistant-focus'));
        });
        // Still cold: the request is held pending, not focused to a header
        // control — the panel heading holds focus in the interim.
        expect(document.activeElement).not.toBe(screen.getByTestId('assistant-composer'));
        expect(document.activeElement).toBe(document.getElementById('assistant-panel-title'));
        // The lazy chunk commits and the store marks the workspace loaded.
        markLoaded.mockRestore();
        act(() => {
            storeModule.markWorkspaceLoaded();
        });
        await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('assistant-composer')));
    });

    test('a panel restored open is not marked user-opened, but launcher and Ask opens are (issue #479)', async () => {
        mockMode = 'docked';
        act(() => storeModule.replaceWorkspaceState('open', null));
        renderShell();
        await waitFor(() => expect(screen.getByTestId('job-search-chat')).toBeInTheDocument());
        expect(screen.getByTestId('job-search-chat')).toHaveAttribute('data-autofocus', 'false');
        act(() => openAssistant());
        await waitFor(() => expect(screen.getByTestId('job-search-chat')).toHaveAttribute('data-autofocus', 'true'));
    });

    test('a launcher click marks the panel user-opened (issue #479)', async () => {
        mockMode = 'docked';
        renderShell();
        fireEvent.click(screen.getByTestId('assistant-launcher'));
        await waitFor(() => expect(screen.getByTestId('job-search-chat')).toHaveAttribute('data-autofocus', 'true'));
    });

    test('a focus request on a chat initialization error lands inside the panel, not the background', async () => {
        mockChatInitError = true;
        const opener = document.createElement('button');
        document.body.appendChild(opener);
        opener.focus();
        renderShell();
        mockMode = 'docked';
        act(() => openAssistant());
        await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
        act(() => {
            window.dispatchEvent(new CustomEvent('crank:assistant-focus'));
        });
        await waitFor(() => expect(screen.getByTestId('assistant-panel')).toContainElement(
            document.activeElement as HTMLElement,
        ));
        expect(document.activeElement).not.toBe(opener);
        opener.remove();
    });

    test('a focus request on a chat init error targets the alert action, not the Clear context button', async () => {
        mockChatInitError = true;
        renderShell();
        mockMode = 'docked';
        act(() => openAssistant({surface: 'company', organizationId: 7, organizationName: 'Acme'}));
        await waitFor(() => expect(screen.getByTestId('assistant-clear-context')).toBeInTheDocument());
        act(() => {
            window.dispatchEvent(new CustomEvent('crank:assistant-focus'));
        });
        await waitFor(() => expect(document.activeElement)
            .toBe(screen.getByTestId('chat-start-conversation')));
    });

    test('a focus request never autofocuses the composer in sheet mode, nor the Clear context button', async () => {
        renderShell();
        act(() => openAssistant({surface: 'company', organizationId: 7, organizationName: 'Acme'}));
        await waitFor(() => expect(screen.getByTestId('assistant-composer')).toBeInTheDocument());
        act(() => {
            window.dispatchEvent(new CustomEvent('crank:assistant-focus'));
        });
        await waitFor(() => expect(screen.getByTestId('assistant-panel')).toContainElement(
            document.activeElement as HTMLElement,
        ));
        expect(document.activeElement).not.toBe(screen.getByTestId('assistant-composer'));
        expect(document.activeElement).not.toBe(screen.getByTestId('assistant-clear-context'));
    });

    test('another blocking dialog acquiring a lock closes the sheet, and keeps its isolation', async () => {
        renderShell();
        act(() => openAssistant());
        await waitFor(() => expect(screen.getByTestId('assistant-panel')).toBeInTheDocument());
        // A second blocking surface (details/suggest dialog) locks over the
        // sheet: the sheet yields and its unlock is reference-counted, so the
        // dialog's isolation survives the sheet closing.
        act(() => {
            modalIsolation.lockBackground();
        });
        await waitFor(() => expect(screen.queryByTestId('assistant-panel')).not.toBeInTheDocument());
        const shell = document.querySelector('.app-shell') as HTMLElement;
        expect(shell.hasAttribute('inert')).toBe(true);
        act(() => {
            modalIsolation.unlockBackground();
        });
        expect(shell.hasAttribute('inert')).toBe(false);
    });

    test('the launcher click opens the assistant', async () => {
        renderShell();
        fireEvent.click(screen.getByTestId('assistant-launcher'));
        await waitFor(() => expect(screen.getByTestId('assistant-panel')).toBeInTheDocument());
    });

    test('the launcher is a button with aria-expanded and aria-controls', () => {
        renderShell();
        const launcher = screen.getByTestId('assistant-launcher');
        expect(launcher.tagName).toBe('BUTTON');
        expect(launcher).toHaveAttribute('aria-expanded', 'false');
        expect(launcher).toHaveAttribute('aria-controls', 'assistant-panel');
    });

    test('minimized swaps the panel for a labelled compact restore control', async () => {
        renderShell();
        act(() => openAssistant());
        await waitFor(() => expect(screen.getByTestId('assistant-panel')).toBeInTheDocument());
        fireEvent.click(screen.getByTestId('assistant-minimize'));
        // The panel unmounts and an unambiguous text-cued chip replaces it
        // (visual review #472 round 1, item 7: icon-only was ambiguous).
        await waitFor(() => expect(screen.queryByTestId('assistant-panel')).not.toBeInTheDocument());
        const restore = screen.getByTestId('assistant-restore');
        expect(restore).toHaveTextContent('Assistant');
        expect(document.body.classList.contains('assistant-sheet')).toBe(false);
        fireEvent.click(restore);
        await waitFor(() => expect(screen.getByTestId('assistant-panel')).toBeInTheDocument());
        expect(screen.queryByTestId('assistant-restore')).not.toBeInTheDocument();
    });

    test('assistant-open is on the body exactly while the panel is open, in every mode', async () => {
        for (const mode of ['sheet', 'drawer', 'docked'] as const) {
            mockMode = mode;
            const {unmount} = renderShell();
            expect(document.body.classList.contains('assistant-open')).toBe(false);
            act(() => openAssistant());
            await waitFor(() => expect(document.body.classList.contains('assistant-open')).toBe(true));
            expect(document.body.classList.contains(`assistant-${mode}`)).toBe(true);
            act(() => closeAssistant());
            await waitFor(() => expect(document.body.classList.contains('assistant-open')).toBe(false));
            unmount();
            expect(document.body.className).toBe('');
        }
    });

    test('the launcher and the restore pill both render inside the dock row, never while open', async () => {
        renderShell();
        const dock = screen.getByTestId('assistant-dock');
        expect(dock).toContainElement(screen.getByTestId('assistant-launcher'));
        act(() => openAssistant());
        await waitFor(() => expect(screen.getByTestId('assistant-panel')).toBeInTheDocument());
        expect(screen.queryByTestId('assistant-dock')).not.toBeInTheDocument();
        fireEvent.click(screen.getByTestId('assistant-minimize'));
        await waitFor(() => expect(screen.getByTestId('assistant-restore')).toBeInTheDocument());
        expect(screen.getByTestId('assistant-dock')).toContainElement(screen.getByTestId('assistant-restore'));
        expect(screen.queryByTestId('assistant-launcher')).not.toBeInTheDocument();
    });
});

describe('WorkspaceShell entry placement (issue #617)', () => {
    const withSlots = () => {
        document.body.innerHTML = '<div class="app-shell"><header><span data-assistant-slot="topbar"></span></header></div>'
            + '<main class="app-content"><span data-assistant-slot="title"></span></main>';
    };

    test('phones carry the launcher in the top bar slot', () => {
        withSlots();
        mockMode = 'sheet';
        renderShell();
        const launcher = screen.getByTestId('assistant-launcher');
        expect(launcher.closest('[data-assistant-slot="topbar"]')).not.toBeNull();
        expect(launcher).not.toHaveClass('assistant-launcher--floating');
        expect(launcher).toHaveAccessibleName('Assistant');
    });

    test('wider pages carry the launcher and the minimized chip in the title slot', async () => {
        withSlots();
        mockMode = 'drawer';
        renderShell();
        expect(screen.getByTestId('assistant-launcher').closest('[data-assistant-slot="title"]')).not.toBeNull();
        act(() => openAssistant());
        await waitFor(() => expect(screen.getByTestId('assistant-panel')).toBeInTheDocument());
        fireEvent.click(screen.getByTestId('assistant-minimize'));
        await waitFor(() => expect(screen.getByTestId('assistant-restore')).toBeInTheDocument());
        expect(screen.getByTestId('assistant-restore').closest('[data-assistant-slot="title"]')).not.toBeNull();
        expect(screen.getByTestId('assistant-restore')).toHaveAccessibleName('Assistant');
    });

    test('uses the last visible title slot, never one in a hidden row', () => {
        document.body.innerHTML = '<main class="app-content">'
            + '<span id="first" data-assistant-slot="title"></span>'
            + '<div hidden><span id="hidden" data-assistant-slot="title"></span></div>'
            + '<span id="last" data-assistant-slot="title"></span></main>';
        mockMode = 'drawer';
        renderShell();
        expect(screen.getByTestId('assistant-launcher').closest('[data-assistant-slot="title"]')?.id).toBe('last');
    });

    test('looks the slot up again when the page changes its views, and falls back when it goes', async () => {
        document.body.innerHTML = '<main><div id="organization-list"><span id="title-row" data-assistant-slot="title"></span></div></main>';
        mockMode = 'drawer';
        renderShell();
        const slotOf = () => screen.getByTestId('assistant-launcher').closest('[data-assistant-slot="title"]')?.id;
        expect(slotOf()).toBe('title-row');
        // A company view opens in the list with its own header slot, later in the document.
        const view = document.createElement('section');
        view.innerHTML = '<span id="view-header" data-assistant-slot="title"></span>';
        await act(async () => { document.getElementById('organization-list')!.appendChild(view); });
        await waitFor(() => expect(slotOf()).toBe('view-header'));
        // Back to the results: the title row's slot again.
        await act(async () => { view.remove(); });
        await waitFor(() => expect(slotOf()).toBe('title-row'));
        // The results row is hidden while the view shows: the entry is never put in it.
        await act(async () => { document.getElementById('title-row')!.setAttribute('hidden', ''); });
        await waitFor(() => expect(screen.getByTestId('assistant-launcher')).toHaveClass('assistant-launcher--floating'));
    });

    test('watches the whole document when the page has no result list', async () => {
        document.body.innerHTML = '<main id="page"></main>';
        mockMode = 'drawer';
        renderShell();
        expect(screen.getByTestId('assistant-launcher')).toHaveClass('assistant-launcher--floating');
        await act(async () => {
            document.getElementById('page')!.innerHTML = '<span id="late" data-assistant-slot="title"></span>';
        });
        await waitFor(() => expect(screen.getByTestId('assistant-launcher').closest('[data-assistant-slot="title"]')?.id).toBe('late'));
    });

    test('a page with no slot gets the floating icon-only circle, still named Assistant', () => {
        mockMode = 'docked';
        renderShell();
        const launcher = screen.getByTestId('assistant-launcher');
        expect(launcher).toHaveClass('assistant-launcher--floating');
        expect(launcher).toHaveAccessibleName('Assistant');
        expect(launcher.closest('.assistant-dock--floating')).not.toBeNull();
    });
});
