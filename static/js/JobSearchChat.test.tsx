// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
import '@testing-library/jest-dom';
import {render, screen, fireEvent, createEvent, waitFor, act, within} from '@testing-library/react';
import * as React from 'react';

import {
    clearWorkspaceContext,
    getWorkspaceSnapshot, setPrioritiesEditorOpen,
    resetWorkspaceForTests,
    setWorkspaceAccount,
    setWorkspaceContext,
} from './workspace/store';
import {accountDigest} from './workspace/persistence';
import JobSearchChat, {AssistantState, AssistantStatus, ChatMessage} from './JobSearchChat';
import {useTranscriptScroll} from './chat/useTranscriptScroll';
import {CONFIRM_ARM_DELAY_MS} from './chat/confirmArmDelay';

// The real hook, watched: the wiring tests read what the chat passes it.
jest.mock('./chat/useTranscriptScroll', () => {
    const actual = jest.requireActual('./chat/useTranscriptScroll');
    return {...actual, useTranscriptScroll: jest.fn(actual.useTranscriptScroll)};
});

// The conversation controls live in the More menu (issue #483).
const openMore = () => {
    const more = screen.getByTestId('conversation-more');
    if (more.getAttribute('aria-expanded') !== 'true') fireEvent.click(more);
};
const chooseMenuItem = (testId: string) => {
    openMore();
    fireEvent.click(screen.getByTestId(testId));
};
// A press on the confirm button is ignored until CONFIRM_ARM_DELAY_MS after
// its confirmation opened (by the clock of its events and by the clock of its
// handlers), so this press is made after the delay on both.
const confirmPanelAction = () => {
    const confirm = screen.getByTestId('confirm-action');
    const click = createEvent.click(confirm);
    Object.defineProperty(click, 'timeStamp', {value: click.timeStamp + CONFIRM_ARM_DELAY_MS});
    const real = performance.now();
    const clock = jest.spyOn(performance, 'now').mockReturnValue(real + CONFIRM_ARM_DELAY_MS);
    try {
        fireEvent(confirm, click);
    } finally {
        clock.mockRestore();
    }
};
const startNewConversation = () => { chooseMenuItem('conversation-new'); confirmPanelAction(); };
const deleteConversation = () => { chooseMenuItem('conversation-delete'); confirmPanelAction(); };

function jsonResponse(payload: unknown, status = 200): Response {
    return new Response(JSON.stringify(payload), {
        status,
        headers: {'Content-Type': 'application/json'},
    });
}

function emptyConversation(id: number, messages: ChatMessage[] = []) {
    return {
        id,
        active: true,
        created: null,
        modified: null,
        messages,
        preferences_changed: false,
    };
}

function assistantMessage(id: number, content: string, preferences_changed = false, results: any = null): ChatMessage {
    return {id, role: 'assistant', content, preferences_changed, created: null, results};
}

function userMessage(content: string): ChatMessage {
    return {id: 1, role: 'user', content, preferences_changed: false, created: null, results: null};
}

function assistantStatus(state: AssistantState, actions: string[] = []): {state: AssistantState; actions: string[]; checked_at: string} {
    return {state, actions, checked_at: '2026-09-14T00:00:00Z'};
}

function statusResponse(state: AssistantState, actions: string[] = []): Response {
    return jsonResponse(assistantStatus(state, actions));
}

// Fetch mock for suites written before the advisory status check (issue
// #457): the status URL always answers 'ready' and never reaches the queued
// mock, so those suites keep their exact fetch order and call counts.
function statusAwareFetch(): jest.Mock {
    const queue = jest.fn();
    const route = (input: RequestInfo | URL, init?: RequestInit) =>
        String(input).includes('/api/agent/assistant-status/')
            ? Promise.resolve(statusResponse('ready'))
            : queue(input, init);
    return new Proxy(route, {
        get: (_target, prop) => (prop === STATUS_AWARE ? true : (queue as any)[prop]),
    }) as unknown as jest.Mock;
}

const STATUS_AWARE = Symbol('statusAwareFetch');

function isStatusAware(fetchMock: unknown): boolean {
    return Boolean((fetchMock as any)[STATUS_AWARE]);
}

function userTurn(content: string, key: string, deliveryState: ChatMessage['delivery_state'], id = 1, retryAvailable?: boolean): ChatMessage {
    return {id, role: 'user', content, preferences_changed: false, created: null, results: null, idempotency_key: key, delivery_state: deliveryState, retry_available: retryAvailable};
}

// In-flight markers are stored per turn (conversation id + turn key) so
// concurrent turns/tabs cannot overwrite each other's recovery state.
function inflightKeyFor(conversationId: number, key: string): string {
    return `crank:jobsearch:inflight:${conversationId}:${key}`;
}

async function renderChat(existingMessages: ChatMessage[] = []) {
    // Mount order: the advisory status check fires first, then the resume.
    // A status-aware fetch mock answers the check itself.
    if (!isStatusAware(global.fetch)) {
        (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
    }
    // Resume the user's most recent conversation on mount.
    (global.fetch as jest.Mock).mockResolvedValueOnce(
        jsonResponse(emptyConversation(42, existingMessages)),
    );
    render(<JobSearchChat/>);
    // Wait until resume resolves and the input is enabled. The composer is
    // enabled while history is still loading, but a submit is dropped until
    // loading clears, so wait for the loading indicator to go away too.
    await screen.findByLabelText('Message');
    await waitFor(() => expect(screen.getByLabelText('Message')).toBeEnabled());
    await waitFor(() => expect(screen.queryByTestId('chat-loading')).not.toBeInTheDocument());
}

async function renderChatAs(existingMessages: ChatMessage[]) {
    // Render returning the instance handle for tests that mount twice.
    (global.fetch as jest.Mock).mockResolvedValueOnce(
        jsonResponse(emptyConversation(42, existingMessages)),
    );
    const instance = render(<JobSearchChat/>);
    await screen.findByLabelText('Message');
    await waitFor(() => expect(screen.getByLabelText('Message')).toBeEnabled());
    await waitFor(() => expect(screen.queryByTestId('chat-loading')).not.toBeInTheDocument());
    return instance;
}

function lastPostedKey(fetchMock: jest.Mock): string {
    const posts = postBodies(fetchMock, messageUrl());
    return posts[posts.length - 1].idempotency_key;
}

// The advisory pre-send status check (issue #457) runs before the POST, so a
// send's POST is issued a tick after the click: wait for it, then read its key.
async function postedKeyAfterSend(fetchMock: jest.Mock): Promise<string> {
    await waitFor(() => expect(postBodies(fetchMock, messageUrl()).length).toBeGreaterThan(0));
    return lastPostedKey(fetchMock);
}

// Hold the next fetch open and settle it on demand, so a test can queue the
// follow-up reconcile response before the send's outcome lands.
function holdNextFetch(fetchMock: jest.Mock): (outcome: Response | Error) => void {
    let settle: (outcome: Response | Error) => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve, reject) => {
        settle = (outcome) => (outcome instanceof Error ? reject(outcome) : resolve(outcome));
    }));
    return (outcome) => settle(outcome);
}

function messageUrl() {
    return '/api/agent/conversations/42/';
}

function postBodies(fetchMock: jest.Mock, urlPrefix: string) {
    return fetchMock.mock.calls
        .filter(([url]) => String(url).startsWith(urlPrefix))
        .filter(([, init]) => typeof (init as RequestInit)?.body === 'string')
        .map(([, init]) => JSON.parse((init as RequestInit).body as string));
}

const originalResizeObserver = globalThis.ResizeObserver;

describe('JobSearchChat', () => {
    beforeEach(() => {
        global.fetch = jest.fn();
    });

    afterEach(() => {
        resetWorkspaceForTests();
        jest.restoreAllMocks();
        // Restore ResizeObserver so a mock leaking from a failing test cannot
        // affect later tests (MINOR-3).
        if (originalResizeObserver === undefined) {
            delete (globalThis as {ResizeObserver?: unknown}).ResizeObserver;
        } else {
            (globalThis as {ResizeObserver?: unknown}).ResizeObserver = originalResizeObserver;
        }
    });

    // jsdom implements requestAnimationFrame as a real ~16ms timer. Use this to
    // flush the height measurement before asserting on rendered style.
    function flushRaf(): Promise<void> {
        return new Promise((resolve) => {
            const id = window.requestAnimationFrame(() => {
                window.cancelAnimationFrame(id);
                resolve();
            });
        });
    }

    describe('measured custom properties (issue #483: the card takes its height from the panel)', () => {
        // Mounts the chat inside panel markup, the only place production mounts it.
        async function renderInPanel(panelHeight = 0) {
            const panelBody = document.createElement('div');
            panelBody.className = 'assistant-panel-body';
            if (panelHeight) Object.defineProperty(panelBody, 'clientHeight', {configurable: true, value: panelHeight});
            const container = document.createElement('div');
            panelBody.append(container);
            document.body.appendChild(panelBody);
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(42, [])));
            const view = render(<JobSearchChat/>, {container});
            await within(container).findByLabelText('Message');
            await waitFor(() => expect(within(container).queryByTestId('chat-loading')).not.toBeInTheDocument());
            return {panelBody, chat: within(container).getByTestId('job-search-chat'), ...view};
        }
        const remeasure = async () => {
            await act(async () => {
                fireEvent(window, new Event('resize'));
                await flushRaf();
            });
        };
        const stubVisualViewport = (height: number) => {
            const viewport = {height, addEventListener: jest.fn(), removeEventListener: jest.fn()};
            Object.defineProperty(window, 'visualViewport', {configurable: true, writable: true, value: viewport});
            return viewport;
        };
        afterEach(() => {
            delete (window as {visualViewport?: unknown}).visualViewport;
            document.querySelectorAll('.assistant-panel-body').forEach((el) => el.remove());
        });

        test('writes four custom properties and no height, and marks no scroll owner', async () => {
            await renderChat();
            await act(async () => { await flushRaf(); });
            const chat = screen.getByTestId('job-search-chat');
            const log = screen.getByRole('log');
            expect(chat.style.getPropertyValue('--chat-stack-max')).toBe('96px');
            expect(chat.style.getPropertyValue('--chat-stack-cover-max')).toBe('96px');
            expect(chat.style.getPropertyValue('--chat-notices-max')).toBe('64px');
            expect(chat.style.getPropertyValue('--chat-keyboard-inset')).toBe('0px');
            expect(chat.style.height).toBe('');
            expect(chat.style.minHeight).toBe('');
            expect(chat.style.length).toBe(4);
            // The transcript is always the scroller: its sizing lives in the stylesheet.
            expect(log.getAttribute('style')).toBeNull();
            expect(document.querySelector('[data-scroll-owner]')).toBeNull();
        });

        test('caps the inline panel stack to the room between header and composer', async () => {
            await renderChat();
            const chat = screen.getByTestId('job-search-chat');
            await act(async () => { await flushRaf(); });
            // Unmeasured layout (all rects zero) keeps the floor.
            expect(chat.style.getPropertyValue('--chat-stack-max')).toBe('96px');

            const header = chat.querySelector('.card-header') as HTMLElement;
            const form = chat.querySelector('form') as HTMLElement;
            jest.spyOn(header, 'getBoundingClientRect').mockReturnValue({bottom: 100} as DOMRect);
            jest.spyOn(form, 'getBoundingClientRect').mockReturnValue({top: 400, bottom: 520} as DOMRect);
            await remeasure();
            expect(chat.style.getPropertyValue('--chat-stack-max')).toBe('288px');
            // A confirmation may also cover the (inert) composer band: down to 4px above the form's bottom.
            expect(chat.style.getPropertyValue('--chat-stack-cover-max')).toBe('416px');
        });

        test('caps footer notices at 40% of the card', async () => {
            await renderChat();
            const chat = screen.getByTestId('job-search-chat');
            Object.defineProperty(chat, 'offsetHeight', {configurable: true, value: 752});
            await remeasure();
            expect(chat.style.getPropertyValue('--chat-notices-max')).toBe('301px');
        });

        test('caps footer notices at 40% of the panel body where the card is taller than it', async () => {
            const {chat} = await renderInPanel(250);
            Object.defineProperty(chat, 'offsetHeight', {configurable: true, value: 900});
            await remeasure();
            expect(chat.style.getPropertyValue('--chat-notices-max')).toBe('100px');
            // A card that fits in the panel is the base again.
            Object.defineProperty(chat, 'offsetHeight', {configurable: true, value: 200});
            await remeasure();
            expect(chat.style.getPropertyValue('--chat-notices-max')).toBe('80px');
        });

        test('uses the card alone while the panel body has no height yet', async () => {
            const {chat} = await renderInPanel();
            Object.defineProperty(chat, 'offsetHeight', {configurable: true, value: 500});
            await remeasure();
            expect(chat.style.getPropertyValue('--chat-notices-max')).toBe('200px');
        });

        test('the keyboard inset is how far the panel body reaches below the visual viewport', async () => {
            const viewport = stubVisualViewport(500);
            const {panelBody, chat} = await renderInPanel(700);
            jest.spyOn(panelBody, 'getBoundingClientRect').mockReturnValue({bottom: 800.4} as DOMRect);
            await remeasure();
            expect(chat.style.getPropertyValue('--chat-keyboard-inset')).toBe('300px');
            // The keyboard closes: the visual viewport reaches past the panel again.
            viewport.height = 844;
            await remeasure();
            expect(chat.style.getPropertyValue('--chat-keyboard-inset')).toBe('0px');
        });

        test('a pinch zoom is not a keyboard: a scaled visual viewport leaves the inset at 0px', async () => {
            const viewport = stubVisualViewport(333) as {height: number; scale?: number};
            viewport.scale = 2;
            const {panelBody, chat} = await renderInPanel(700);
            jest.spyOn(panelBody, 'getBoundingClientRect').mockReturnValue({bottom: 667} as DOMRect);
            await remeasure();
            expect(chat.style.getPropertyValue('--chat-keyboard-inset')).toBe('0px');
            // Zoomed back to 1x, the same height is a keyboard again.
            viewport.scale = 1;
            await remeasure();
            expect(chat.style.getPropertyValue('--chat-keyboard-inset')).toBe('334px');
        });

        test('measures again when the visual viewport resizes, on that listener alone', async () => {
            const handlers: Array<() => void> = [];
            const viewport = stubVisualViewport(700);
            viewport.addEventListener.mockImplementation((type: string, handler: () => void) => {
                if (type === 'resize') handlers.push(handler);
            });
            const {panelBody, chat} = await renderInPanel(700);
            jest.spyOn(panelBody, 'getBoundingClientRect').mockReturnValue({bottom: 700} as DOMRect);
            await act(async () => { await flushRaf(); });
            expect(chat.style.getPropertyValue('--chat-keyboard-inset')).toBe('0px');
            viewport.height = 400;
            await act(async () => {
                handlers.forEach((handler) => handler());
                await flushRaf();
            });
            expect(chat.style.getPropertyValue('--chat-keyboard-inset')).toBe('300px');
        });

        test('the keyboard inset is 0px without a visualViewport, and outside the assistant panel', async () => {
            const {panelBody, chat, unmount} = await renderInPanel(700);
            jest.spyOn(panelBody, 'getBoundingClientRect').mockReturnValue({bottom: 800} as DOMRect);
            await remeasure();
            expect(chat.style.getPropertyValue('--chat-keyboard-inset')).toBe('0px');
            unmount();

            stubVisualViewport(100);
            await renderChat();
            await remeasure();
            expect(screen.getByTestId('job-search-chat').style.getPropertyValue('--chat-keyboard-inset')).toBe('0px');
        });

        test('measures the stack cap without a composer (init error state)', async () => {
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({detail: 'boom'}, 500));
            render(<JobSearchChat/>);
            await screen.findByText(/restore your previous conversation/i);
            await act(async () => { await flushRaf(); });
            expect(screen.getByTestId('job-search-chat').style.getPropertyValue('--chat-stack-max')).toBe('96px');
        });

        test('keeps measuring inside the assistant panel while the init error shows, then observes the new footer', async () => {
            const observed: Element[] = [];
            class MockResizeObserver {
                observe = (el: Element) => { observed.push(el); };
                disconnect = jest.fn();
            }
            (globalThis as {ResizeObserver?: unknown}).ResizeObserver = MockResizeObserver;
            const panelBody = document.createElement('div');
            panelBody.className = 'assistant-panel-body';
            const container = document.createElement('div');
            panelBody.append(container);
            document.body.appendChild(panelBody);
            const errors: unknown[] = [];
            const onError = (e: ErrorEvent) => { errors.push(e.error); e.preventDefault(); };
            window.addEventListener('error', onError);
            try {
                (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
                (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({detail: 'boom'}, 500));
                render(<JobSearchChat/>, {container});
                await screen.findByText(/restore your previous conversation/i);
                await act(async () => {
                    fireEvent(window, new Event('resize'));
                    await flushRaf();
                    await flushRaf();
                });
                expect(errors).toEqual([]);
                expect(screen.getByTestId('job-search-chat').style.getPropertyValue('--chat-stack-max')).toBe('96px');
                expect(panelBody.querySelector('.chat-footer')).toBeNull();

                (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(43, []), 201));
                fireEvent.click(screen.getByRole('button', {name: 'Start a conversation'}));
                await screen.findByLabelText('Message');
                const footer = panelBody.querySelector('.chat-footer');
                expect(footer).not.toBeNull();
                expect(observed).toContain(footer);
            } finally {
                window.removeEventListener('error', onError);
            }
        });

        test('observes its own card, header and footer, and nothing outside the chat', async () => {
            const observe = jest.fn();
            const disconnect = jest.fn();
            class MockResizeObserver {
                observe = observe;
                disconnect = disconnect;
            }
            (globalThis as {ResizeObserver?: unknown}).ResizeObserver = MockResizeObserver;
            const panelBody = document.createElement('div');
            panelBody.className = 'assistant-panel-body';
            const priorities = document.createElement('section');
            priorities.setAttribute('data-testid', 'priorities-sidebar');
            const container = document.createElement('div');
            panelBody.append(priorities, container);
            document.body.appendChild(panelBody);
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(42, [])));
            const {unmount} = render(<JobSearchChat/>, {container});
            await screen.findByLabelText('Message');
            const chat = screen.getByTestId('job-search-chat');
            const observed = observe.mock.calls.map(([el]) => el as Element);
            // The card's box follows the panel and the block above it; the header
            // grows with inline confirmations; the footer with notices and drafts.
            expect(observed).toContain(chat);
            expect(observed).toContain(chat.querySelector('.card-header'));
            expect(observed).toContain(chat.querySelector('.chat-footer'));
            expect(observed.every((el) => chat.contains(el))).toBe(true);
            unmount();
            expect(disconnect).toHaveBeenCalled();
        });

        test('removes its window and visualViewport listeners on unmount', async () => {
            const viewport = stubVisualViewport(600);
            const added = jest.spyOn(window, 'addEventListener');
            const removed = jest.spyOn(window, 'removeEventListener');
            const {unmount} = await renderInPanel(700);
            const resizeHandlers = (spy: jest.SpyInstance | jest.Mock) => spy.mock.calls.filter(([type]) => type === 'resize').map(([, fn]) => fn);
            expect(resizeHandlers(added).length).toBeGreaterThan(0);
            expect(resizeHandlers(viewport.addEventListener).length).toBeGreaterThan(0);
            unmount();
            expect(resizeHandlers(removed)).toEqual(expect.arrayContaining(resizeHandlers(added)));
            expect(resizeHandlers(viewport.removeEventListener)).toEqual(expect.arrayContaining(resizeHandlers(viewport.addEventListener)));
        });

        describe('lets go of what it set up (issue #546 review items)', () => {
            // One mock per observer, so a cleanup that is missing for one of them cannot hide behind the other.
            const watchObservers = () => {
                const made: Array<{targets: Element[]; disconnect: jest.Mock}> = [];
                class MockResizeObserver {
                    targets: Element[] = [];
                    disconnect = jest.fn();
                    constructor() { made.push(this); }
                    observe = (el: Element) => { this.targets.push(el); };
                }
                (globalThis as {ResizeObserver?: unknown}).ResizeObserver = MockResizeObserver;
                return made;
            };

            test('disconnects the observer of the card and its header on unmount', async () => {
                const made = watchObservers();
                const {unmount} = await renderInPanel(700);
                const chat = screen.getByTestId('job-search-chat');
                const cardObserver = made.find((o) => o.targets.includes(chat))!;
                expect(cardObserver.targets).toContain(chat.querySelector('.card-header'));
                expect(cardObserver.disconnect).not.toHaveBeenCalled();
                unmount();
                expect(cardObserver.disconnect).toHaveBeenCalledTimes(1);
            });

            test('disconnects the footer observer on unmount', async () => {
                const made = watchObservers();
                const {unmount} = await renderInPanel(700);
                const footerObserver = made.find((o) => o.targets.some((el) => el.classList.contains('chat-footer')))!;
                expect(footerObserver.disconnect).not.toHaveBeenCalled();
                unmount();
                expect(footerObserver.disconnect).toHaveBeenCalledTimes(1);
            });

            test('cancels a pending animation frame on unmount', async () => {
                const frame = jest.spyOn(window, 'requestAnimationFrame').mockReturnValue(4242);
                const cancel = jest.spyOn(window, 'cancelAnimationFrame');
                const {unmount} = await renderInPanel(700);
                fireEvent(window, new Event('resize'));
                expect(frame).toHaveBeenCalled();
                cancel.mockClear();
                unmount();
                expect(cancel).toHaveBeenCalledWith(4242);
            });

            test('has no frame to cancel once the measure has run', async () => {
                const {unmount} = await renderInPanel(700);
                await act(async () => { await flushRaf(); });
                const cancel = jest.spyOn(window, 'cancelAnimationFrame');
                unmount();
                expect(cancel).not.toHaveBeenCalled();
            });
        });

        test('coalesces a resize burst into a single queued measure', async () => {
            await renderChat();
            await act(async () => { await flushRaf(); }); // settle mount measure
            const rafSpy = jest.spyOn(window, 'requestAnimationFrame');
            await act(async () => {
                fireEvent(window, new Event('resize'));
                fireEvent(window, new Event('resize'));
                fireEvent(window, new Event('resize'));
            });
            // The guard flag allows only one rAF to be outstanding for the burst.
            expect(rafSpy).toHaveBeenCalledTimes(1);
            await act(async () => { await flushRaf(); }); // drain the pending frame
        });
    });

    describe('rendering & accessibility semantics', () => {
        test('uses a viewport-aware flex layout with a pinned composer', async () => {
            await renderChat();
            const chat = screen.getByTestId('job-search-chat');
            const history = screen.getByLabelText('Message history');
            const composer = document.querySelector('form')!.parentElement!;
            expect(chat).toHaveClass('d-flex', 'flex-column');
            // The card's height comes from the panel's flex column, not from the script.
            expect(chat.style.minHeight).toBe('');
            expect(history).toHaveClass('chat-transcript');
            expect(composer).toHaveClass('flex-shrink-0');
        });

        test('renders an accessible input and live message history region', async () => {
            await renderChat();
            const input = screen.getByLabelText('Message');
            expect(input).toBeInTheDocument();
            expect(screen.getByRole('button', {name: 'Send message'})).toBeInTheDocument();
            // Round 2: the send control is a labeled ≥44px target, not a narrow strip.
            expect(screen.getByRole('button', {name: 'Send message'})).toHaveClass('chat-send');
            expect(screen.getByRole('button', {name: 'Send message'})).toHaveTextContent('Send');
            expect(screen.getByRole('region', {name: 'Conversation'})).toBeInTheDocument();
            expect(screen.getByRole('note')).toHaveTextContent(/AI can be wrong/i);
            expect(screen.getByLabelText('Message history')).toHaveAttribute('aria-live', 'polite');
            expect(screen.getByLabelText('Message history')).toHaveAttribute('aria-busy', 'false');
            expect(screen.getByTestId('empty-history')).toBeInTheDocument();
            expect(screen.getByTestId('empty-history')).toHaveTextContent(/Job-match status and results appear in the Job Matches panel/i);
            // Prominent primary next action (visual review #472 round 1, item 11).
            const cta = screen.getByTestId('empty-history-cta');
            expect(cta).toHaveClass('btn', 'btn-primary');
            fireEvent.click(cta);
            expect(document.activeElement).toBe(screen.getByLabelText('Message'));
        });

        test('sheet placement renders the Back-to-results microcopy instead of the beside-panel copy', async () => {
            await renderChat();
            expect(screen.getByTestId('empty-history')).toHaveTextContent(/Job Matches panel/i);
            expect(screen.getByTestId('empty-history')).not.toHaveTextContent(/on the Job Search page/i);
        });

        test('workspaceMode="sheet" renders directional Back-to-results microcopy (issue #472)', async () => {
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(42)));
            setWorkspaceAccount({status: 'authenticated', key: 'tester'});
            render(<JobSearchChat workspaceMode="sheet"/>);
            await screen.findByTestId('empty-history');
            expect(screen.getByTestId('empty-history')).toHaveTextContent(/on the Job Search page/i);
            expect(screen.getByTestId('empty-history')).not.toHaveTextContent(/Job Matches panel/i);
        });

        test('sheet mode never autofocuses; drawer focuses only when the user opened the panel; a restore does not (issue #479)', async () => {
            const mountWith = async (element: React.ReactElement) => {
                (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
                (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(42)));
                setWorkspaceAccount({status: 'authenticated', key: 'tester'});
                const view = render(element);
                await screen.findByTestId('empty-history');
                await new Promise((r) => setTimeout(r, 20));
                return view;
            };
            let view = await mountWith(<JobSearchChat workspaceMode="sheet" autoFocusComposer/>);
            expect(screen.getByLabelText('Message')).not.toHaveFocus();
            // The sheet keeps the keyboard down but still lands in the chat.
            await waitFor(() => expect(screen.getByRole('heading', {name: 'Conversation'})).toHaveFocus());
            view.unmount();
            view = await mountWith(<JobSearchChat workspaceMode="drawer"/>);
            expect(screen.getByLabelText('Message')).not.toHaveFocus();
            expect(document.activeElement).toBe(document.body);
            view.unmount();
            view = await mountWith(<JobSearchChat workspaceMode="drawer" autoFocusComposer/>);
            await waitFor(() => expect(screen.getByLabelText('Message')).toHaveFocus());
        });

        test('the load-time focus never takes focus the reader already put inside the chat or a dialog', async () => {
            const realSetTimeout = window.setTimeout;
            const held: Array<() => void> = [];
            const spy = jest.spyOn(window, 'setTimeout').mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
                if (ms === 0 && typeof fn === 'function' && String(fn).includes('workspaceMode')) { held.push(fn); return 0 as unknown as number; }
                return realSetTimeout(fn, ms, ...rest);
            }) as typeof window.setTimeout);
            try {
                (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
                (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(42)));
                setWorkspaceAccount({status: 'authenticated', key: 'tester'});
                render(<JobSearchChat workspaceMode="sheet" autoFocusComposer/>);
                const cta = await screen.findByTestId('empty-history-cta');
                cta.focus();
                held.splice(0).forEach((fn) => fn());
                expect(cta).toHaveFocus();
                expect(screen.getByRole('heading', {name: 'Conversation'})).not.toHaveFocus();
            } finally {
                spy.mockRestore();
            }
        });

        test('the load-time focus leaves focus inside an open dialog alone', async () => {
            const realSetTimeout = window.setTimeout;
            const held: Array<() => void> = [];
            const spy = jest.spyOn(window, 'setTimeout').mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
                if (ms === 0 && typeof fn === 'function' && String(fn).includes('workspaceMode')) { held.push(fn); return 0 as unknown as number; }
                return realSetTimeout(fn, ms, ...rest);
            }) as typeof window.setTimeout);
            const dialog = document.createElement('div');
            dialog.setAttribute('role', 'dialog');
            const close = document.createElement('button');
            dialog.append(close);
            document.body.append(dialog);
            try {
                (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
                (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(42)));
                setWorkspaceAccount({status: 'authenticated', key: 'tester'});
                render(<JobSearchChat workspaceMode="sheet" autoFocusComposer/>);
                await screen.findByTestId('empty-history-cta');
                close.focus();
                held.splice(0).forEach((fn) => fn());
                expect(close).toHaveFocus();
            } finally {
                spy.mockRestore();
                dialog.remove();
            }
        });

        describe('load-time focus inside the sheet dialog', () => {
            const realSetTimeout = window.setTimeout;
            let held: Array<() => void>;
            let spy: jest.SpyInstance;
            let sheet: HTMLElement;
            beforeEach(() => {
                held = [];
                spy = jest.spyOn(window, 'setTimeout').mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
                    if (ms === 0 && typeof fn === 'function' && String(fn).includes('workspaceMode')) { held.push(fn); return 0 as unknown as number; }
                    return realSetTimeout(fn, ms, ...rest);
                }) as typeof window.setTimeout);
                sheet = document.createElement('div');
                sheet.setAttribute('role', 'dialog');
                document.body.append(sheet);
            });
            afterEach(() => {
                spy.mockRestore();
                sheet.remove();
            });
            const mountInSheet = async () => {
                const back = document.createElement('button');
                const mount = document.createElement('div');
                const nested = document.createElement('div');
                nested.setAttribute('role', 'dialog');
                const nestedButton = document.createElement('button');
                nested.append(nestedButton);
                sheet.append(back, mount, nested);
                (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
                (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(42)));
                setWorkspaceAccount({status: 'authenticated', key: 'tester'});
                render(<JobSearchChat workspaceMode="sheet" autoFocusComposer/>, {container: mount});
                await screen.findByTestId('empty-history-cta');
                return {back, nestedButton};
            };

            test('the sheet\'s own Back to results focus gives way to the heading', async () => {
                const {back} = await mountInSheet();
                back.focus();
                held.splice(0).forEach((fn) => fn());
                expect(screen.getByRole('heading', {name: 'Conversation'})).toHaveFocus();
            });

            test('a dialog nested in the sheet keeps the focus the reader put there', async () => {
                const {nestedButton} = await mountInSheet();
                nestedButton.focus();
                held.splice(0).forEach((fn) => fn());
                expect(nestedButton).toHaveFocus();
            });

            test('a composer the reader already holds is not moved to the heading', async () => {
                await mountInSheet();
                const composer = screen.getByLabelText('Message');
                composer.focus();
                held.splice(0).forEach((fn) => fn());
                expect(composer).toHaveFocus();
            });
        });

        test('the load focus puts the composer in focus without scrolling the panel', async () => {
            const focus = jest.spyOn(HTMLElement.prototype, 'focus');
            try {
                (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
                (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(42)));
                setWorkspaceAccount({status: 'authenticated', key: 'tester'});
                render(<JobSearchChat workspaceMode="drawer" autoFocusComposer/>);
                await screen.findByTestId('empty-history');
                const composer = screen.getByLabelText('Message');
                await waitFor(() => expect(composer).toHaveFocus());
                const calls = focus.mock.contexts.map((c, i) => [c, focus.mock.calls[i][0]] as const).filter(([c]) => c === composer);
                expect(calls.length).toBeGreaterThan(0);
                calls.forEach(([, options]) => expect(options).toEqual({preventScroll: true}));
            } finally {
                focus.mockRestore();
            }
        });

        test('a conversation created on first load also leaves a restored panel unfocused (issue #479)', async () => {
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({detail: 'none'}, 404));
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(43)));
            setWorkspaceAccount({status: 'authenticated', key: 'tester'});
            render(<JobSearchChat workspaceMode="docked"/>);
            await screen.findByTestId('empty-history');
            await new Promise((r) => setTimeout(r, 20));
            expect(screen.getByLabelText('Message')).not.toHaveFocus();
        });

        test('a resume failure while the composer holds focus moves focus to the alert action, not <body> (issue #479)', async () => {
            let rejectResume: (r: unknown) => void = () => undefined;
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockReturnValueOnce(new Promise((resolve) => { rejectResume = resolve; }));
            setWorkspaceAccount({status: 'authenticated', key: 'tester'});
            render(<JobSearchChat workspaceMode="drawer"/>);
            const composer = await screen.findByLabelText('Message');
            composer.focus();
            expect(composer).toHaveFocus();
            rejectResume(jsonResponse({detail: 'boom'}, 500));
            const action = await screen.findByRole('button', {name: 'Start a conversation'});
            await waitFor(() => expect(action).toHaveFocus());
        });

        test('failed-turn alert is a sibling below the user bubble, not nested inside it (issue #479)', async () => {
            await renderChat([userTurn('failed question', '123e4567-e89b-42d3-a456-426614174000', 'failed')]);
            const article = screen.getByRole('article', {name: 'Your message'});
            const bubble = article.querySelector('.chat-bubble-user') as HTMLElement;
            const failure = screen.getByTestId('failed-turn');
            expect(bubble).not.toContainElement(failure);
            expect(failure.parentElement).toBe(article);
            expect(failure.querySelector('[role="status"]')).not.toBeNull();
            expect(screen.getByRole('group', {name: 'Failed turn actions'})).toBeInTheDocument();
        });

        test('conversation actions live in a More menu with Delete last (issues #479, #483)', async () => {
            await renderChat();
            const more = screen.getByRole('button', {name: 'More'});
            expect(more).toHaveAttribute('aria-haspopup', 'menu');
            expect(more).toHaveAttribute('aria-expanded', 'false');
            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
            fireEvent.click(more);
            expect(more).toHaveAttribute('aria-expanded', 'true');
            const menu = screen.getByRole('menu', {name: 'Conversation options'});
            expect(within(menu).getAllByRole('menuitem').map((b) => b.textContent)).toEqual([
                'New conversation…', 'Export conversation', 'About saved history', 'Delete conversation…',
            ]);
        });

        test('renders existing message history', async () => {
            await renderChat([userMessage('hello'), assistantMessage(2, 'hi there')]);
            expect(screen.getByText('hello')).toBeInTheDocument();
            expect(screen.getByText('hi there')).toBeInTheDocument();
            expect(screen.getByRole('article', {name: 'Your message'})).toHaveTextContent('hello');
            expect(screen.getByRole('article', {name: 'Assistant message'})).toHaveTextContent('hi there');
            expect(screen.queryByTestId('empty-history')).not.toBeInTheDocument();
        });

        test('renders high-contrast message bubbles with semantic surfaces', async () => {
            await renderChat([userMessage('hello'), assistantMessage(2, 'hi there')]);
            const userBubble = screen.getByRole('article', {name: 'Your message'}).firstElementChild as HTMLElement;
            const assistantBubble = screen.getByRole('article', {name: 'Assistant message'}).firstElementChild as HTMLElement;
            expect(userBubble).toHaveClass('chat-bubble', 'chat-bubble-user');
            expect(assistantBubble).toHaveClass('chat-bubble', 'chat-bubble-assistant');
        });

        test('keeps the automation note visible and moves history details into the More menu', async () => {
            await renderChat();
            expect(screen.getByRole('note')).toHaveTextContent(/AI can be wrong/i);
            expect(screen.queryByTestId('data-note-toggle')).not.toBeInTheDocument();
            chooseMenuItem('conversation-about-history');
            expect(screen.getByTestId('about-history-panel')).toHaveTextContent(/saved to your account/i);
        });

        test('exposes a consistent keyboard-focus ring class on chat controls', async () => {
            await renderChat([userTurn('failed question', '123e4567-e89b-42d3-a456-426614174000', 'failed')]);
            expect(screen.getByTestId('retry-response-button')).toHaveClass('chat-focus');
            expect(screen.getByTestId('edit-as-new-button')).toHaveClass('chat-focus');
            expect(screen.getByRole('button', {name: 'Send message'})).toHaveClass('chat-focus');
            expect(screen.getByTestId('conversation-more')).toHaveClass('chat-focus');
        });

        test('submit is gated on a conversation and non-empty input', async () => {
            await renderChat();
            const send = screen.getByRole('button', {name: 'Send message'});
            expect(send).toBeDisabled();
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: '  '}});
            expect(send).toBeDisabled();
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'remote work'}});
            expect(send).toBeEnabled();
        });
    });

    describe('scroll behavior', () => {
        let scrollTo: jest.Mock;

        beforeEach(() => {
            scrollTo = jest.fn();
            Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
                configurable: true,
                value: scrollTo,
            });
        });

        afterEach(() => {
            delete (HTMLElement.prototype as unknown as {scrollTo?: unknown}).scrollTo;
        });

        function setScrollMetrics(element: HTMLElement, values: {scrollHeight: number; scrollTop: number; clientHeight: number}) {
            Object.defineProperties(element, {
                scrollHeight: {configurable: true, value: values.scrollHeight},
                scrollTop: {configurable: true, value: values.scrollTop, writable: true},
                clientHeight: {configurable: true, value: values.clientHeight},
            });
        }

        test('jumps to the latest message once initial history loads, even when motion is allowed', async () => {
            window.matchMedia = jest.fn().mockReturnValue({matches: false} as MediaQueryList);
            await renderChat([assistantMessage(1, 'latest')]);
            const history = screen.getByLabelText('Message history');
            // The initial scroll runs in an effect after the resume commit;
            // await it so the assertion never races the effect (CI coverage).
            await waitFor(() => expect(scrollTo).toHaveBeenCalledWith({top: history.scrollHeight, behavior: 'auto'}));
            expect(scrollTo).not.toHaveBeenCalledWith(expect.objectContaining({behavior: 'smooth'}));
            delete (window as unknown as {matchMedia?: unknown}).matchMedia;
        });

        test('uses instant scrolling when reduced motion is preferred', async () => {
            window.matchMedia = jest.fn().mockReturnValue({matches: true} as MediaQueryList);
            await renderChat([assistantMessage(1, 'latest')]);
            const history = screen.getByLabelText('Message history');
            await waitFor(() => expect(scrollTo).toHaveBeenCalledWith({top: history.scrollHeight, behavior: 'auto'}));
            delete (window as unknown as {matchMedia?: unknown}).matchMedia;
        });

        test('shows jump-to-latest and preserves position when the reader scrolls up', async () => {
            await renderChat([assistantMessage(1, 'older'), assistantMessage(2, 'latest')]);
            const history = screen.getByLabelText('Message history');
            fireEvent.wheel(history);
            setScrollMetrics(history, {scrollHeight: 1000, scrollTop: 100, clientHeight: 200});
            fireEvent.scroll(history);
            const jump = await screen.findByTestId('jump-to-latest');
            // Scrolling up alone is not "new messages" (issue #483).
            expect(jump).toHaveTextContent('Jump to latest');
            expect(jump).not.toHaveTextContent(/new message/i);
            expect(jump).toHaveAccessibleName('Jump to latest message');
            // The pill rides in the pinned footer so panel-scroll mode keeps it on screen.
            expect(jump.closest('.chat-footer')).not.toBeNull();
            expect(jump.closest('.chat-transcript-wrap')).toBeNull();

            scrollTo.mockClear();
            fireEvent.click(screen.getByTestId('jump-to-latest'));
            expect(scrollTo).toHaveBeenCalledWith({top: 1000, behavior: 'auto'});
            expect(screen.queryByTestId('jump-to-latest')).not.toBeInTheDocument();
            // Focus goes to the newest turn, never the composer (it would raise the phone keyboard).
            const articles = screen.getAllByRole('article');
            expect(articles[articles.length - 1]).toHaveFocus();
            expect(screen.getByLabelText('Message')).not.toHaveFocus();
        });

        test('announces new messages politely, and only while some are unread', async () => {
            const history = await sendAndScrollUpDuringReply();
            expect(history).toBeInTheDocument();
            expect(screen.getByTestId('new-messages-status')).toHaveTextContent('1 new message');
            expect(screen.getByTestId('new-messages-status')).toHaveAttribute('aria-live', 'polite');
            setScrollMetrics(history, {scrollHeight: 1000, scrollTop: 790, clientHeight: 200});
            fireEvent.scroll(history);
            expect(screen.getByTestId('new-messages-status')).toBeEmptyDOMElement();
        });

        test('jumping to latest while a reply is pending keeps focus in the transcript, not on <body>', async () => {
            await renderChat([assistantMessage(1, 'ready')]);
            const history = screen.getByLabelText('Message history');
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockReturnValueOnce(new Promise(() => undefined));
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'hello'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            await screen.findByTestId('pending-status');
            fireEvent.wheel(history);
            setScrollMetrics(history, {scrollHeight: 1000, scrollTop: 100, clientHeight: 200});
            fireEvent.scroll(history);
            fireEvent.click(await screen.findByTestId('jump-to-latest'));
            expect(screen.getByLabelText('Message')).toBeDisabled();
            const articles = screen.getAllByRole('article');
            expect(articles[articles.length - 1]).toHaveFocus();
        });

        // A reply that lands while following is scrolled to with a smooth scroll (#542).
        // A frame partway through that animation is far from the bottom but is not the
        // reader leaving it, so the next append must still auto-scroll.
        const replyThenMidFlightFrame = async () => {
            window.matchMedia = jest.fn().mockReturnValue({matches: false} as MediaQueryList);
            await renderChat([assistantMessage(1, 'older'), userTurn('saved question', '123e4567-e89b-42d3-a456-426614174000', 'failed', 2)]);
            const history = screen.getByLabelText('Message history');
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(
                jsonResponse({message: assistantMessage(3, 'reply'), preferences_changed: false}, 201));
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'hello'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            await screen.findByText('reply');
            await waitFor(() => expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({behavior: 'smooth'})));
            setScrollMetrics(history, {scrollHeight: 1000, scrollTop: 100, clientHeight: 200});
            fireEvent.scroll(history);
            scrollTo.mockClear();
        };

        test('mid-flight frames of our own smooth scroll leave the log following, so appended content still auto-scrolls', async () => {
            await replyThenMidFlightFrame();
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(
                jsonResponse({message: assistantMessage(5, 'second reply'), preferences_changed: false}, 201));
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'again'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            await screen.findByText('second reply');
            expect(scrollTo).toHaveBeenCalled();
            expect(screen.queryByTestId('jump-to-latest')).not.toBeInTheDocument();
        });

        test('the pill clears once the reader is within 48px of the bottom (the adopted #542 threshold)', async () => {
            await renderChat([assistantMessage(1, 'ready')]);
            const history = screen.getByLabelText('Message history');
            fireEvent.wheel(history);
            setScrollMetrics(history, {scrollHeight: 1000, scrollTop: 100, clientHeight: 200});
            fireEvent.scroll(history);
            expect(screen.getByTestId('jump-to-latest')).toBeInTheDocument();
            setScrollMetrics(history, {scrollHeight: 1000, scrollTop: 752, clientHeight: 200});
            fireEvent.scroll(history);
            expect(screen.queryByTestId('jump-to-latest')).not.toBeInTheDocument();
        });

        test('auto-scrolls new pending content only when already near the bottom', async () => {
            await renderChat([assistantMessage(1, 'ready')]);
            const history = screen.getByLabelText('Message history');
            setScrollMetrics(history, {scrollHeight: 1000, scrollTop: 752, clientHeight: 200});
            fireEvent.scroll(history);
            scrollTo.mockClear();

            const response = jsonResponse({message: assistantMessage(3, 'reply'), preferences_changed: false}, 201);
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(response);
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'hello'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            await screen.findByText('reply');
            expect(scrollTo).toHaveBeenCalled();
            expect(screen.queryByTestId('jump-to-latest')).not.toBeInTheDocument();
        });

        test('sending while scrolled up follows your own message to the bottom', async () => {
            await renderChat([assistantMessage(1, 'ready')]);
            const history = screen.getByLabelText('Message history');
            fireEvent.wheel(history);
            setScrollMetrics(history, {scrollHeight: 1000, scrollTop: 100, clientHeight: 200});
            fireEvent.scroll(history);
            expect(screen.getByTestId('jump-to-latest')).toBeInTheDocument();
            scrollTo.mockClear();

            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(
                jsonResponse({message: assistantMessage(3, 'reply'), preferences_changed: false}, 201),
            );
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'hello'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            // The pill clears and the transcript is pinned right after the
            // optimistic bubble commits, before any reply lands.
            await screen.findByText('reply');
            expect(history.scrollTop).toBe(1000);
            expect(screen.queryByTestId('jump-to-latest')).not.toBeInTheDocument();
        });

        const sendAndScrollUpDuringReply = async () => {
            await renderChat([assistantMessage(1, 'ready')]);
            const history = screen.getByLabelText('Message history');
            let resolveReply: (r: unknown) => void = () => undefined;
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockReturnValueOnce(new Promise((r) => { resolveReply = r; }));
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'hello'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            await screen.findByTestId('pending-status');
            fireEvent.wheel(history);
            setScrollMetrics(history, {scrollHeight: 1000, scrollTop: 100, clientHeight: 200});
            fireEvent.scroll(history);
            scrollTo.mockClear();
            resolveReply(jsonResponse({message: assistantMessage(3, 'reply'), preferences_changed: false}, 201));
            await screen.findByText('reply');
            return history;
        };

        test('does not auto-scroll a reply that lands while reading older messages', async () => {
            await sendAndScrollUpDuringReply();
            expect(scrollTo).not.toHaveBeenCalled();
            expect(screen.getByTestId('jump-to-latest')).toBeInTheDocument();
        });

        test('counts replies that arrive while scrolled up and clears the count on return', async () => {
            const history = await sendAndScrollUpDuringReply();
            const jump = screen.getByTestId('jump-to-latest');
            expect(jump).toHaveTextContent(/Jump to latest\s*1 new/);
            expect(jump).toHaveAccessibleName('Jump to latest message, 1 new message');

            setScrollMetrics(history, {scrollHeight: 1000, scrollTop: 790, clientHeight: 200});
            fireEvent.scroll(history);
            expect(screen.queryByTestId('jump-to-latest')).not.toBeInTheDocument();
        });

        test('rechecks the bottom after viewport resize without moving older history', async () => {
            await renderChat([assistantMessage(1, 'ready')]);
            const history = screen.getByLabelText('Message history');
            fireEvent.wheel(history);
            setScrollMetrics(history, {scrollHeight: 1000, scrollTop: 100, clientHeight: 200});
            fireEvent.scroll(history);
            scrollTo.mockClear();
            fireEvent(window, new Event('resize'));
            expect(scrollTo).not.toHaveBeenCalled();
            expect(screen.getByTestId('jump-to-latest')).toBeInTheDocument();
        });
    });

    describe('submit / pending / success', () => {
        test('submits a message, shows pending state, and renders the assistant reply', async () => {
            await renderChat();
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            // Hold the POST response so the pending state is observable.
            let resolvePost: (response: Response) => void = () => {};
            (global.fetch as jest.Mock).mockImplementationOnce(
                () => new Promise<Response>((resolve) => { resolvePost = resolve; }),
            );

            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'I need remote'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));

            // The pre-send status re-check resolves before the turn starts.
            await waitFor(() =>
                expect(screen.getByLabelText('Message history')).toHaveAttribute('aria-busy', 'true'),
            );
            await act(async () => {
                resolvePost(jsonResponse({
                    message: assistantMessage(3, 'Consider remote-friendly companies.'),
                    preferences_changed: true,
                }, 201));
            });
            await screen.findByText('Consider remote-friendly companies.');
            expect(screen.getByText('I need remote')).toBeInTheDocument();

            // Preference-change disclosure is announced.
            expect(await screen.findByText(/preferences updated/i)).toBeInTheDocument();
            expect(screen.getByRole('status', {name: 'Preference update'})).toHaveAttribute('aria-describedby', 'preference-update-help');
            expect(screen.getByText(/correct or remove a preference/i)).toBeInTheDocument();

            // Input is cleared and refocused; the form is no longer busy.
            expect(screen.getByLabelText('Message')).toHaveValue('');
            expect(screen.getByLabelText('Message')).toHaveFocus();

            const body = postBodies(global.fetch as jest.Mock, messageUrl())[0];
            expect(body.content).toBe('I need remote');
            expect(body.idempotency_key).toBeTruthy();
        });

        test('submits via the form on Enter', async () => {
            await renderChat();
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(
                jsonResponse({message: assistantMessage(4, 'Enter works'), preferences_changed: false}, 201),
            );
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'just pressing enter'}});
            fireEvent.submit(screen.getByRole('textbox', {name: 'Message'}));
            await screen.findByText('Enter works');
        });

        test('marks the composer row pending while the Stop control is rendered', async () => {
            await renderChat();
            let resolveReply: (v: unknown) => void = () => {};
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockImplementationOnce(
                () => new Promise((r) => { resolveReply = r; }),
            );

            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'hold on'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));

            // While Stop is present the row carries chat-composer-pending; CSS
            // compacts Send to an icon-only ≥44px target on narrow screens,
            // and the button keeps its accessible name throughout. (The POST
            // follows the advisory pre-send status check, issue #457.)
            const row = screen.getByLabelText('Message').closest('.input-group');
            await waitFor(() => expect(row).toHaveClass('chat-composer-pending'));
            expect(screen.getByTestId('stop-button')).toBeInTheDocument();
            expect(screen.getByRole('button', {name: 'Send message'})).toBeInTheDocument();

            resolveReply(jsonResponse({message: assistantMessage(5, 'Replied'), preferences_changed: false}, 201));
            await screen.findByText('Replied');
            expect(row).not.toHaveClass('chat-composer-pending');
            expect(screen.queryByTestId('stop-button')).not.toBeInTheDocument();
            // Ordinary states restore the visible Send label.
            expect(screen.getByRole('button', {name: 'Send message'})).toHaveTextContent('Send');
        });
    });

    describe('error & retry', () => {
        test('surfaces a stable error and retries with the same idempotency key', async () => {
            await renderChat();
            const mockFetch = global.fetch as jest.Mock;
            mockFetch
                .mockResolvedValueOnce(statusResponse('ready'))
                .mockResolvedValueOnce(
                    jsonResponse({
                        error: {type: 'service_error', message: 'We could not respond right now.', request_id: 'abc'},
                    }, 500),
                )
                .mockResolvedValueOnce(
                    jsonResponse({message: assistantMessage(5, 'All set.'), preferences_changed: false}, 201),
                );

            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'critical message'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));

            const alert = await screen.findByRole('alert');
            expect(alert).toHaveTextContent('We could not respond right now.');
            expect(screen.getByTestId('retry-button')).toBeInTheDocument();

            const firstBody = postBodies(mockFetch, messageUrl())[0];
            expect(firstBody.content).toBe('critical message');
            expect(firstBody.idempotency_key).toBeTruthy();

            fireEvent.click(screen.getByTestId('retry-button'));
            await screen.findByText('All set.');

            const arrivals = postBodies(mockFetch, messageUrl());
            expect(arrivals).toHaveLength(2);
            expect(arrivals[1].idempotency_key).toBe(firstBody.idempotency_key);
            expect(arrivals[1].content).toBe('critical message');
        });

        test('surfaces assistant_unavailable error with data-error-type and retries', async () => {
            await renderChat();
            const mockFetch = global.fetch as jest.Mock;
            mockFetch
                .mockResolvedValueOnce(statusResponse('ready'))
                .mockResolvedValueOnce(
                    jsonResponse({
                        error: {type: 'assistant_unavailable', message: 'The assistant is not available right now.', request_id: 'rid-503'},
                    }, 503),
                )
                .mockResolvedValueOnce(
                    jsonResponse({message: assistantMessage(6, 'Back online.'), preferences_changed: false}, 201),
                );

            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'config test'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));

            const alert = await screen.findByRole('alert');
            expect(alert).toHaveTextContent('The assistant is not available right now.');
            expect(alert).toHaveAttribute('data-error-type', 'assistant_unavailable');
            expect(screen.getByTestId('retry-button')).toBeInTheDocument();

            fireEvent.click(screen.getByTestId('retry-button'));
            await screen.findByText('Back online.');
            const arrivals = postBodies(mockFetch, messageUrl());
            expect(arrivals).toHaveLength(2);
            expect(arrivals[1].idempotency_key).toBe(arrivals[0].idempotency_key);
        });

        test('surfaces provider_timeout error with data-error-type', async () => {
            await renderChat();
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(
                jsonResponse({
                    error: {type: 'provider_timeout', message: 'The assistant took too long.', request_id: 'rid-504'},
                }, 504),
            );
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'slow'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            const alert = await screen.findByRole('alert');
            expect(alert).toHaveAttribute('data-error-type', 'provider_timeout');
            expect(screen.getByTestId('retry-button')).toBeInTheDocument();
        });

        test('surfaces cost_limit error with data-error-type', async () => {
            await renderChat();
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(
                jsonResponse({
                    error: {type: 'cost_limit', message: 'Usage limit reached.', request_id: 'rid-429'},
                }, 429),
            );
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'too many'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            const alert = await screen.findByRole('alert');
            expect(alert).toHaveAttribute('data-error-type', 'cost_limit');
            expect(alert).toHaveTextContent('Usage limit reached.');
            expect(screen.getByTestId('retry-button')).toBeInTheDocument();
        });

        test('surfaces invalid_output error with data-error-type', async () => {
            await renderChat();
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(
                jsonResponse({
                    error: {type: 'invalid_output', message: 'Unexpected response.', request_id: 'rid-500'},
                }, 500),
            );
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'bad output'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            const alert = await screen.findByRole('alert');
            expect(alert).toHaveAttribute('data-error-type', 'invalid_output');
        });

        test('surfaces unexpected_error with data-error-type', async () => {
            await renderChat();
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(
                jsonResponse({
                    error: {type: 'unexpected_error', message: 'Unexpected error.', request_id: 'rid-500b'},
                }, 500),
            );
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'unexpected'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            const alert = await screen.findByRole('alert');
            expect(alert).toHaveAttribute('data-error-type', 'unexpected_error');
        });

        test('clears error type when a new message is sent', async () => {
            await renderChat();
            const mockFetch = global.fetch as jest.Mock;
            mockFetch.mockResolvedValueOnce(statusResponse('ready'))
                .mockResolvedValueOnce(
                    jsonResponse({error: {type: 'provider_timeout', message: 'Timeout.'}}, 504),
                ).mockResolvedValueOnce(
                    jsonResponse({message: assistantMessage(7, 'ok'), preferences_changed: false}, 201),
                );
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'first'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            const alert1 = await screen.findByRole('alert');
            expect(alert1).toHaveAttribute('data-error-type', 'provider_timeout');
            // Retry with same key clears the error and succeeds.
            fireEvent.click(screen.getByTestId('retry-button'));
            await screen.findByText('ok');
            expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        });

        test('recovers a conversation_closed turn onto the new active conversation with the same key (issue #487)', async () => {
            await renderChat();
            const mockFetch = global.fetch as jest.Mock;
            mockFetch
                .mockResolvedValueOnce(statusResponse('ready'))
                .mockResolvedValueOnce(
                    jsonResponse({
                        error: {
                            type: 'conversation_closed',
                            message: 'This conversation was reset or deleted while the assistant was responding.',
                            request_id: 'rid-409',
                        },
                    }, 409),
                )
                // Recovery: switch to the user's active conversation (the
                // reset's fresh one, or a newly created one after delete).
                .mockResolvedValueOnce(jsonResponse(emptyConversation(43)))
                // The retained turn replays onto the new conversation.
                .mockResolvedValueOnce(
                    jsonResponse(
                        {message: assistantMessage(8, 'Recovered reply.'), preferences_changed: false},
                        201,
                    ),
                );

            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'retained turn'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));

            // The turn is retried transparently onto the fresh conversation:
            // the reply arrives and no error is surfaced.
            const reply = await screen.findByText('Recovered reply.');
            expect(reply).toBeInTheDocument();
            expect(screen.queryByRole('alert')).not.toBeInTheDocument();

            const originalPosts = mockFetch.mock.calls.filter(([url, init]) =>
                String(url) === messageUrl() && init && (init as RequestInit).method === 'POST');
            const retryPosts = mockFetch.mock.calls.filter(([url, init]) =>
                String(url) === '/api/agent/conversations/43/' && init && (init as RequestInit).method === 'POST');
            expect(originalPosts).toHaveLength(1);
            expect(retryPosts).toHaveLength(1);
            const firstBody = JSON.parse((originalPosts[0][1] as RequestInit).body as string);
            const retryBody = JSON.parse((retryPosts[0][1] as RequestInit).body as string);
            // Same retained turn: same content, same idempotency key.
            expect(retryBody.idempotency_key).toBe(firstBody.idempotency_key);
            expect(retryBody.content).toBe('retained turn');
        });

        test('surfaces the error when conversation_closed recovery fails', async () => {
            await renderChat();
            const mockFetch = global.fetch as jest.Mock;
            mockFetch
                .mockResolvedValueOnce(statusResponse('ready'))
                .mockResolvedValueOnce(
                    jsonResponse({
                        error: {
                            type: 'conversation_closed',
                            message: 'This conversation was reset or deleted while the assistant was responding.',
                            request_id: 'rid-409b',
                        },
                    }, 409),
                )
                .mockRejectedValueOnce(new Error('start-failed'));

            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'unlucky turn'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));

            const alert = await screen.findByRole('alert');
            expect(alert).toHaveTextContent(
                'This conversation was reset or deleted while the assistant was responding.',
            );
            // The manual Retry offer remains so the user can resend.
            expect(screen.getByTestId('retry-button')).toBeInTheDocument();
        });
    });

    describe('reset / delete controls', () => {
        test('delete removes the conversation and resets the UI', async () => {
            await renderChat([userMessage('done with this')]);
            (global.fetch as jest.Mock).mockResolvedValueOnce(
                jsonResponse({deleted: true}),
            );

            deleteConversation();
            await waitFor(() => expect(screen.getByTestId('empty-history')).toBeInTheDocument());
            expect(screen.queryByText('done with this')).not.toBeInTheDocument();
            await waitFor(() => expect(screen.getByLabelText('Message')).toHaveFocus());
        });

        test('New conversation focuses the composer when docked', async () => {
            await renderChat([userMessage('first')]);
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(43, [])));
            startNewConversation();
            await waitFor(() => expect(screen.getByTestId('empty-history')).toBeInTheDocument());
            await waitFor(() => expect(screen.getByLabelText('Message')).toHaveFocus());
        });

        test('New conversation in the sheet keeps the phone keyboard down', async () => {
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(42, [userMessage('first')])));
            setWorkspaceAccount({status: 'authenticated', key: 'tester'});
            render(<JobSearchChat workspaceMode="sheet"/>);
            await screen.findByLabelText('Message');
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(43, [])));
            startNewConversation();
            await waitFor(() => expect(screen.getByTestId('empty-history-cta')).toHaveFocus());
            expect(screen.getByLabelText('Message')).not.toHaveFocus();
        });
    });
});
describe('history actions: ended session, server word, busy composer, inert (issue #547)', () => {
    beforeEach(() => {
        global.fetch = jest.fn();
        window.localStorage.clear();
    });

    afterEach(() => {
        resetWorkspaceForTests();
        jest.restoreAllMocks();
    });

    const SESSION_ENDED = 'Your session has ended. Sign in again, then try again.';
    const KEY_A = '123e4567-e89b-42d3-a456-426614174000';
    const loginRedirect = (body = '<html>Sign in</html>', type = 'text/html') => {
        const res = new Response(body, {status: 200, headers: {'Content-Type': type}});
        Object.defineProperty(res, 'redirected', {value: true});
        Object.defineProperty(res, 'url', {value: 'http://localhost/accounts/login/?next=/'});
        return res;
    };
    const htmlOk = () => new Response('<html>Sign in</html>', {status: 200, headers: {'Content-Type': 'text/html'}});
    const unreachable = (res: Response) => res;
    const download = () => {
        const createUrl = jest.fn().mockReturnValue('blob:x');
        Object.defineProperty(URL, 'createObjectURL', {value: createUrl, configurable: true});
        Object.defineProperty(URL, 'revokeObjectURL', {value: jest.fn(), configurable: true});
        const click = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
        return {createUrl, click};
    };
    const heldFetch = () => {
        let settle: (res: Response) => void = () => undefined;
        const promise = new Promise<Response>((resolve) => { settle = resolve; });
        (global.fetch as jest.Mock).mockReturnValueOnce(promise);
        return (res: Response) => act(async () => { settle(res); await promise; });
    };
    const unchanged = (opts: {id: number}) => {
        expect(screen.getByText('keep this message')).toBeInTheDocument();
        expect(window.localStorage.getItem(`crank:jobsearch:draft:${opts.id}`)).toBe('keep this draft');
        expect(window.localStorage.getItem(inflightKeyFor(opts.id, KEY_A))).not.toBeNull();
    };
    const seed = async () => {
        await renderChat([userMessage('keep this message')]);
        window.localStorage.setItem('crank:jobsearch:draft:42', 'keep this draft');
        window.localStorage.setItem(
            inflightKeyFor(42, KEY_A),
            JSON.stringify({conversationId: 42, content: 'x', key: KEY_A, ts: Date.now()}),
        );
    };

    describe.each([
        ['an answer of 401', () => jsonResponse({}, 401)],
        ['a followed redirect that ends on the sign-in page', () => loginRedirect()],
    ])('with %s', (_name, ended) => {
        test.each([
            ['New conversation', startNewConversation],
            ['Delete', deleteConversation],
        ])('%s reports the ended session and changes nothing', async (_label, act_) => {
            await seed();
            (global.fetch as jest.Mock).mockResolvedValueOnce(ended());
            act_();
            expect(await screen.findByRole('alert')).toHaveTextContent(SESSION_ENDED);
            expect(screen.getByTestId('confirm-panel')).toBeInTheDocument();
            unchanged({id: 42});
            await waitFor(() => expect(screen.getByLabelText('Message')).toBeEnabled());
        });

        test('Export reports the ended session in the export-error panel and downloads nothing', async () => {
            await seed();
            const {createUrl, click} = download();
            (global.fetch as jest.Mock).mockResolvedValueOnce(ended());
            chooseMenuItem('conversation-export');
            expect(await screen.findByTestId('export-error')).toHaveTextContent(SESSION_ENDED);
            expect(createUrl).not.toHaveBeenCalled();
            expect(click).not.toHaveBeenCalled();
            expect(screen.getByTestId('conversation-status')).toBeEmptyDOMElement();
            unchanged({id: 42});
        });
    });

    test.each([
        ['New conversation', startNewConversation, 'reset'],
        ['Delete', deleteConversation, 'delete'],
        ['Export', () => chooseMenuItem('conversation-export'), 'export'],
    ])('%s answered with an ended session after an account switch shows nothing', async (_label, act_, path) => {
        await seed();
        const settle = heldFetch();
        act_();
        await waitFor(() => expect((global.fetch as jest.Mock).mock.calls.some(([url]) => String(url).includes(`/${path}/`))).toBe(true));
        act(() => { document.dispatchEvent(new CustomEvent('crank:private-state-purged')); });
        await settle(jsonResponse({}, 401));
        expect(screen.queryByText(SESSION_ENDED)).not.toBeInTheDocument();
        expect(screen.queryByTestId('export-error')).not.toBeInTheDocument();
    });

    test('a redirect to some other page is not an ended session', async () => {
        await seed();
        const res = jsonResponse({}, 500);
        Object.defineProperty(res, 'redirected', {value: true});
        Object.defineProperty(res, 'url', {value: 'http://localhost/elsewhere/'});
        (global.fetch as jest.Mock).mockResolvedValueOnce(res);
        deleteConversation();
        expect(await screen.findByRole('alert')).toHaveTextContent('Could not delete the conversation.');
    });

    test('an HTML 200 is not an export: nothing downloads and the failure is shown', async () => {
        await seed();
        const {createUrl, click} = download();
        (global.fetch as jest.Mock).mockResolvedValueOnce(unreachable(htmlOk()));
        chooseMenuItem('conversation-export');
        expect(await screen.findByTestId('export-error')).toHaveTextContent('Could not export your conversation.');
        expect(createUrl).not.toHaveBeenCalled();
        expect(click).not.toHaveBeenCalled();
    });

    test('an HTML 200 is not a New conversation', async () => {
        await seed();
        (global.fetch as jest.Mock).mockResolvedValueOnce(htmlOk());
        startNewConversation();
        expect(await screen.findByRole('alert')).toHaveTextContent('Could not reset the conversation.');
        unchanged({id: 42});
    });

    test.each([
        ['an HTML 200', () => htmlOk()],
        ['a JSON 200 without deleted', () => jsonResponse({})],
        ['a JSON 200 with deleted false', () => jsonResponse({deleted: false})],
        ['a JSON 200 null body', () => jsonResponse(null)],
    ])('Delete answered with %s deletes nothing', async (_name, answer) => {
        await seed();
        (global.fetch as jest.Mock).mockResolvedValueOnce(answer());
        deleteConversation();
        expect(await screen.findByRole('alert')).toHaveTextContent('Could not delete the conversation.');
        unchanged({id: 42});
        expect(screen.getByTestId('confirm-action')).toHaveTextContent('Try deleting again');
    });

    test('Delete answered {deleted: true} clears the conversation, its draft and its markers', async () => {
        await seed();
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({deleted: true}));
        deleteConversation();
        await waitFor(() => expect(screen.queryByText('keep this message')).not.toBeInTheDocument());
        expect(window.localStorage.getItem('crank:jobsearch:draft:42')).toBeNull();
        expect(window.localStorage.getItem(inflightKeyFor(42, KEY_A))).toBeNull();
    });

    test.each([
        ['a text/plain 200', () => new Response('{"messages": []}', {status: 200, headers: {'Content-Type': 'text/plain'}})],
        ['a 200 without a Content-Type', () => new Response(null, {status: 200})],
    ])('Export answered with %s downloads nothing and shows the failure', async (_name, answer) => {
        await seed();
        const {createUrl, click} = download();
        (global.fetch as jest.Mock).mockResolvedValueOnce(answer());
        chooseMenuItem('conversation-export');
        expect(await screen.findByTestId('export-error')).toHaveTextContent('Could not export your conversation.');
        expect(createUrl).not.toHaveBeenCalled();
        expect(click).not.toHaveBeenCalled();
    });

    test('the sign-in link on the pinned /chat/ page is the server-built address, company included', async () => {
        const given = '/accounts/login/?next=%2Fchat%2F%3Fcompany%3D5';
        window.history.pushState({}, '', '/chat/?company=5');
        try {
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(42, [userMessage('hello')])));
            render(<JobSearchChat isAuthenticated signInUrl={given}/>);
            await screen.findByLabelText('Message');
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({}, 401));
            deleteConversation();
            expect((await screen.findByTestId('confirm-sign-in')).getAttribute('href')).toBe(given);
        } finally {
            window.history.pushState({}, '', '/');
        }
    });

    test('a Send waiting in its status check disables New and Delete and withdraws an open confirmation', async () => {
        await renderChat([userMessage('hello')]);
        const mock = global.fetch as jest.Mock;
        chooseMenuItem('conversation-delete');
        expect(screen.getByTestId('confirm-panel')).toBeInTheDocument();
        const settleStatus = heldFetch();
        mock.mockResolvedValueOnce(jsonResponse({message: assistantMessage(80, 'Answered.'), preferences_changed: false}, 201));
        fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'my question'}});
        fireEvent.click(screen.getByRole('button', {name: /send/i}));
        await waitFor(() => expect(screen.queryByTestId('confirm-panel')).not.toBeInTheDocument());
        openMore();
        expect(screen.getByTestId('conversation-new')).toBeDisabled();
        expect(screen.getByTestId('conversation-delete')).toBeDisabled();
        const deleteCalls = () => mock.mock.calls.filter(([url, init]) => init?.method === 'POST' && /\/delete\/$/.test(String(url)));
        expect(deleteCalls()).toHaveLength(0);
        await settleStatus(statusResponse('ready'));
        await screen.findByText('Answered.');
        await waitFor(() => expect(screen.getByTestId('conversation-delete')).toBeEnabled());
        expect(deleteCalls()).toHaveLength(0);
    });

    test('Export answered with JSON downloads the file', async () => {
        await seed();
        const {createUrl, click} = download();
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({messages: []}));
        chooseMenuItem('conversation-export');
        await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
        expect(createUrl).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId('conversation-status')).toHaveTextContent('Conversation exported');
    });

    describe('the composer while New conversation or Delete is in flight', () => {
        test.each([
            ['New conversation', startNewConversation, () => jsonResponse(emptyConversation(43), 201)],
            ['Delete', deleteConversation, () => jsonResponse({deleted: true})],
        ])('%s disables the textarea and Send, sends nothing on Enter, and restores them', async (_label, act_, answer) => {
            await renderChat([userMessage('hello')]);
            const callsBefore = (global.fetch as jest.Mock).mock.calls.length;
            const settle = heldFetch();
            // The draft is typed before the press; the confirmation is open while it is held.
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'typed first'}});
            act_();
            await waitFor(() => expect(screen.getByLabelText('Message')).toBeDisabled());
            expect(screen.getByRole('button', {name: /send/i})).toBeDisabled();
            fireEvent.keyDown(screen.getByLabelText('Message'), {key: 'Enter'});
            fireEvent.submit(screen.getByLabelText('Message').closest('form')!);
            expect((global.fetch as jest.Mock).mock.calls.length).toBe(callsBefore + 1);
            await settle(answer());
            await waitFor(() => expect(screen.getByLabelText('Message')).toBeEnabled());
        });

        test('a failed action gives the composer back too', async () => {
            await renderChat([userMessage('hello')]);
            const settle = heldFetch();
            deleteConversation();
            await waitFor(() => expect(screen.getByLabelText('Message')).toBeDisabled());
            await settle(jsonResponse({}, 500));
            await screen.findByRole('alert');
            await waitFor(() => expect(screen.getByLabelText('Message')).toBeEnabled());
        });

        test('a signed-out composer is disabled the same way while the action is held', async () => {
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(42, [userMessage('hello')])));
            setWorkspaceAccount({status: 'authenticated', key: 'tester'});
            render(<JobSearchChat/>);
            await screen.findByLabelText('Message');
            const settle = heldFetch();
            startNewConversation();
            await waitFor(() => expect(screen.getByLabelText('Message')).toBeDisabled());
            await settle(jsonResponse(emptyConversation(43), 201));
            await waitFor(() => expect(screen.getByLabelText('Message')).toBeEnabled());
        });
    });

    describe('nothing beneath an open confirmation can be reached', () => {
        const wraps = () => ({
            transcript: document.querySelector('.chat-transcript-wrap')!,
            footer: document.querySelector('.chat-footer')!,
        });

        test('the transcript wrap and the footer are inert while New or Delete confirms and not otherwise', async () => {
            await renderChat([userMessage('hello')]);
            expect(wraps().transcript).not.toHaveAttribute('inert');
            expect(wraps().footer).not.toHaveAttribute('inert');
            chooseMenuItem('conversation-delete');
            expect(wraps().transcript).toHaveAttribute('inert');
            expect(wraps().footer).toHaveAttribute('inert');
            fireEvent.click(screen.getByTestId('confirm-cancel'));
            expect(wraps().transcript).not.toHaveAttribute('inert');
            expect(wraps().footer).not.toHaveAttribute('inert');
            chooseMenuItem('conversation-new');
            expect(wraps().transcript).toHaveAttribute('inert');
        });

        test('About and the export-error panel stay non-modal', async () => {
            await renderChat([userMessage('hello')]);
            chooseMenuItem('conversation-about-history');
            expect(wraps().transcript).not.toHaveAttribute('inert');
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({}, 500));
            chooseMenuItem('conversation-export');
            await screen.findByTestId('export-error');
            expect(wraps().transcript).not.toHaveAttribute('inert');
            expect(wraps().footer).not.toHaveAttribute('inert');
        });

        test('a failed Delete keeps the confirmation, so it stays inert; success lifts it', async () => {
            await renderChat([userMessage('hello')]);
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({}, 500));
            deleteConversation();
            await screen.findByRole('alert');
            expect(wraps().transcript).toHaveAttribute('inert');
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({deleted: true}));
            confirmPanelAction();
            await waitFor(() => expect(screen.queryByTestId('confirm-panel')).not.toBeInTheDocument());
            expect(wraps().transcript).not.toHaveAttribute('inert');
            expect(wraps().footer).not.toHaveAttribute('inert');
        });
    });
});
describe('additional JobSearchChat coverage', () => {
    beforeEach(() => {
        global.fetch = jest.fn();
    });

    afterEach(() => {
        jest.restoreAllMocks();
        document.cookie = '';
    });

    describe('resume / init failure paths', () => {
        test('shows an init error and the start button when resume fails (non-404)', async () => {
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({detail: 'boom'}, 500));
            render(<JobSearchChat/>);
            expect(await screen.findByText(/restore your previous conversation/i)).toBeInTheDocument();
            expect(screen.getByRole('button', {name: 'Start a conversation'})).toBeInTheDocument();
            expect(screen.queryByLabelText('Message')).not.toBeInTheDocument();
        });

        test('shows a labelled loading status while the conversation resumes', async () => {
            const mock = global.fetch as jest.Mock;
            mock.mockResolvedValueOnce(statusResponse('ready'));
            mock.mockReturnValueOnce(new Promise(() => {}));
            render(<JobSearchChat/>);
            const status = await screen.findByTestId('chat-loading');
            expect(status).toHaveAttribute('role', 'status');
            expect(status).toHaveTextContent('Loading conversation…');
        });

        test('a resume 404 renders the usable empty state WITHOUT creating a conversation (issue #472)', async () => {
            const mock = global.fetch as jest.Mock;
            // Mount order: status check first, then GET resume → 404. No POST
            // follows: opening the assistant must not create a row.
            mock.mockResolvedValueOnce(statusResponse('ready'));
            mock.mockResolvedValueOnce(jsonResponse({}, 404));
            render(<JobSearchChat/>);
            await screen.findByLabelText('Message');
            await waitFor(() => expect(screen.getByLabelText('Message')).toBeEnabled());
            expect(screen.getByTestId('empty-history')).toBeInTheDocument();
            expect(screen.queryByText(/restore your previous conversation/i)).not.toBeInTheDocument();
            const posts = mock.mock.calls
                .map(([url, init]) => ({url: String(url), init: init as RequestInit}))
                .filter((c) => c.init?.method === 'POST');
            expect(posts).toHaveLength(0);
        });

        test('createOnMount: shows init error when auto-create after 404 also fails', async () => {
            const mock = global.fetch as jest.Mock;
            mock.mockResolvedValueOnce(statusResponse('ready'));
            // First call: GET resume → 404 (no existing conversation).
            mock.mockResolvedValueOnce(jsonResponse({}, 404));
            // Second call: POST create → 500 (server error).
            mock.mockResolvedValueOnce(jsonResponse({}, 500));
            render(<JobSearchChat createOnMount={true}/>);
            expect(await screen.findByText(/could not start a conversation/i)).toBeInTheDocument();
            // Terminal error: the empty transcript and disabled composer are hidden.
            expect(screen.queryByLabelText('Message')).not.toBeInTheDocument();
            expect(screen.queryByRole('log')).not.toBeInTheDocument();
            expect(screen.getByRole('button', {name: 'Start a conversation'})).toBeInTheDocument();
        });

        test('starting a new conversation from the error state works', async () => {
            const mock = global.fetch as jest.Mock;
            mock.mockResolvedValueOnce(statusResponse('ready'))
                .mockResolvedValueOnce(jsonResponse({detail: 'down'}, 503))
                .mockResolvedValueOnce(jsonResponse(emptyConversation(11), 201));
            render(<JobSearchChat/>);
            await screen.findByText(/restore your previous conversation/i, {}, {timeout: 5000});
            const startBtn = screen.getByRole('button', {name: 'Start a conversation'});
            fireEvent.click(startBtn);
            await waitFor(() => expect(screen.getByLabelText('Message')).toBeEnabled(), {timeout: 3000});
            expect(screen.queryByText(/restore your previous conversation/i)).not.toBeInTheDocument();
            const posts = mock.mock.calls
                .map(([, init]) => (init as RequestInit).body)
                .filter((body): body is string => typeof body === 'string')
                .map((body) => JSON.parse(body));
            expect(posts.some((b) => b.create_new === true)).toBe(true);
        });
    });

    describe('security & runtime branches', () => {
        test('includes the CSRF token header on state-changing requests', async () => {
            document.cookie = 'csrftoken=abc123token';
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(42)));
            render(<JobSearchChat/>);
            await screen.findByLabelText('Message');
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(
                jsonResponse({message: assistantMessage(8, 'ok'), preferences_changed: false}, 201),
            );
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'hi'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            await screen.findByText('ok');
            const sendCall = (global.fetch as jest.Mock).mock.calls.find(([url]) =>
                String(url).includes('/api/agent/conversations/42/'),
            );
            const headers = (sendCall[1] as RequestInit).headers as Record<string, string>;
            expect(headers['X-CSRFToken']).toBe('abc123token');
            expect(headers['Content-Type']).toBe('application/json');
        });

        test('uses the idempotency-key fallback when crypto.randomUUID is unavailable', async () => {
            const original = Object.getOwnPropertyDescriptor(global.crypto, 'randomUUID');
            Object.defineProperty(global.crypto, 'randomUUID', {value: undefined, configurable: true});
            try {
                (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
                (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(42)));
                render(<JobSearchChat/>);
                await screen.findByLabelText('Message');
                (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
                (global.fetch as jest.Mock).mockResolvedValueOnce(
                    jsonResponse({message: assistantMessage(9, 'fallback'), preferences_changed: false}, 201),
                );
                fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'r'}});
                fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
                await screen.findByText('fallback');
                const body = postBodies(global.fetch as jest.Mock, messageUrl())[0];
                expect(body.idempotency_key).toMatch(/^[0-9a-fA-F-]{36}$/);
            } finally {
                if (original) {
                    Object.defineProperty(global.crypto, 'randomUUID', original);
                } else {
                    // @ts-expect-error restoring absence
                    delete global.crypto.randomUUID;
                }
            }
        });

        test('marks the last rendered message as an aria-live region', async () => {
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(
                jsonResponse(emptyConversation(42, [userMessage('first'), assistantMessage(2, 'second')])),
            );
            render(<JobSearchChat/>);
            await screen.findByText('second');
            const history = screen.getByLabelText('Message history');
            const last = history.lastElementChild as HTMLElement;
            expect(last).toHaveAttribute('aria-live', 'polite');
        });
    });

    describe('optimistic rollback & preference disclosure', () => {
        test('treats a non-JSON error as uncertain: question stays, check offered, no saved claim', async () => {
            window.localStorage.clear();
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(
                jsonResponse(emptyConversation(42, [assistantMessage(0, 'ready')])),
            );
            render(<JobSearchChat/>);
            await screen.findByText('ready');
            const mock = global.fetch as jest.Mock;
            mock.mockResolvedValueOnce(statusResponse('ready'));
            mock.mockResolvedValueOnce(new Response('plain text error', {status: 500}));
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'boom'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            await screen.findByText(/request failed \(500\)/i);
            // Issue #458 (adversarial review): a proxy/gateway error is
            // uncertain — the server may or may not have the turn. The
            // question stays visible with an honest "not arrived yet"
            // panel and a Check action, never a false "your message is
            // saved" claim, and the marker stands for reconciliation.
            expect(screen.getByText('boom')).toBeInTheDocument();
            expect(screen.getByTestId('pending-turn')).toBeInTheDocument();
            expect(screen.getByTestId('pending-turn')).toHaveTextContent(/has not arrived/i);
            expect(screen.getByTestId('check-response-button')).toBeInTheDocument();
            expect(screen.queryByTestId('failed-turn')).not.toBeInTheDocument();
            const key = lastPostedKey(mock);
            expect(window.localStorage.getItem(inflightKeyFor(42, key))).not.toBeNull();
            window.localStorage.clear();
        });

        test('dismisses the preference-update notice', async () => {
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(42)));
            render(<JobSearchChat/>);
            await screen.findByLabelText('Message');
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(
                jsonResponse({message: assistantMessage(3, 'noted'), preferences_changed: true}, 201),
            );
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'prefs'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            const notice = await screen.findByText(/preferences updated/i);
            // The banner has the notices' own close button (44px by CSS), not Bootstrap's btn-close.
            const close = screen.getByLabelText('Dismiss preference notice');
            expect(close).toHaveClass('pref-change-dismiss');
            expect(close).not.toHaveClass('btn-close');
            fireEvent.click(close);
            await waitFor(() => expect(notice).not.toBeInTheDocument());
        });
    });

    describe('export', () => {
        test('downloads the conversation as a JSON file', async () => {
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(
                jsonResponse(emptyConversation(42, [userMessage('exportable')])),
            );
            render(<JobSearchChat/>);
            await screen.findByText('exportable');
            const createUrl = jest.fn().mockReturnValue('blob:mock');
            const revoke = jest.fn();
            Object.defineProperty(URL, 'createObjectURL', {value: createUrl, configurable: true});
            Object.defineProperty(URL, 'revokeObjectURL', {value: revoke, configurable: true});
            const click = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
            (global.fetch as jest.Mock).mockResolvedValueOnce(new Response(new Blob(['{}']), {headers: {'Content-Type': 'application/json'}}));

            chooseMenuItem('conversation-export');
            await waitFor(() => expect(click).toHaveBeenCalled());
            expect(createUrl).toHaveBeenCalled();
            expect(revoke).toHaveBeenCalled();
            expect(screen.queryByText(/could not export/i)).not.toBeInTheDocument();
        });

        test('surfaces an error when export fails', async () => {
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(
                jsonResponse(emptyConversation(42, [userMessage('x')])),
            );
            render(<JobSearchChat/>);
            await screen.findByText('x');
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({}, 500));
            chooseMenuItem('conversation-export');
            expect(await screen.findByText(/could not export your conversation/i)).toBeInTheDocument();
        });
    });

    describe('createOnMount (issue #472)', () => {
        test('default (false): a 404 from the resume GET issues no POST and renders the empty state', async () => {
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({}, 404));
            render(<JobSearchChat/>);
            await screen.findByTestId('empty-history');
            const posts = (global.fetch as jest.Mock).mock.calls.filter(
                (call) => (call[1] as RequestInit | undefined)?.method === 'POST'
                    && String(call[0]).includes('/api/agent/conversations/'),
            );
            expect(posts).toHaveLength(0);
        });

        test('sending the first message from the not-started state creates the conversation, then sends', async () => {
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({}, 404));
            render(<JobSearchChat/>);
            await screen.findByTestId('empty-history');
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(42)));
            (global.fetch as jest.Mock).mockResolvedValueOnce(
                jsonResponse({message: assistantMessage(7, 'hi there'), preferences_changed: false}, 201),
            );
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'hello'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            await screen.findByText('hi there');
            const posts = (global.fetch as jest.Mock).mock.calls.filter(
                (call) => (call[1] as RequestInit | undefined)?.method === 'POST'
                    && String(call[0]) === '/api/agent/conversations/',
            );
            expect(posts).toHaveLength(1);
            expect(JSON.parse((posts[0][1] as RequestInit).body as string)).toEqual({create_new: true});
        });

        test('a failed create on first send surfaces an init error and sends nothing', async () => {
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({}, 404));
            render(<JobSearchChat/>);
            await screen.findByTestId('empty-history');
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({}, 500));
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'hello'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            expect(await screen.findByText(/could not start a conversation/i)).toBeInTheDocument();
            const sends = (global.fetch as jest.Mock).mock.calls.filter(
                (call) => String(call[0]).match(/\/api\/agent\/conversations\/\d+\//),
            );
            expect(sends).toHaveLength(0);
        });

        test('createOnMount={true} still POSTs on a 404', async () => {
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({}, 404));
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(42)));
            render(<JobSearchChat createOnMount={true}/>);
            await screen.findByLabelText('Message');
            const posts = (global.fetch as jest.Mock).mock.calls.filter(
                (call) => (call[1] as RequestInit | undefined)?.method === 'POST'
                    && String(call[0]) === '/api/agent/conversations/',
            );
            expect(posts).toHaveLength(1);
        });
    });

    describe('DOM bootstrap', () => {
        test('the component module no longer self-mounts (issue #472: the workspace owns mounting)', () => {
            const div = document.createElement('div');
            div.id = 'job-search-chat';
            document.body.appendChild(div);
            // The module's own DOMContentLoaded handler calls createRoot()
            // directly (it is not RTL's render()), so this is the only way
            // to get a handle to unmount it. Without an explicit unmount the
            // component's document-level listeners (issue #465's
            // crank:auth-hydrated / crank:private-state-purged handlers)
            // would keep running for the rest of the test file and react to
            // events other tests dispatch on document.
            const reactDomClient = require('react-dom/client') as {createRoot: (c: Element) => {unmount: () => void}};
            const realCreateRoot = reactDomClient.createRoot;
            let capturedRoot: {unmount: () => void} | null = null;
            const spy = jest.spyOn(reactDomClient, 'createRoot').mockImplementation((container) => {
                capturedRoot = realCreateRoot(container as Element);
                return capturedRoot;
            });
            try {
                document.dispatchEvent(new Event('DOMContentLoaded', {bubbles: true}));
                expect(div.querySelector('.card.bg-dark')).toBeNull();
            } finally {
                act(() => { capturedRoot?.unmount(); });
                spy.mockRestore();
                document.body.removeChild(div);
            }
        });
    });
});

describe('additional JobSearchChat coverage -- control/error paths', () => {
    beforeEach(() => {
        global.fetch = jest.fn();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('uses crypto.randomUUID for the idempotency key when available', async () => {
        const original = Object.getOwnPropertyDescriptor(global.crypto, 'randomUUID');
        Object.defineProperty(global.crypto, 'randomUUID', {value: () => 'fixed-uuid-1234', configurable: true});
        try {
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(42)));
            render(<JobSearchChat/>);
            await screen.findByLabelText('Message');
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(
                jsonResponse({message: assistantMessage(7, 'sure'), preferences_changed: false}, 201),
            );
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'ok'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            await screen.findByText('sure');
            const body = postBodies(global.fetch as jest.Mock, messageUrl())[0];
            expect(body.idempotency_key).toBe('fixed-uuid-1234');
        } finally {
            if (original) {
                Object.defineProperty(global.crypto, 'randomUUID', original);
            } else {
                delete (global.crypto as unknown as {randomUUID?: unknown}).randomUUID;
            }
        }
    });

    test('surfaces an error when starting a new conversation fails', async () => {
        const mock = global.fetch as jest.Mock;
        mock.mockResolvedValueOnce(statusResponse('ready'))
            .mockResolvedValueOnce(jsonResponse({detail: 'down'}, 503))
            .mockResolvedValueOnce(jsonResponse({}, 500));
        render(<JobSearchChat/>);
        await screen.findByText(/restore your previous conversation/i);
        fireEvent.click(screen.getByRole('button', {name: 'Start a conversation'}));
        await screen.findByText(/could not start a conversation/i);
    });

    test('reset succeeds when confirmed', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
        (global.fetch as jest.Mock).mockResolvedValueOnce(
            jsonResponse(emptyConversation(42, [userMessage('old')])),
        );
        render(<JobSearchChat/>);
        await screen.findByText('old');
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(7)));
        startNewConversation();
        await waitFor(() => expect(screen.getByTestId('empty-history')).toBeInTheDocument());
        expect(screen.queryByText('old')).not.toBeInTheDocument();
    });

    test('New conversation never touches a preference endpoint and says priorities are kept (issue #480)', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
        (global.fetch as jest.Mock).mockResolvedValueOnce(
            jsonResponse(emptyConversation(42, [userMessage('old')])),
        );
        render(<JobSearchChat/>);
        await screen.findByText('old');
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(7)));
        startNewConversation();
        await waitFor(() => expect(screen.getByTestId('empty-history')).toBeInTheDocument());
        const urls = (global.fetch as jest.Mock).mock.calls.map((c) => String(c[0]));
        expect(urls.filter((u) => u.includes('/api/agent/preferences/'))).toEqual([]);
        expect(urls.some((u) => u.includes('/conversations/42/reset/'))).toBe(true);
        expect(screen.queryByRole('button', {name: 'Reset chat'})).not.toBeInTheDocument();
    });

    test('reset surfaces an error when it fails', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
        (global.fetch as jest.Mock).mockResolvedValueOnce(
            jsonResponse(emptyConversation(42, [userMessage('keep')])),
        );
        render(<JobSearchChat/>);
        await screen.findByText('keep');
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({}, 500));
        startNewConversation();
        await screen.findByText(/could not reset the conversation/i);
        expect(screen.getByText('keep')).toBeInTheDocument();
    });

    test('delete surfaces an error when it fails', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
        (global.fetch as jest.Mock).mockResolvedValueOnce(
            jsonResponse(emptyConversation(42, [userMessage('del')])),
        );
        render(<JobSearchChat/>);
        await screen.findByText('del');
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({}, 500));
        deleteConversation();
        await screen.findByText(/could not delete the conversation/i);
    });
});

describe('JobSearchChat result cards (issue #396)', () => {
    beforeEach(() => {
        global.fetch = jest.fn();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    function makeResults() {
        return {
            jobs: [{
                id: 101,
                title: 'Senior Engineer',
                organization_name: 'Acme Inc',
                location: 'San Francisco',
                remote: true,
                compensation: {min: 150000, max: 250000, currency: 'USD', interval: 'year'},
                canonical_url: 'https://acme.example/jobs/101',
                observed_at: '2024-08-01T00:00:00',
                updated_at: '2024-08-02T00:00:00',
            }],
            organizations: [{
                id: 1,
                name: 'Acme Inc',
                url: 'https://acme.example',
                funding_round: 'A',
                rto_policy: 'R',
            }],
        };
    }

    test('renders job and org cards when results are present', async () => {
        const results = makeResults();
        const msg = assistantMessage(5, 'Check these out.', false, results);
        (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
        (global.fetch as jest.Mock).mockResolvedValueOnce(
            jsonResponse(emptyConversation(42, [msg])),
        );
        render(<JobSearchChat/>);
        await screen.findByText('Check these out.');
        // Job card
        expect(screen.getByText('Senior Engineer')).toBeInTheDocument();
        expect(screen.getByText(/Acme Inc.*San Francisco/)).toBeInTheDocument();
        expect(screen.getByText(/150,000-250,000 USD year/)).toBeInTheDocument();
        // Org card
        expect(screen.getByText('Organizations')).toBeInTheDocument();
        // Links are safe (rel=noopener noreferrer)
        const jobLink = screen.getByLabelText(/Open listing for Senior Engineer/i);
        expect(jobLink).toHaveAttribute('href', 'https://acme.example/jobs/101');
        expect(jobLink).toHaveAttribute('rel', 'noopener noreferrer');
        expect(jobLink).toHaveAttribute('target', '_blank');
    });

    test('assistant org cards open the correction form via the cross-bundle event', async () => {
        const msg = assistantMessage(5, 'Check these out.', false, makeResults());
        (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
        (global.fetch as jest.Mock).mockResolvedValueOnce(
            jsonResponse(emptyConversation(42, [msg])),
        );
        render(<JobSearchChat/>);
        await screen.findByText('Check these out.');
        const handler = jest.fn();
        window.addEventListener('crank:suggest-company', handler);
        fireEvent.click(screen.getByRole('button', {name: 'Suggest a correction for Acme Inc'}));
        expect((handler.mock.calls[0][0] as CustomEvent).detail).toEqual({
            kind: 'correction', source: 'assistant', organizationId: 1, companyName: 'Acme Inc',
        });
        window.removeEventListener('crank:suggest-company', handler);
    });

    test('no result cards when results is null', async () => {
        const msg = assistantMessage(5, 'Just text, no cards.', false, null);
        (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
        (global.fetch as jest.Mock).mockResolvedValueOnce(
            jsonResponse(emptyConversation(42, [msg])),
        );
        render(<JobSearchChat/>);
        await screen.findByText('Just text, no cards.');
        expect(screen.queryByTestId('result-cards')).not.toBeInTheDocument();
    });

    test('no result cards when results have empty arrays', async () => {
        const msg = assistantMessage(5, 'No matches found.', false, {jobs: [], organizations: []});
        (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
        (global.fetch as jest.Mock).mockResolvedValueOnce(
            jsonResponse(emptyConversation(42, [msg])),
        );
        render(<JobSearchChat/>);
        await screen.findByText('No matches found.');
        expect(screen.queryByTestId('result-cards')).not.toBeInTheDocument();
    });

    test('job cards are keyboard focusable with screen-reader labels', async () => {
        const results = makeResults();
        const msg = assistantMessage(5, 'Here you go.', false, results);
        (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
        (global.fetch as jest.Mock).mockResolvedValueOnce(
            jsonResponse(emptyConversation(42, [msg])),
        );
        render(<JobSearchChat/>);
        await screen.findByText('Here you go.');
        const jobCard = screen.getByRole('article', {name: /Job: Senior Engineer at Acme Inc/i});
        expect(jobCard).toHaveAttribute('tabindex', '0');
        const orgCard = screen.getByRole('article', {name: /Organization: Acme Inc/i});
        expect(orgCard).toHaveAttribute('tabindex', '0');
    });

    test('history reload shows the same cards', async () => {
        const results = makeResults();
        const msg = assistantMessage(5, 'Reload test.', false, results);
        (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
        (global.fetch as jest.Mock).mockResolvedValueOnce(
            jsonResponse(emptyConversation(42, [msg])),
        );
        render(<JobSearchChat/>);
        await screen.findByText('Reload test.');
        expect(screen.getByText('Senior Engineer')).toBeInTheDocument();
        expect(screen.getByText('Acme Inc')).toBeInTheDocument();
    });

    test('new reply with results renders cards after submit', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
        (global.fetch as jest.Mock).mockResolvedValueOnce(
            jsonResponse(emptyConversation(42, [userMessage('jobs?')])),
        );
        render(<JobSearchChat/>);
        await screen.findByText('jobs?');
        const results = makeResults();
        (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
        (global.fetch as jest.Mock).mockResolvedValueOnce(
            jsonResponse({
                message: assistantMessage(10, 'Found one!', false, results),
                preferences_changed: false,
            }, 201),
        );
        fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'show jobs'}});
        fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
        await screen.findByText('Found one!');
        expect(screen.getByText('Senior Engineer')).toBeInTheDocument();
    });

    test('org card shows funding round and RTO labels', async () => {
        const results = {
            jobs: [],
            organizations: [{
                id: 2, name: 'Globex', url: 'https://globex.example',
                funding_round: 'S', rto_policy: 'H',
            }],
        };
        const msg = assistantMessage(5, 'Check Globex.', false, results);
        (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
        (global.fetch as jest.Mock).mockResolvedValueOnce(
            jsonResponse(emptyConversation(42, [msg])),
        );
        render(<JobSearchChat/>);
        await screen.findByText('Check Globex.');
        expect(screen.getByText('Seed')).toBeInTheDocument();
        expect(screen.getByText('Hybrid')).toBeInTheDocument();
    });

    test('job without compensation does not show comp line', async () => {
        const results = {
            jobs: [{
                id: 1, title: 'Dev', organization_name: 'X',
                location: 'NYC', remote: false, compensation: null,
                canonical_url: '', observed_at: null, updated_at: null,
            }],
            organizations: [],
        };
        const msg = assistantMessage(5, 'Simple job.', false, results);
        (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
        (global.fetch as jest.Mock).mockResolvedValueOnce(
            jsonResponse(emptyConversation(42, [msg])),
        );
        render(<JobSearchChat/>);
        await screen.findByText('Simple job.');
        expect(screen.getByText('Dev')).toBeInTheDocument();
        // No link since canonical_url is empty
        expect(screen.queryByLabelText(/Open listing/i)).not.toBeInTheDocument();
    });

    test('job with only comp.min shows min+ format', async () => {
        const results = {
            jobs: [{
                id: 1, title: 'Dev', organization_name: 'X',
                location: 'NYC', remote: false,
                compensation: {min: 120000, max: null, currency: 'USD', interval: 'year'},
                canonical_url: '', observed_at: null, updated_at: null,
            }],
            organizations: [],
        };
        const msg = assistantMessage(5, 'Min only.', false, results);
        (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
        (global.fetch as jest.Mock).mockResolvedValueOnce(
            jsonResponse(emptyConversation(42, [msg])),
        );
        render(<JobSearchChat/>);
        await screen.findByText('Min only.');
        expect(screen.getByText('120,000+ USD year')).toBeInTheDocument();
    });

    test('job with only comp.max shows up to max format', async () => {
        const results = {
            jobs: [{
                id: 1, title: 'Dev', organization_name: 'X',
                location: 'NYC', remote: false,
                compensation: {min: null, max: 180000, currency: 'EUR', interval: 'month'},
                canonical_url: '', observed_at: null, updated_at: null,
            }],
            organizations: [],
        };
        const msg = assistantMessage(5, 'Max only.', false, results);
        (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
        (global.fetch as jest.Mock).mockResolvedValueOnce(
            jsonResponse(emptyConversation(42, [msg])),
        );
        render(<JobSearchChat/>);
        await screen.findByText('Max only.');
        expect(screen.getByText('up to 180,000 EUR month')).toBeInTheDocument();
    });

    test('result cards do not cause horizontal overflow at 390px', async () => {
        const results = {
            jobs: [{
                id: 1, title: 'A'.repeat(100), organization_name: 'B'.repeat(50),
                location: 'C'.repeat(50), remote: true, compensation: null,
                canonical_url: 'https://example.com/' + 'd'.repeat(200),
                observed_at: null, updated_at: null,
            }],
            organizations: [],
        };
        const msg = assistantMessage(5, 'Long.', false, results);
        (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
        (global.fetch as jest.Mock).mockResolvedValueOnce(
            jsonResponse(emptyConversation(42, [msg])),
        );
        render(<JobSearchChat/>);
        await screen.findByText('Long.');
        const cards = screen.getByTestId('result-cards');
        expect(cards).toBeInTheDocument();
        // Check that job-card elements have overflow:hidden
        const jobCard = screen.getByRole('article', {name: /Job:/i});
        expect(jobCard).toHaveStyle({overflow: 'hidden', maxWidth: '100%'});
    });
});

// ── Textarea composer (issue #407) ──────────────────────────────────────

describe('textarea composer', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('renders a textarea instead of a single-line input', async () => {
        await renderChat();
        const textarea = screen.getByRole('textbox', {name: 'Message'});
        expect(textarea.tagName).toBe('TEXTAREA');
        expect(textarea).toHaveAttribute('rows', '1');
    });

    test('Enter submits the message', async () => {
        await renderChat();
        (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
        (global.fetch as jest.Mock).mockResolvedValueOnce(
            jsonResponse({message: assistantMessage(5, 'reply'), preferences_changed: false}, 201),
        );
        const textarea = screen.getByRole('textbox', {name: 'Message'});
        fireEvent.change(textarea, {target: {value: 'hello world'}});
        fireEvent.keyDown(textarea, {key: 'Enter', shiftKey: false});
        await screen.findByText('reply');
        expect(screen.getByText('reply')).toBeInTheDocument();
    });

    test('Enter does not submit when IME composition is active', async () => {
        await renderChat();
        const textarea = screen.getByRole('textbox', {name: 'Message'});
        fireEvent.change(textarea, {target: {value: 'nihao'}});
        fireEvent.keyDown(textarea, {
            key: 'Enter',
            shiftKey: false,
            nativeEvent: {isComposing: true} as KeyboardEvent,
        });
        expect(textarea).toHaveValue('nihao');
    });

    test('Shift+Enter does not submit the form', async () => {
        await renderChat();
        const textarea = screen.getByRole('textbox', {name: 'Message'});
        fireEvent.change(textarea, {target: {value: 'line one'}});
        fireEvent.keyDown(textarea, {key: 'Enter', shiftKey: true});
        // No submit occurred: input is unchanged and no pending/assistant state.
        expect(textarea).toHaveValue('line one');
    });

    test('auto-grows to fit content up to a max height', async () => {
        await renderChat();
        const textarea = screen.getByRole('textbox', {name: 'Message'}) as HTMLTextAreaElement;
        fireEvent.change(textarea, {target: {value: 'a'.repeat(200)}});
        // After the change, the effect should have set a height
        expect(textarea.style.height).toBeTruthy();
    });

    test('clamps the composed height to the max rows', async () => {
        // Pin the measured line-height so the 6-row ceiling is deterministic:
        // 24px * MAX_COMPOSER_ROWS(6) = 144px.
        jest.spyOn(window, 'getComputedStyle').mockImplementation(() =>
            ({lineHeight: '24px', getPropertyValue: () => ''} as unknown as CSSStyleDeclaration),
        );
        await renderChat();
        const textarea = screen.getByRole('textbox', {name: 'Message'}) as HTMLTextAreaElement;
        Object.defineProperty(textarea, 'scrollHeight', {configurable: true, writable: true, value: 500});
        fireEvent.change(textarea, {target: {value: 'a'.repeat(500)}});
        // scrollHeight (500) exceeds the 144px ceiling, so the composer must
        // clamp to the max height and scroll instead of growing unbounded.
        expect(textarea.style.height).toBe('144px');
        expect(textarea.style.overflowY).toBe('auto');
    });

    test('recalculates composer height when fonts finish loading', async () => {
        let settleFonts: () => void = () => {};
        const readyPromise = new Promise<void>((resolve) => { settleFonts = resolve; });
        // Stub document.fonts with a FontFaceSet-like ready hook (jsdom may not
        // implement one), so the listener fires on an explicit font load.
        Object.defineProperty(document, 'fonts', {configurable: true, value: {ready: readyPromise}});
        try {
            const gcs = jest.spyOn(window, 'getComputedStyle');
            await renderChat();
            const textarea = screen.getByRole('textbox', {name: 'Message'}) as HTMLTextAreaElement;
            fireEvent.change(textarea, {target: {value: 'hello world'}});
            const callsBefore = gcs.mock.calls.length;
            // Fonts finishing must re-run the measure so the composer height reflects
            // the real loaded face rather than the pre-load fallback line-height.
            await act(async () => { settleFonts(); await readyPromise; });
            expect(gcs.mock.calls.length).toBeGreaterThan(callsBefore);
            gcs.mockRestore();
        } finally {
            delete (document as {fonts?: unknown}).fonts;
        }
    });

    test('composer still works when document.fonts has no ready hook', async () => {
        // Documents with a null/absent FontFaceSet ready promise (or a missing
        // ready) must not throw and the composer must still measure on mount.
        Object.defineProperty(document, 'fonts', {configurable: true, value: {ready: null}});
        try {
            await renderChat();
            const textarea = screen.getByRole('textbox', {name: 'Message'}) as HTMLTextAreaElement;
            fireEvent.change(textarea, {target: {value: 'a'.repeat(20)}});
            expect(textarea.style.height).toBeTruthy();
        } finally {
            delete (document as {fonts?: unknown}).fonts;
        }
    });

    test('registers height listeners on visualViewport when present', async () => {
        // jsdom does not expose visualViewport (it is undefined by default), so
        // the composer's nullish guard is exercised in every other test. Provide
        // a mock here so the non-null path — actually attaching the resize
        // listener to visualViewport — is covered too.
        const addEventListener = jest.fn();
        const removeEventListener = jest.fn();
        Object.defineProperty(window, 'visualViewport', {
            configurable: true,
            value: {height: 800, addEventListener, removeEventListener},
        });
        try {
            (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
            (global.fetch as jest.Mock).mockResolvedValueOnce(
                jsonResponse(emptyConversation(42)),
            );
            const {unmount} = render(<JobSearchChat/>);
            await screen.findByLabelText('Message');
            await waitFor(() => expect(screen.getByLabelText('Message')).toBeEnabled());
            // On mount the composer attaches its resize listener to the viewport.
            expect(addEventListener).toHaveBeenCalledWith('resize', expect.any(Function));
            // Pin the listener identity so we can assert symmetry on cleanup.
            const viewportListener = addEventListener.mock.calls.find(
                ([event]) => event === 'resize',
            )?.[1] as Function;
            expect(viewportListener).toBeDefined();
            unmount();
            // And detaches the SAME function reference on cleanup.
            expect(removeEventListener).toHaveBeenCalledWith('resize', viewportListener);
        } finally {
            delete (window as {visualViewport?: unknown}).visualViewport;
        }
    });

    test('resets to single-row height after send', async () => {
        await renderChat();
        (global.fetch as jest.Mock)
            .mockResolvedValueOnce(statusResponse('ready'))
            .mockResolvedValueOnce(
                jsonResponse({message: assistantMessage(5, 'got it'), preferences_changed: false}, 201),
            );
        const textarea = screen.getByRole('textbox', {name: 'Message'}) as HTMLTextAreaElement;
        fireEvent.change(textarea, {target: {value: 'hello'}});
        fireEvent.keyDown(textarea, {key: 'Enter', shiftKey: false});
        await screen.findByText('got it');
        expect(textarea).toHaveValue('');
    });

    test('clears the composer input and resets height when a send fails', async () => {
        await renderChat();
        (global.fetch as jest.Mock)
            .mockResolvedValueOnce(statusResponse('ready'))
            .mockResolvedValueOnce(
                jsonResponse({error: {message: 'server error'}}, 500),
            );
        const textarea = screen.getByRole('textbox', {name: 'Message'}) as HTMLTextAreaElement;
        fireEvent.change(textarea, {target: {value: 'will fail'}});
        fireEvent.keyDown(textarea, {key: 'Enter', shiftKey: false});
        await screen.findByTestId('chat-error');
        expect(textarea).toHaveValue('');
        // With the input cleared, the composer collapses back to a single row.
        await waitFor(() => expect(textarea.style.overflowY).toBe('hidden'));
    });
});

// ── Advisory assistant-status notice + composer gating (issue #457) ─────

describe('assistant availability status (issue #457)', () => {
    beforeEach(() => {
        global.fetch = jest.fn();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    function statusCalls(fetchMock: jest.Mock) {
        return fetchMock.mock.calls.filter(([url]) => String(url).includes('/api/agent/assistant-status/'));
    }

    async function renderWithStatus(state: AssistantState, actions: string[] = [], existingMessages: ChatMessage[] = []) {
        (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse(state, actions));
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(42, existingMessages)));
        render(<JobSearchChat/>);
        await screen.findByLabelText('Message');
        await waitFor(() => expect(screen.getByLabelText('Message')).toBeInTheDocument());
    }

    test('fetches the status on mount before resuming', async () => {
        await renderWithStatus('ready');
        const calls = (global.fetch as jest.Mock).mock.calls.map(([url]) => String(url));
        expect(calls[0]).toContain('/api/agent/assistant-status/');
        expect(calls[1]).toContain('/api/agent/conversations/');
    });

    test('re-checks the status before each send (advisory pre-send gate)', async () => {
        await renderWithStatus('ready');
        expect(statusCalls(global.fetch as jest.Mock)).toHaveLength(1);
        (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
        (global.fetch as jest.Mock).mockResolvedValueOnce(
            jsonResponse({message: assistantMessage(20, 'ok'), preferences_changed: false}, 201),
        );
        fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'hello'}});
        fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
        await screen.findByText('ok');
        // One mount check + one pre-send check; the POST followed the re-check.
        expect(statusCalls(global.fetch as jest.Mock)).toHaveLength(2);
        // The lazy job-match availability fetch (issue #476) may follow the
        // reply; only the agent calls matter for the ordering check.
        const calls = (global.fetch as jest.Mock).mock.calls
            .map(([url]) => String(url))
            .filter((url) => !url.includes('/api/job-matches/status/'));
        expect(calls[calls.length - 2]).toContain('/api/agent/assistant-status/');
        expect(calls[calls.length - 1]).toContain(messageUrl());
    });

    test('an unrecognized future state renders no notice (defensive fallback)', async () => {
        // Forward compatibility: a server enum value this client does not know
        // must degrade to the healthy baseline, not break the chat.
        (global.fetch as jest.Mock).mockResolvedValueOnce(
            jsonResponse({state: 'something_new', actions: ['browse_rankings'], checked_at: 'x'} as unknown as AssistantStatus),
        );
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(42)));
        render(<JobSearchChat/>);
        await screen.findByLabelText('Message');
        await waitFor(() => expect(screen.getByLabelText('Message')).toBeEnabled());
        expect(screen.queryByTestId('assistant-status-notice')).not.toBeInTheDocument();
        expect(screen.getByLabelText('Message')).toBeEnabled();
    });

    test('ready state renders no notice and keeps the composer usable', async () => {
        await renderWithStatus('ready');
        expect(screen.queryByTestId('assistant-status-notice')).not.toBeInTheDocument();
        expect(screen.getByLabelText('Message')).toBeEnabled();
    });

    test('signed_out state renders no notice (unreachable on /chat/ but advisory-safe)', async () => {
        await renderWithStatus('signed_out');
        expect(screen.queryByTestId('assistant-status-notice')).not.toBeInTheDocument();
        expect(screen.getByLabelText('Message')).toBeEnabled();
    });

    test('replies_disabled disables the composer and shows the notice with rankings action', async () => {
        await renderWithStatus('replies_disabled', ['browse_rankings']);
        const notice = screen.getByTestId('assistant-status-notice');
        expect(notice).toHaveAttribute('data-status-state', 'replies_disabled');
        // Scannable state label plus supporting copy.
        expect(notice).toHaveTextContent('Assistant unavailable');
        expect(notice).toHaveTextContent(/replies are paused right now/i);
        expect(notice).toHaveTextContent(/saved preferences remain available/i);
        const rankings = screen.getByRole('link', {name: 'Browse company rankings'});
        expect(rankings).toHaveAttribute('href', '/');
        expect(rankings).toHaveClass('assistant-status-notice-action');
        // No re-check affordance for a policy state (re-checking is not meaningful).
        expect(screen.queryByTestId('assistant-status-retry')).not.toBeInTheDocument();
        expect(screen.getByLabelText('Message')).toBeDisabled();
        expect(screen.getByRole('button', {name: 'Send message'})).toBeDisabled();
    });

    test('replies_disabled notice leaks no internal reason strings', async () => {
        await renderWithStatus('replies_disabled');
        const notice = screen.getByTestId('assistant-status-notice').textContent || '';
        for (const needle of ['LLM', 'API_KEY', 'provider', 'INTERACTIVE_AGENT_ENABLED', 'demo']) {
            expect(notice.toLowerCase()).not.toContain(needle.toLowerCase());
        }
    });

    test('inventory_unavailable disables the composer and shows rankings plus saved-preferences guidance', async () => {
        await renderWithStatus('inventory_unavailable', ['browse_rankings']);
        const notice = screen.getByTestId('assistant-status-notice');
        expect(notice).toHaveAttribute('data-status-state', 'inventory_unavailable');
        expect(notice).toHaveTextContent('Assistant unavailable');
        expect(notice).toHaveTextContent(/no active job listings/i);
        // Required saved-preferences guidance (issue #457 UI contract), phrased
        // so it cannot be read as the disabled composer accepting input now.
        expect(notice).toHaveTextContent(/saved preferences are still available/i);
        expect(notice).toHaveTextContent(/update them here once listings return/i);
        expect(screen.getByRole('link', {name: 'Browse company rankings'})).toHaveAttribute('href', '/');
        expect(screen.queryByTestId('assistant-status-retry')).not.toBeInTheDocument();
        expect(screen.getByLabelText('Message')).toBeDisabled();
    });

    test('temporarily_unavailable shows the notice with a working retry affordance', async () => {
        await renderWithStatus('temporarily_unavailable', ['retry']);
        const notice = screen.getByTestId('assistant-status-notice');
        expect(notice).toHaveAttribute('data-status-state', 'temporarily_unavailable');
        expect(notice).toHaveTextContent(/temporarily unavailable/i);
        expect(screen.getByLabelText('Message')).toBeEnabled();
        const retry = screen.getByTestId('assistant-status-retry');
        // Semantic recovery action: solid danger button matching the
        // alert-danger treatment (visual review #472 round 1, item 12).
        expect(retry).toHaveClass('btn-danger');
        expect(retry).not.toHaveClass('btn-outline-warning');
        expect(retry).toHaveClass('assistant-status-notice-action');
        // Recovery: the re-check now reports ready, so the notice disappears.
        (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
        fireEvent.click(retry);
        await waitFor(() =>
            expect(screen.queryByTestId('assistant-status-notice')).not.toBeInTheDocument(),
        );
    });

    test('refreshing shows the notice with a retry affordance and keeps the composer usable', async () => {
        await renderWithStatus('refreshing', ['retry']);
        const notice = screen.getByTestId('assistant-status-notice');
        expect(notice).toHaveAttribute('data-status-state', 'refreshing');
        expect(notice).toHaveTextContent(/refreshing/i);
        expect(screen.getByTestId('assistant-status-retry')).toBeInTheDocument();
        expect(screen.getByLabelText('Message')).toBeEnabled();
    });

    test('a gating status re-check before send blocks the POST and surfaces the notice', async () => {
        // Mount reports ready; the pre-send re-check reports a futile state.
        (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(42)));
        render(<JobSearchChat/>);
        await screen.findByLabelText('Message');
        await waitFor(() => expect(screen.getByLabelText('Message')).toBeEnabled());
        (global.fetch as jest.Mock).mockResolvedValueOnce(
            statusResponse('inventory_unavailable', ['browse_rankings']),
        );
        fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'doomed message'}});
        fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
        const notice = await screen.findByTestId('assistant-status-notice');
        expect(notice).toHaveAttribute('data-status-state', 'inventory_unavailable');
        expect(screen.getByLabelText('Message')).toBeDisabled();
        // Advisory gate: no message POST was attempted after the re-check.
        const posts = postBodies(global.fetch as jest.Mock, messageUrl());
        expect(posts).toHaveLength(0);
        // The draft is preserved, not lost.
        expect(screen.getByLabelText('Message')).toHaveValue('doomed message');
    });

    test('a failed status fetch leaves the chat fully usable (advisory-only)', async () => {
        (global.fetch as jest.Mock).mockRejectedValueOnce(new Error('status down'));
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(42)));
        render(<JobSearchChat/>);
        await screen.findByLabelText('Message');
        await waitFor(() => expect(screen.getByLabelText('Message')).toBeEnabled());
        // No notice, composer not gated, and the send still proceeds: the POST
        // path is authoritative when the advisory check is unavailable.
        expect(screen.queryByTestId('assistant-status-notice')).not.toBeInTheDocument();
        (global.fetch as jest.Mock).mockRejectedValueOnce(new Error('status down again'));
        (global.fetch as jest.Mock).mockResolvedValueOnce(
            jsonResponse({message: assistantMessage(21, 'still works'), preferences_changed: false}, 201),
        );
        fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'hi'}});
        fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
        await screen.findByText('still works');
    });

    test('POST 503 after a ready status still surfaces the durable error envelope', async () => {
        // A runtime outage between the status check and the send must surface
        // through the unchanged POST error path (AC-6 composes with #458's
        // durable turn-state recovery, which is verified there).
        await renderWithStatus('ready');
        (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
        (global.fetch as jest.Mock).mockResolvedValueOnce(
            jsonResponse({
                error: {type: 'assistant_unavailable', message: 'The assistant is not available right now.', request_id: 'rid'},
            }, 503),
        );
        fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'will fail'}});
        fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
        const alert = await screen.findByRole('alert');
        expect(alert).toHaveAttribute('data-error-type', 'assistant_unavailable');
        expect(screen.getByTestId('retry-button')).toBeInTheDocument();
    });
});

// ---------------------------------------------------------------------------
// Issue #476: compact availability notice for empty assistant replies
// ---------------------------------------------------------------------------

describe('JobSearchChat availability notice (#476)', () => {
    beforeEach(() => {
        global.fetch = statusAwareFetch();
        window.innerHeight = 768;
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    const noMatchesStatus = {
        state: 'no_matches',
        title: 'No matches for your current requirements',
        message: 'Jobs are available, but none meet your saved requirements yet.',
        actions: ['chat'],
    };

    async function renderAndSend(statusPayloadValue: unknown) {
        const mock = global.fetch as jest.Mock;
        mock.mockImplementation((url: string) => {
            if (url.includes('/api/agent/conversations') && (mock as any).mock.calls.length === 1) {
                return Promise.resolve(jsonResponse(emptyConversation(42)));
            }
            if (url.includes('/api/job-matches/status/')) {
                return Promise.resolve(jsonResponse(statusPayloadValue));
            }
            // POST message -> assistant reply with no result cards.
            return Promise.resolve(jsonResponse(
                {message: assistantMessage(2, 'Nothing came back.'), preferences_changed: false},
                201,
            ));
        });
        render(<JobSearchChat/>);
        const input = await screen.findByLabelText('Message');
        await waitFor(() => expect(input).toBeEnabled());
        fireEvent.change(input, {target: {value: 'any jobs?'}});
        fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
        await screen.findByText('Nothing came back.');
    }

    test('empty assistant reply shows an availability notice instead of silence', async () => {
        await renderAndSend(noMatchesStatus);
        const notice = await screen.findByTestId('availability-notice');
        expect(notice).toBeInTheDocument();
        expect(notice).toHaveAttribute('role', 'status');
        expect(notice).toHaveAttribute('aria-live', 'polite');
        expect(notice).toHaveTextContent('No matches for your current requirements');
        expect(notice).toHaveTextContent('Jobs are available, but none meet your saved requirements yet.');
        expect(screen.queryByTestId('result-cards')).not.toBeInTheDocument();
    });

    test('no availability notice when the state is ok', async () => {
        await renderAndSend({state: 'ok', title: 'Matches ready', message: 'You have matches.'});
        await waitFor(() => {
            expect(screen.queryByTestId('availability-notice')).not.toBeInTheDocument();
        });
    });

    test('status fetch failure never breaks the chat or renders a notice', async () => {
        const mock = global.fetch as jest.Mock;
        mock.mockImplementation((url: string) => {
            if (url.includes('/api/job-matches/status/')) {
                return Promise.reject(new Error('status down'));
            }
            if (mock.mock.calls.length === 1) {
                return Promise.resolve(jsonResponse(emptyConversation(42)));
            }
            return Promise.resolve(jsonResponse(
                {message: assistantMessage(2, 'Nothing came back.'), preferences_changed: false},
                201,
            ));
        });
        render(<JobSearchChat/>);
        const input = await screen.findByLabelText('Message');
        await waitFor(() => expect(input).toBeEnabled());
        fireEvent.change(input, {target: {value: 'any jobs?'}});
        fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
        await screen.findByText('Nothing came back.');
        expect(screen.queryByTestId('availability-notice')).not.toBeInTheDocument();
    });

    test('assistant reply with results never shows the availability notice', async () => {
        const mock = global.fetch as jest.Mock;
        mock.mockImplementation((url: string) => {
            if (mock.mock.calls.length === 1) {
                return Promise.resolve(jsonResponse(emptyConversation(42)));
            }
            if (url.includes('/api/job-matches/status/')) {
                return Promise.resolve(jsonResponse(noMatchesStatus));
            }
            return Promise.resolve(jsonResponse({
                message: assistantMessage(2, 'Here is a match.', false, {
                    jobs: [{
                        id: 7, title: 'Senior Engineer', organization_name: 'Acme',
                        location: 'SF', remote: true, compensation: null,
                        canonical_url: 'https://jobs.example.test/7',
                        observed_at: null, updated_at: null,
                    }],
                    organizations: [],
                }),
                preferences_changed: false,
            }, 201));
        });
        render(<JobSearchChat/>);
        const input = await screen.findByLabelText('Message');
        await waitFor(() => expect(input).toBeEnabled());
        fireEvent.change(input, {target: {value: 'find jobs'}});
        fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
        await screen.findByText('Here is a match.');
        expect(await screen.findByTestId('result-cards')).toBeInTheDocument();
        expect(screen.queryByTestId('availability-notice')).not.toBeInTheDocument();
    });
});

describe('durable turn state (issue #458)', () => {
    const KEY_A = '123e4567-e89b-42d3-a456-426614174000';
    const KEY_B = '987e6543-e21b-12d3-b456-426614174999';

    beforeEach(() => {
        global.fetch = statusAwareFetch();
        window.localStorage.clear();
    });

    afterEach(() => {
        jest.restoreAllMocks();
        window.localStorage.clear();
    });

    describe('failed-turn rendering from server state', () => {
        test('a server-loaded failed user turn renders the saved-question notice with actions', async () => {
            await renderChat([userTurn('saved question', KEY_A, 'failed')]);
            expect(screen.getByTestId('failed-turn')).toBeInTheDocument();
            expect(screen.getByTestId('failed-turn')).toHaveTextContent(/response failed/i);
            expect(screen.getByTestId('failed-turn')).toHaveTextContent(/your message is saved/i);
            expect(screen.getByTestId('failed-turn')).toHaveClass('chat-failure-panel');
            expect(screen.getByRole('button', {name: 'Retry response'})).toBeInTheDocument();
            expect(screen.getByRole('button', {name: 'Edit as new message'})).toBeInTheDocument();
            expect(screen.getByRole('group', {name: 'Failed turn actions'})).toBeInTheDocument();
        });

        test('completed and pending turns do not render the failed-turn affordances', async () => {
            await renderChat([userTurn('done', KEY_A, 'completed'), userTurn('running', KEY_B, 'pending', 2)]);
            expect(screen.queryByTestId('failed-turn')).not.toBeInTheDocument();
            expect(screen.queryByRole('button', {name: 'Retry response'})).not.toBeInTheDocument();
        });

        test('retry-in-progress replaces the failure treatment with amber state and disabled controls', async () => {
            await renderChat([userTurn('saved question', KEY_A, 'failed')]);
            let resolvePost: ((r: Response) => void) | undefined;
            (global.fetch as jest.Mock).mockImplementationOnce(
                () => new Promise<Response>((resolve) => { resolvePost = resolve; }),
            );
            fireEvent.click(screen.getByTestId('retry-response-button'));
            // The red failure panel is REPLACED (not retained) by the amber retry panel.
            await screen.findByTestId('retrying-turn');
            expect(screen.queryByTestId('failed-turn')).not.toBeInTheDocument();
            expect(screen.getByTestId('retrying-turn')).toHaveClass('chat-retry-panel');
            expect(screen.getByTestId('retrying-turn')).toHaveTextContent(/retrying response…/i);
            // Retry control: stable muted disabled treatment with the primary label.
            const retryBtn = screen.getByTestId('retry-response-button');
            expect(retryBtn).toBeDisabled();
            expect(retryBtn).toHaveTextContent('Retrying…');
            expect(screen.getByTestId('edit-as-new-button')).toBeDisabled();
            // Stop stays clearly available while the retry is in flight.
            const stop = screen.getByTestId('stop-button');
            expect(stop).toBeEnabled();
            expect(stop).toHaveTextContent('Stop');
            expect(stop).toHaveClass('chat-stop');

            resolvePost!(jsonResponse({message: assistantMessage(12, 'recovered'), preferences_changed: false}, 201));
            await screen.findByText('recovered');
            expect(screen.queryByTestId('retrying-turn')).not.toBeInTheDocument();
        });

        test('alert retry control disappears while a retry is in flight; bubble shows the amber state', async () => {
            await renderChat();
            (global.fetch as jest.Mock)
                .mockResolvedValueOnce(
                    jsonResponse({error: {type: 'service_error', message: 'down'}}, 500),
                )
                .mockImplementationOnce(
                    () => new Promise<Response>(() => {}),
                );
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'again'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            const retryBtn = await screen.findByTestId('retry-button');
            expect(retryBtn).toBeEnabled();
            fireEvent.click(retryBtn);
            // The typed error alert yields to the in-progress treatment on the
            // bubble: amber panel, disabled "Retrying…" control, Stop available.
            await screen.findByTestId('retrying-turn');
            expect(screen.queryByTestId('retry-button')).not.toBeInTheDocument();
            const bubbleRetry = screen.getByTestId('retry-response-button');
            expect(bubbleRetry).toBeDisabled();
            expect(bubbleRetry).toHaveTextContent('Retrying…');
            expect(screen.getByTestId('stop-button')).toBeEnabled();
        });

        test('retrying a server-loaded failed turn resends the same key without duplicating history', async () => {
            await renderChat([userTurn('saved question', KEY_A, 'failed')]);
            (global.fetch as jest.Mock).mockResolvedValueOnce(
                jsonResponse({message: assistantMessage(9, 'recovered!'), preferences_changed: false}, 201),
            );
            fireEvent.click(screen.getByTestId('retry-response-button'));
            await screen.findByText('recovered!');
            const bodies = postBodies(global.fetch as jest.Mock, messageUrl());
            expect(bodies).toHaveLength(1);
            expect(bodies[0].idempotency_key).toBe(KEY_A);
            // One user bubble, no duplicate, and the failed affordances are gone.
            expect(screen.getAllByText('saved question')).toHaveLength(1);
            expect(screen.queryByTestId('failed-turn')).not.toBeInTheDocument();
        });

        test('retrying does nothing for a failed turn without an idempotency key', async () => {
            await renderChat([{...userTurn('keyless', '', 'failed')}]);
            fireEvent.click(screen.getByTestId('retry-response-button'));
            await waitFor(() => {
                expect(postBodies(global.fetch as jest.Mock, messageUrl())).toHaveLength(0);
            });
        });

        test('edit as new message loads the composer and sending starts a new key', async () => {
            await renderChat([userTurn('needs fixing', KEY_A, 'failed')]);
            fireEvent.click(screen.getByTestId('edit-as-new-button'));
            expect(screen.getByLabelText('Message')).toHaveValue('needs fixing');
            (global.fetch as jest.Mock).mockResolvedValueOnce(
                jsonResponse({message: assistantMessage(10, 'fresh answer'), preferences_changed: false}, 201),
            );
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            await screen.findByText('fresh answer');
            const bodies = postBodies(global.fetch as jest.Mock, messageUrl());
            expect(bodies[0].content).toBe('needs fixing');
            expect(bodies[0].idempotency_key).not.toBe(KEY_A);
        });

        test('double-clicking retry applies at most one outcome (client pending guard)', async () => {
            await renderChat([userTurn('once only', KEY_A, 'failed')]);
            let resolvePost: ((r: Response) => void) | undefined;
            (global.fetch as jest.Mock).mockImplementationOnce(
                () => new Promise<Response>((resolve) => { resolvePost = resolve; }),
            );
            fireEvent.click(screen.getByTestId('retry-response-button'));
            fireEvent.click(screen.getByTestId('retry-response-button'));
            await waitFor(() => {
                expect(postBodies(global.fetch as jest.Mock, messageUrl())).toHaveLength(1);
            });
            resolvePost!(jsonResponse({message: assistantMessage(11, 'single'), preferences_changed: false}, 201));
            await screen.findByText('single');
            expect(postBodies(global.fetch as jest.Mock, messageUrl())).toHaveLength(1);
        });
    });

    describe('durable in-flight markers', () => {
        test('writes the per-turn marker before the POST resolves and clears it on success', async () => {
            await renderChat();
            let resolvePost: ((r: Response) => void) | undefined;
            (global.fetch as jest.Mock).mockImplementationOnce(
                () => new Promise<Response>((resolve) => { resolvePost = resolve; }),
            );
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'held turn'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            const key = await postedKeyAfterSend(global.fetch as jest.Mock);
            const markerKey = inflightKeyFor(42, key);
            await waitFor(() => expect(window.localStorage.getItem(markerKey)).not.toBeNull());
            const marker = JSON.parse(window.localStorage.getItem(markerKey) || '{}');
            expect(marker).toEqual({conversationId: 42, content: 'held turn', key, ts: expect.any(Number)});

            resolvePost!(jsonResponse({message: assistantMessage(5, 'arrived'), preferences_changed: false}, 201));
            await screen.findByText('arrived');
            expect(window.localStorage.getItem(markerKey)).toBeNull();
            // The composer draft is cleared once the turn is sent.
            expect(window.localStorage.getItem('crank:jobsearch:draft:42')).toBeNull();
        });

        test('adopts server state on load when the server knows the in-flight key (late reply included)', async () => {
            window.localStorage.setItem(
                inflightKeyFor(42, KEY_A),
                JSON.stringify({conversationId: 42, content: 'in flight', key: KEY_A, ts: Date.now()}),
            );
            await renderChat([userTurn('in flight', KEY_A, 'completed'), assistantMessage(2, 'late reply')]);
            expect(screen.getByText('late reply')).toBeInTheDocument();
            expect(window.localStorage.getItem(inflightKeyFor(42, KEY_A))).toBeNull();
            // No phantom draft: the server received the turn.
            expect(screen.getByLabelText('Message')).toHaveValue('');
        });

        test('restores the content as an unsent draft when the server never received the key', async () => {
            window.localStorage.setItem(
                inflightKeyFor(42, KEY_A),
                JSON.stringify({conversationId: 42, content: 'never arrived', key: KEY_A, ts: Date.now()}),
            );
            await renderChat([]);
            expect(screen.getByLabelText('Message')).toHaveValue('never arrived');
            // The marker stays durable until an explicit send/discard (issue
            // #458 r2): a scan never silently deletes unsent content.
            expect(window.localStorage.getItem(inflightKeyFor(42, KEY_A))).not.toBeNull();
            expect(window.localStorage.getItem('crank:jobsearch:draft:42')).toBe('never arrived');
        });

        test('ignores markers belonging to a different conversation', async () => {
            window.localStorage.setItem(
                inflightKeyFor(7, KEY_A),
                JSON.stringify({conversationId: 7, content: 'other convo', key: KEY_A, ts: Date.now()}),
            );
            await renderChat([]);
            expect(screen.getByLabelText('Message')).toHaveValue('');
            // The marker belongs to conversation 7 and stays for its resume.
            expect(window.localStorage.getItem(inflightKeyFor(7, KEY_A))).not.toBeNull();
        });

        test('two concurrent turns keep separate markers; resolving one never clears the other', async () => {
            // Adversarial review (issue #458): a single global slot lost one of
            // two concurrent turns' recovery state. Markers are per turn now.
            await renderChat([]);
            let resolvePost: ((r: Response) => void) | undefined;
            (global.fetch as jest.Mock).mockImplementationOnce(
                () => new Promise<Response>((resolve) => { resolvePost = resolve; }),
            );
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'turn a'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            const keyA = await postedKeyAfterSend(global.fetch as jest.Mock);
            await waitFor(() => expect(window.localStorage.getItem(inflightKeyFor(42, keyA))).not.toBeNull());
            // While turn A is in flight, another tab starts turn B in the same
            // conversation: its marker lands next to A's.
            window.localStorage.setItem(
                inflightKeyFor(42, KEY_B),
                JSON.stringify({conversationId: 42, content: 'turn b', key: KEY_B, ts: Date.now()}),
            );
            // Both markers coexist.
            expect(window.localStorage.getItem(inflightKeyFor(42, KEY_B))).not.toBeNull();

            resolvePost!(jsonResponse({message: assistantMessage(6, 'a done'), preferences_changed: false}, 201));
            await screen.findByText('a done');
            // Resolving turn A clears only its own marker; turn B survives.
            expect(window.localStorage.getItem(inflightKeyFor(42, keyA))).toBeNull();
            expect(window.localStorage.getItem(inflightKeyFor(42, KEY_B))).not.toBeNull();
        });

        test('prunes corrupt and aged markers on load without touching valid ones', async () => {
            const otherConvKey = inflightKeyFor(7, KEY_B);
            window.localStorage.setItem(
                inflightKeyFor(42, 'corrupt-not-json'),
                '{not json',
            );
            window.localStorage.setItem(
                inflightKeyFor(42, 'no-conversation-id'),
                JSON.stringify({content: 'shape mismatch'}),
            );
            const aged = Date.now() - (25 * 60 * 60 * 1000);
            window.localStorage.setItem(
                inflightKeyFor(42, KEY_A),
                JSON.stringify({conversationId: 42, content: 'stale', key: KEY_A, ts: aged}),
            );
            window.localStorage.setItem(
                otherConvKey,
                JSON.stringify({conversationId: 7, content: 'fine', key: KEY_B, ts: Date.now()}),
            );
            await renderChat([]);
            // Corrupt, shape-mismatched, and day-old markers are pruned.
            expect(window.localStorage.getItem(inflightKeyFor(42, 'corrupt-not-json'))).toBeNull();
            expect(window.localStorage.getItem(inflightKeyFor(42, 'no-conversation-id'))).toBeNull();
            expect(window.localStorage.getItem(inflightKeyFor(42, KEY_A))).toBeNull();
            // A valid other-conversation marker survives untouched.
            expect(window.localStorage.getItem(otherConvKey)).not.toBeNull();
            // Nothing restorable was restored as a draft.
            expect(screen.getByLabelText('Message')).toHaveValue('');
        });

        test('a marker after a failed (typed) send still reconciles against the server on reload', async () => {
            const first = await renderChatAs([]);
            (global.fetch as jest.Mock).mockResolvedValueOnce(
                jsonResponse({error: {type: 'assistant_unavailable', message: 'down'}}, 503),
            );
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'retry me'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            await screen.findByRole('alert');
            // The turn shows failed in place and the marker survives for reload
            // reconciliation (the server has the user message).
            expect(screen.getByTestId('failed-turn')).toBeInTheDocument();
            const key = lastPostedKey(global.fetch as jest.Mock);
            expect(window.localStorage.getItem(inflightKeyFor(42, key))).not.toBeNull();
            first.unmount();

            // Reload: server has the failed turn; adopt it and drop the marker.
            (global.fetch as jest.Mock).mockResolvedValueOnce(
                jsonResponse(emptyConversation(42, [userTurn('retry me', key, 'failed')])),
            );
            const instance = await renderChatAs([userTurn('retry me', key, 'failed')]);
            expect(screen.getByTestId('failed-turn')).toBeInTheDocument();
            expect(window.localStorage.getItem(inflightKeyFor(42, key))).toBeNull();
            instance.unmount();
        });
    });

    describe('multi-marker reconciliation (issue #458 r2)', () => {
        test('two unsent markers are both preserved; only the newest surfaces', async () => {
            // Round-2 review data-loss edge: eager clearing kept only the newest
            // unsent marker and silently deleted the older one. Both must survive
            // the scan — never silently delete unsent content.
            window.localStorage.setItem(
                inflightKeyFor(42, KEY_A),
                JSON.stringify({conversationId: 42, content: 'older unsent', key: KEY_A, ts: Date.now() - 5000}),
            );
            window.localStorage.setItem(
                inflightKeyFor(42, KEY_B),
                JSON.stringify({conversationId: 42, content: 'newer unsent', key: KEY_B, ts: Date.now()}),
            );
            await renderChat([]);
            // The newest unsent turn surfaces as the composer draft...
            expect(screen.getByLabelText('Message')).toHaveValue('newer unsent');
            expect(window.localStorage.getItem('crank:jobsearch:draft:42')).toBe('newer unsent');
            // ...while BOTH markers stay durable in storage.
            expect(window.localStorage.getItem(inflightKeyFor(42, KEY_A))).not.toBeNull();
            expect(window.localStorage.getItem(inflightKeyFor(42, KEY_B))).not.toBeNull();
        });

        test('one confirmed + one unsent marker: only the unsent one is kept', async () => {
            window.localStorage.setItem(
                inflightKeyFor(42, KEY_A),
                JSON.stringify({conversationId: 42, content: 'confirmed unsent', key: KEY_A, ts: Date.now() - 5000}),
            );
            window.localStorage.setItem(
                inflightKeyFor(42, KEY_B),
                JSON.stringify({conversationId: 42, content: 'still unsent', key: KEY_B, ts: Date.now()}),
            );
            await renderChat([userTurn('confirmed unsent', KEY_A, 'completed')]);
            // The server-confirmed marker is resolved...
            expect(window.localStorage.getItem(inflightKeyFor(42, KEY_A))).toBeNull();
            // ...the unsent one stays recoverable and surfaces as the draft.
            expect(window.localStorage.getItem(inflightKeyFor(42, KEY_B))).not.toBeNull();
            expect(screen.getByLabelText('Message')).toHaveValue('still unsent');
        });

        test('explicit send resolves only the surfaced marker; the older unsent one survives', async () => {
            window.localStorage.setItem(
                inflightKeyFor(42, KEY_A),
                JSON.stringify({conversationId: 42, content: 'older unsent', key: KEY_A, ts: Date.now() - 5000}),
            );
            window.localStorage.setItem(
                inflightKeyFor(42, KEY_B),
                JSON.stringify({conversationId: 42, content: 'newer unsent', key: KEY_B, ts: Date.now()}),
            );
            await renderChat([]);
            (global.fetch as jest.Mock).mockResolvedValueOnce(
                jsonResponse({message: assistantMessage(5, 'sent it'), preferences_changed: false}, 201),
            );
            // Sending the surfaced draft is the explicit resolution of that
            // unsent turn — and only that one.
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            await screen.findByText('sent it');
            expect(window.localStorage.getItem(inflightKeyFor(42, KEY_B))).toBeNull();
            // The older unsent turn stays recoverable for its conversation view.
            expect(window.localStorage.getItem(inflightKeyFor(42, KEY_A))).not.toBeNull();
            expect(window.localStorage.getItem('crank:jobsearch:draft:42')).toBeNull();
        });

        test('explicit discard (emptying the composer) resolves only the surfaced marker', async () => {
            window.localStorage.setItem(
                inflightKeyFor(42, KEY_A),
                JSON.stringify({conversationId: 42, content: 'older unsent', key: KEY_A, ts: Date.now() - 5000}),
            );
            window.localStorage.setItem(
                inflightKeyFor(42, KEY_B),
                JSON.stringify({conversationId: 42, content: 'newer unsent', key: KEY_B, ts: Date.now()}),
            );
            await renderChat([]);
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: ''}});
            expect(window.localStorage.getItem(inflightKeyFor(42, KEY_B))).toBeNull();
            expect(window.localStorage.getItem(inflightKeyFor(42, KEY_A))).not.toBeNull();
            expect(window.localStorage.getItem('crank:jobsearch:draft:42')).toBeNull();
        });

        test('the older unsent marker surfaces on the next load after the newer one was sent', async () => {
            window.localStorage.setItem(
                inflightKeyFor(42, KEY_A),
                JSON.stringify({conversationId: 42, content: 'older unsent', key: KEY_A, ts: Date.now() - 5000}),
            );
            window.localStorage.setItem(
                inflightKeyFor(42, KEY_B),
                JSON.stringify({conversationId: 42, content: 'newer unsent', key: KEY_B, ts: Date.now()}),
            );
            const first = await renderChatAs([]);
            expect(screen.getByLabelText('Message')).toHaveValue('newer unsent');
            (global.fetch as jest.Mock).mockResolvedValueOnce(
                jsonResponse({message: assistantMessage(5, 'sent it'), preferences_changed: false}, 201),
            );
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            await screen.findByText('sent it');
            expect(window.localStorage.getItem(inflightKeyFor(42, KEY_B))).toBeNull();
            first.unmount();

            // Next load: the server never received the older turn either, so it
            // is restored on its conversation view (one at a time, newest first).
            const second = await renderChatAs([]);
            expect(screen.getByLabelText('Message')).toHaveValue('older unsent');
            expect(window.localStorage.getItem(inflightKeyFor(42, KEY_A))).not.toBeNull();
            second.unmount();
        });

        test('a composer draft edited after the failed send wins over the marker; the marker stays recoverable', async () => {
            window.localStorage.setItem(
                inflightKeyFor(42, KEY_B),
                JSON.stringify({conversationId: 42, content: 'never arrived', key: KEY_B, ts: Date.now()}),
            );
            const first = await renderChatAs([]);
            expect(screen.getByLabelText('Message')).toHaveValue('never arrived');
            // The user edits the restored text after the failure.
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'edited after the failure'}});
            first.unmount();

            // Reload: the newer draft wins — surfacing never clobbers the user's
            // latest typing — and the marker is still recoverable in storage.
            const second = await renderChatAs([]);
            expect(screen.getByLabelText('Message')).toHaveValue('edited after the failure');
            expect(window.localStorage.getItem(inflightKeyFor(42, KEY_B))).not.toBeNull();
            second.unmount();
        });
    });

    describe('composer draft persistence', () => {
        test('typing persists a per-conversation draft; loading restores it without clobbering', async () => {
            const first = await renderChatAs([]);
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'unfinished thought'}});
            expect(window.localStorage.getItem('crank:jobsearch:draft:42')).toBe('unfinished thought');
            first.unmount();

            // The next load restores the persisted draft (reload survival).
            const second = await renderChatAs([]);
            const box = screen.getByLabelText('Message') as HTMLTextAreaElement;
            expect(box).toHaveValue('unfinished thought');
            // Clearing the composer removes the draft.
            fireEvent.change(box, {target: {value: ''}});
            expect(window.localStorage.getItem('crank:jobsearch:draft:42')).toBeNull();
            second.unmount();

            // A new load restores the draft only when present.
            window.localStorage.setItem('crank:jobsearch:draft:42', 'restored draft');
            window.localStorage.setItem(
                inflightKeyFor(42, KEY_A),
                JSON.stringify({conversationId: 42, content: 'never arrived', key: KEY_A, ts: Date.now()}),
            );
            const third = await renderChatAs([]);
            // The unreceived in-flight content wins over the stale draft.
            expect(screen.getByLabelText('Message')).toHaveValue('never arrived');
            third.unmount();
        });

        test('a conversation restored via auto-create (createOnMount) also reconciles its marker', async () => {
            window.localStorage.setItem(
                inflightKeyFor(7, KEY_A),
                JSON.stringify({conversationId: 7, content: 'ghost turn', key: KEY_A, ts: Date.now()}),
            );
            const mock = global.fetch as jest.Mock;
            mock.mockResolvedValueOnce(jsonResponse({}, 404));
            // Auto-created conversation happens to be id 7 with no trace of the key.
            mock.mockResolvedValueOnce(jsonResponse(emptyConversation(7), 201));
            render(<JobSearchChat createOnMount={true}/>);
            await screen.findByLabelText('Message');
            await waitFor(() => expect(screen.getByLabelText('Message')).toBeEnabled());
            expect(screen.getByLabelText('Message')).toHaveValue('ghost turn');
            // The unsent turn stays recoverable in storage (issue #458 r2);
            // only an explicit send/discard resolves it.
            expect(window.localStorage.getItem(inflightKeyFor(7, KEY_A))).not.toBeNull();
        });
    });

    describe('turn_in_progress (409) reconciliation', () => {
        test('surfaces the still-working status and adopts the server state', async () => {
            await renderChat();
            const mock = global.fetch as jest.Mock;
            mock.mockResolvedValueOnce(
                jsonResponse({error: {type: 'turn_in_progress', message: 'Still generating.'}}, 409),
            );
            // The follow-up reconcile GET returns the turn completed — the
            // server holds the POSTED turn (turn_in_progress means exactly
            // that), so the mocked history echoes the posted key.
            mock.mockImplementationOnce(async () => jsonResponse(
                emptyConversation(42, [
                    userTurn('concurrent', lastPostedKey(mock), 'completed'),
                    assistantMessage(3, 'finished elsewhere'),
                ]),
            ));
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'concurrent'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            const alert = await screen.findByRole('alert');
            expect(alert).toHaveAttribute('data-error-type', 'turn_in_progress');
            expect(alert).toHaveTextContent('Still generating.');
            // Reconciled: the late reply shows and the marker is cleared.
            await screen.findByText('finished elsewhere');
            const key = lastPostedKey(mock);
            expect(window.localStorage.getItem(inflightKeyFor(42, key))).toBeNull();
            expect(screen.getByLabelText('Message')).toHaveValue('');
        });

        test('a 409 against a deleted conversation drops the marker instead of resurrecting it', async () => {
            await renderChat();
            const mock = global.fetch as jest.Mock;
            mock.mockResolvedValueOnce(
                jsonResponse({error: {type: 'turn_in_progress', message: 'Still generating.'}}, 409),
            );
            mock.mockResolvedValueOnce(jsonResponse({detail: 'gone'}, 404));
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'doomed'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            await screen.findByRole('alert');
            const key = lastPostedKey(mock);
            expect(window.localStorage.getItem(inflightKeyFor(42, key))).toBeNull();
            // History unchanged (no reconcile payload adopted).
            expect(screen.queryByText('finished elsewhere')).not.toBeInTheDocument();
        });

        test('a failing reconcile GET is non-fatal and keeps the marker for the next load', async () => {
            await renderChat();
            const mock = global.fetch as jest.Mock;
            mock.mockResolvedValueOnce(
                jsonResponse({error: {type: 'turn_in_progress', message: 'Still generating.'}}, 409),
            );
            mock.mockRejectedValueOnce(new Error('network down'));
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'flaky'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            await screen.findByRole('alert');
            const key = lastPostedKey(mock);
            expect(window.localStorage.getItem(inflightKeyFor(42, key))).not.toBeNull();
        });
    });

    describe('stop waiting (honest cancel semantics)', () => {
        test('stop aborts the wait, asks the server, and keeps the marker when the check fails', async () => {
            await renderChat();
            const mock = global.fetch as jest.Mock;
            mock.mockImplementationOnce(
                (_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
                    init.signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
                }),
            );
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'slow turn'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            const stop = await screen.findByTestId('stop-button');
            expect(screen.getByLabelText('Message history')).toHaveAttribute('aria-busy', 'true');
            fireEvent.click(stop);
            await screen.findByText(/stopped waiting/i);
            expect(screen.getByLabelText('Message history')).toHaveAttribute('aria-busy', 'false');
            expect(screen.getByTestId('retry-button')).toBeInTheDocument();
            // The reconcile check also failed (no queued response), so the
            // marker stands for load-time reconciliation.
            const key = lastPostedKey(mock);
            expect(window.localStorage.getItem(inflightKeyFor(42, key))).not.toBeNull();
        });

        test('stop with a pending server turn shows the honest not-arrived panel with a check action', async () => {
            await renderChat();
            const mock = global.fetch as jest.Mock;
            mock.mockImplementationOnce(
                (_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
                    init.signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
                }),
            );
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'slow turn'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            // Capture the POST's key (issued after the advisory status check),
            // then queue the reconcile GET showing the turn persisted and
            // still pending.
            const key = await postedKeyAfterSend(mock);
            mock.mockResolvedValueOnce(
                jsonResponse(emptyConversation(42, [userTurn('slow turn', key, 'pending')])),
            );
            fireEvent.click(await screen.findByTestId('stop-button'));
            await screen.findByText(/stopped waiting/i);
            // The server owns the turn: the honest pending panel replaces
            // the optimistic bubble, and a follow-up check adopts the reply.
            await screen.findByTestId('pending-turn');
            mock.mockResolvedValueOnce(
                jsonResponse(emptyConversation(42, [
                    userTurn('slow turn', key, 'completed'),
                    assistantMessage(9, 'arrived after stop'),
                ])),
            );
            fireEvent.click(screen.getByTestId('check-response-button'));
            await screen.findByText('arrived after stop');
        });

        test('a network-level failure is uncertain: the turn stays with a check action and the marker', async () => {
            await renderChat();
            const mock = global.fetch as jest.Mock;
            mock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'unstable'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            const alert = await screen.findByText(/failed to fetch/i);
            expect(alert).toBeInTheDocument();
            // Whether the server received the request is unknown: the turn
            // stays visible with the honest "not arrived yet" panel — never
            // a false "your message is saved" claim — and the marker stands.
            expect(screen.getByText('unstable')).toBeInTheDocument();
            expect(screen.getByTestId('pending-turn')).toBeInTheDocument();
            const key = lastPostedKey(mock);
            expect(window.localStorage.getItem(inflightKeyFor(42, key))).not.toBeNull();
        });

        test('stop before the server received the turn restores it as a draft', async () => {
            await renderChat([]);
            const mock = global.fetch as jest.Mock;
            mock.mockImplementationOnce(
                (_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
                    init.signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
                }),
            );
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'never sent'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            const key = await postedKeyAfterSend(mock);
            // The reconcile GET succeeds and shows no trace of the key.
            mock.mockResolvedValueOnce(jsonResponse(emptyConversation(42, [])));
            fireEvent.click(await screen.findByTestId('stop-button'));
            // Honest outcome: stopped before delivery, kept as a draft. The
            // marker stays durable (r3): only an explicit send/discard or a
            // present confirmation clears it now.
            await screen.findByText(/stopped before the message was sent/i);
            expect(screen.getByLabelText('Message')).toHaveValue('never sent');
            expect(window.localStorage.getItem('crank:jobsearch:draft:42')).toBe('never sent');
            expect(window.localStorage.getItem(inflightKeyFor(42, key))).not.toBeNull();
            // Explicitly sending the surfaced draft resolves the marker.
            mock.mockResolvedValueOnce(
                jsonResponse({message: assistantMessage(2, 'delivered now'), preferences_changed: false}, 201),
            );
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            await screen.findByText('delivered now');
            expect(window.localStorage.getItem(inflightKeyFor(42, key))).toBeNull();
        });

        test('stop against a conversation deleted elsewhere reports it honestly', async () => {
            await renderChat([]);
            const mock = global.fetch as jest.Mock;
            mock.mockImplementationOnce(
                (_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
                    init.signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
                }),
            );
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'doomed'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            const key = await postedKeyAfterSend(mock);
            mock.mockResolvedValueOnce(jsonResponse({detail: 'gone'}, 404));
            fireEvent.click(await screen.findByTestId('stop-button'));
            await screen.findByText(/this conversation is no longer available/i);
            expect(window.localStorage.getItem(inflightKeyFor(42, key))).toBeNull();
        });

        test('no stop button while idle', async () => {
            await renderChat();
            expect(screen.queryByTestId('stop-button')).not.toBeInTheDocument();
        });
    });

    describe('reset / delete clear durable state', () => {
        test('reset clears the in-flight markers and the conversation draft', async () => {
            await renderChat([userTurn('before reset', KEY_A, 'completed')]);
            window.localStorage.setItem(
                inflightKeyFor(42, KEY_A),
                JSON.stringify({conversationId: 42, content: 'x', key: KEY_A, ts: Date.now()}),
            );
            window.localStorage.setItem(
                inflightKeyFor(42, KEY_B),
                JSON.stringify({conversationId: 42, content: 'y', key: KEY_B, ts: Date.now()}),
            );
            window.localStorage.setItem(
                inflightKeyFor(7, '11111111-1111-4111-8111-111111111111'),
                JSON.stringify({
                    conversationId: 7,
                    content: 'other conversation',
                    key: '11111111-1111-4111-8111-111111111111',
                    ts: Date.now(),
                }),
            );
            window.localStorage.setItem('crank:jobsearch:draft:42', 'pending text');
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(43), 201));
            startNewConversation();
            await waitFor(() => expect(screen.getByTestId('empty-history')).toBeInTheDocument());
            // Every marker of THIS conversation is cleared...
            expect(window.localStorage.getItem(inflightKeyFor(42, KEY_A))).toBeNull();
            expect(window.localStorage.getItem(inflightKeyFor(42, KEY_B))).toBeNull();
            // ...but another conversation's marker survives (issue #458
            // adversarial review: per-turn markers cannot clobber each other).
            expect(
                window.localStorage.getItem(inflightKeyFor(7, '11111111-1111-4111-8111-111111111111'))
            ).not.toBeNull();
            expect(window.localStorage.getItem('crank:jobsearch:draft:42')).toBeNull();
        });

        test('delete clears the in-flight markers and the conversation draft', async () => {
            await renderChat([userTurn('before delete', KEY_A, 'completed')]);
            window.localStorage.setItem(
                inflightKeyFor(42, KEY_A),
                JSON.stringify({conversationId: 42, content: 'x', key: KEY_A, ts: Date.now()}),
            );
            window.localStorage.setItem('crank:jobsearch:draft:42', 'pending text');
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({deleted: true}));
            deleteConversation();
            await waitFor(() => expect(screen.getByTestId('empty-history')).toBeInTheDocument());
            expect(window.localStorage.getItem(inflightKeyFor(42, KEY_A))).toBeNull();
            expect(window.localStorage.getItem('crank:jobsearch:draft:42')).toBeNull();
        });
    });

    describe('pre-persistence failures keep a durable unsent draft (issue #458 r4)', () => {
        test.each([
            ['rate_limited', 429, 'Too many messages. Try again shortly.'],
            ['invalid_message', 400, 'Message content is required.'],
            ['not_found', 404, 'Conversation not found or not owned by this user.'],
        ])('%s keeps the per-turn marker until explicit resolution', async (type, status, message) => {
            await renderChat([]);
            const mock = global.fetch as jest.Mock;
            mock.mockResolvedValueOnce(
                jsonResponse({error: {type, message}}, status),
            );
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'never persisted'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            // The typed alert speaks the server's message...
            const alert = await screen.findByRole('alert');
            expect(alert).toHaveTextContent(message);
            // ...but the question is NOT presented as a saved failed turn,
            // and no "your message is saved" copy appears anywhere.
            expect(screen.queryByTestId('failed-turn')).not.toBeInTheDocument();
            expect(screen.queryByText(/your message is saved/i)).not.toBeInTheDocument();
            // The content surfaces as an unsent draft.
            expect(screen.getByLabelText('Message')).toHaveValue('never persisted');
            expect(window.localStorage.getItem('crank:jobsearch:draft:42')).toBe('never persisted');
            // The per-turn marker stays durable: a definitive confirmed-absent
            // response never deletes unsent content (issue #458 r4). Only a
            // server-present confirmation, an explicit send/discard, or a gone
            // conversation clears it.
            const key = lastPostedKey(mock);
            expect(window.localStorage.getItem(inflightKeyFor(42, key))).not.toBeNull();
        });

        test('the surfaced pre-persistence draft resolves only on explicit send or discard', async () => {
            const type = 'rate_limited';
            const status = 429;
            const message = 'Too many messages. Try again shortly.';
            await renderChat([]);
            const mock = global.fetch as jest.Mock;
            mock.mockResolvedValueOnce(
                jsonResponse({error: {type, message}}, status),
            );
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'kept turn'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            await screen.findByRole('alert');
            const key = lastPostedKey(mock);
            // Explicit discard (emptying the composer) is the only way the
            // surfaced marker goes away — a scan or a later reconciliation
            // never deletes it silently.
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: ''}});
            expect(window.localStorage.getItem(inflightKeyFor(42, key))).toBeNull();
            expect(window.localStorage.getItem('crank:jobsearch:draft:42')).toBeNull();

            // And an explicit send of a surfaced draft resolves it too.
            mock.mockResolvedValueOnce(
                jsonResponse({error: {type, message}}, status),
            );
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'kept again'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            await screen.findAllByRole('alert');
            const key2 = lastPostedKey(mock);
            expect(key2).not.toBe(key);
            expect(window.localStorage.getItem(inflightKeyFor(42, key2))).not.toBeNull();
            mock.mockResolvedValueOnce(
                jsonResponse({message: assistantMessage(5, 'sent it'), preferences_changed: false}, 201),
            );
            // Send is off for the whole send (issue #588): press it once the failed send has ended.
            await waitFor(() => expect(screen.getByRole('button', {name: 'Send message'})).toBeEnabled());
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            await screen.findByText('sent it');
            expect(window.localStorage.getItem(inflightKeyFor(42, key2))).toBeNull();
        });

        test('two concurrent definitive-absent responses keep both markers; the resolving tab surfaces newest-wins', async () => {
            // Round-4 review data-loss edge: two tabs each receiving a
            // definitive pre-persistence response must not collapse both
            // unsent turns into the single shared draft slot. Each tab keeps
            // its own per-turn marker; nothing is deleted on confirmation.
            await renderChat([]);
            let resolvePost: ((r: Response) => void) | undefined;
            (global.fetch as jest.Mock).mockImplementationOnce(
                () => new Promise<Response>((resolve) => { resolvePost = resolve; }),
            );
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'turn a'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            const keyA = await postedKeyAfterSend(global.fetch as jest.Mock);
            await waitFor(() => expect(window.localStorage.getItem(inflightKeyFor(42, keyA))).not.toBeNull());
            // While turn A is in flight, another tab starts turn B: its
            // marker lands next to A's.
            window.localStorage.setItem(
                inflightKeyFor(42, KEY_B),
                JSON.stringify({conversationId: 42, content: 'turn b', key: KEY_B, ts: Date.now()}),
            );

            // This tab's request comes back with a definitive pre-persistence
            // failure: the turn was never stored, but nothing may be deleted.
            resolvePost!(jsonResponse(
                {error: {type: 'rate_limited', message: 'Too many messages. Try again shortly.'}}, 429,
            ));
            const alert = await screen.findByRole('alert');
            expect(alert).toHaveTextContent(/too many messages/i);
            // Both markers coexist: the confirmed-absent turn stays durable
            // and the other tab's in-flight marker is untouched.
            expect(window.localStorage.getItem(inflightKeyFor(42, keyA))).not.toBeNull();
            expect(window.localStorage.getItem(inflightKeyFor(42, KEY_B))).not.toBeNull();
            // The confirmed-absent turn surfaces as the draft, newest-wins.
            expect(screen.getByLabelText('Message')).toHaveValue('turn a');
            expect(window.localStorage.getItem('crank:jobsearch:draft:42')).toBe('turn a');
        });
    });

    describe('retry cap (adversarial review: bounded, honest retries)', () => {
        test('a server-loaded exhausted turn disables Retry and points to Edit', async () => {
            await renderChat([userTurn('gave up retrying', KEY_A, 'failed', 1, false)]);
            expect(screen.getByTestId('failed-turn')).toHaveTextContent(/after several retries/i);
            const retryBtn = screen.getByTestId('retry-response-button');
            expect(retryBtn).toBeDisabled();
            expect(retryBtn).toHaveTextContent(/retry limit reached/i);
            expect(screen.getByTestId('edit-as-new-button')).toBeEnabled();
        });

        test('clicking the exhausted turn retry control sends nothing', async () => {
            await renderChat([userTurn('gave up retrying', KEY_A, 'failed', 1, false)]);
            fireEvent.click(screen.getByTestId('retry-response-button'));
            await waitFor(() => {
                expect(postBodies(global.fetch as jest.Mock, messageUrl())).toHaveLength(0);
            });
        });

        test('a retry_limit_reached response reconciles to the exhausted state and documents the cap', async () => {
            await renderChat([]);
            const mock = global.fetch as jest.Mock;
            mock.mockResolvedValueOnce(
                jsonResponse({error: {type: 'assistant_unavailable', message: 'down'}}, 503),
            );
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'poisoned'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            await screen.findByTestId('failed-turn');
            const key = lastPostedKey(mock);
            // Retry hits the server-side cap.
            mock.mockResolvedValueOnce(
                jsonResponse({
                    error: {
                        type: 'retry_limit_reached',
                        message: "This response couldn't be delivered after 5 attempts. Please edit the message and send it again as a new message.",
                    },
                }, 429),
            );
            // The reconcile GET returns the turn failed and exhausted.
            mock.mockResolvedValueOnce(
                jsonResponse(emptyConversation(42, [userTurn('poisoned', key, 'failed', 1, false)])),
            );
            fireEvent.click(screen.getByTestId('retry-response-button'));
            const retryBtn = await screen.findByRole('button', {name: 'Retry limit reached'});
            expect(retryBtn).toBeDisabled();
            expect(screen.getByTestId('failed-turn')).toHaveTextContent(/after several retries/i);
            // The cap is documented in the surfaced server copy.
            expect(await screen.findByRole('alert')).toHaveTextContent(/after 5 attempts/i);
        });
    });

    describe('retry ordering (adversarial review: stable transcript)', () => {
        test('a successful retry inserts its reply after the original turn, never at the end', async () => {
            // Server history: turn 1 failed; a newer turn 2 completed after it.
            await renderChat([
                userTurn('first question', KEY_A, 'failed', 1),
                userTurn('second question', KEY_B, 'completed', 2),
                assistantMessage(3, 'second answer'),
            ]);
            (global.fetch as jest.Mock).mockResolvedValueOnce(
                jsonResponse({message: assistantMessage(4, 'first answer'), preferences_changed: false}, 201),
            );
            fireEvent.click(screen.getByTestId('retry-response-button'));
            await screen.findByText('first answer');
            // The reply lands immediately after its original question — the
            // order stays user1, assistant1, user2, assistant2 on screen and,
            // because the server pins replies the same way, after reload too.
            const bubbles = Array.from(
                screen.getByLabelText('Message history').querySelectorAll('.chat-bubble'),
            ).map((el) => el.textContent || '');
            expect(bubbles).toEqual([
                expect.stringContaining('first question'),
                expect.stringContaining('first answer'),
                expect.stringContaining('second question'),
                expect.stringContaining('second answer'),
            ]);
        });
    });

    describe('reset / delete guarded mid-flight (adversarial review)', () => {
        test('reset and delete are disabled while a turn is in flight', async () => {
            await renderChat();
            (global.fetch as jest.Mock).mockImplementationOnce(
                () => new Promise<Response>(() => {}),
            );
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'in flight'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            await screen.findByTestId('stop-button');
            openMore();
            expect(screen.getByTestId('conversation-new')).toBeDisabled();
            expect(screen.getByTestId('conversation-delete')).toBeDisabled();
        });
    });

    describe('uncertain failures reconcile against the server (adversarial review)', () => {
        test('a network failure the server never received is restored as a draft', async () => {
            await renderChat([]);
            const mock = global.fetch as jest.Mock;
            const settlePost = holdNextFetch(mock);
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'maybe lost'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            const key = await postedKeyAfterSend(mock);
            // The reconcile GET succeeds and shows no trace of the key.
            mock.mockResolvedValueOnce(jsonResponse(emptyConversation(42, [])));
            settlePost(new TypeError('Failed to fetch'));
            // The turn is restored as a draft; nothing pretends it was sent.
            await screen.findByText(/kept as a draft/i);
            expect(screen.getByLabelText('Message')).toHaveValue('maybe lost');
            expect(screen.queryByTestId('failed-turn')).not.toBeInTheDocument();
            expect(screen.queryByTestId('pending-turn')).not.toBeInTheDocument();
            expect(window.localStorage.getItem('crank:jobsearch:draft:42')).toBe('maybe lost');
            // Durable contract (r3): the marker stands until the user
            // explicitly sends or discards the surfaced draft.
            expect(window.localStorage.getItem(inflightKeyFor(42, key))).not.toBeNull();
            // Emptying the composer is an explicit discard: the surfaced
            // marker is resolved for good.
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: ''}});
            await waitFor(() => expect(window.localStorage.getItem(inflightKeyFor(42, key))).toBeNull());
        });

        test('a network failure the server did receive adopts the server state', async () => {
            await renderChat([]);
            const mock = global.fetch as jest.Mock;
            const settlePost = holdNextFetch(mock);
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'arrived anyway'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            const key = await postedKeyAfterSend(mock);
            // The reconcile GET shows the turn failed server-side.
            mock.mockResolvedValueOnce(
                jsonResponse(emptyConversation(42, [userTurn('arrived anyway', key, 'failed')])),
            );
            settlePost(new TypeError('Failed to fetch'));
            // The server state wins: the turn renders as failed (saved), not
            // as a draft.
            await screen.findByTestId('failed-turn');
            expect(screen.getByTestId('failed-turn')).toHaveTextContent(/your message is saved/i);
            expect(screen.getByLabelText('Message')).toHaveValue('');
            expect(window.localStorage.getItem(inflightKeyFor(42, key))).toBeNull();
        });

        test('a non-JSON error reconciles to an unsent draft when the server never received it', async () => {
            await renderChat([]);
            const mock = global.fetch as jest.Mock;
            const settlePost = holdNextFetch(mock);
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'uncertain text'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            const key = await postedKeyAfterSend(mock);
            mock.mockResolvedValueOnce(jsonResponse(emptyConversation(42, [])));
            settlePost(new Response('plain text error', {status: 500}));
            await screen.findByText(/kept as a draft/i);
            expect(screen.getByLabelText('Message')).toHaveValue('uncertain text');
            expect(window.localStorage.getItem('crank:jobsearch:draft:42')).toBe('uncertain text');
            // Durable contract (r3): the marker stands; only an explicit
            // send/discard or a present confirmation clears it.
            expect(window.localStorage.getItem(inflightKeyFor(42, key))).not.toBeNull();
        });

        test('two tabs confirmed absent keep both unsent markers; the newest surfaces', async () => {
            await renderChat([]);
            const mock = global.fetch as jest.Mock;
            const settlePost = holdNextFetch(mock);
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'from this tab'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            const key = await postedKeyAfterSend(mock);
            // The other tab sends its own turn while this one is waiting.
            const otherKey = '22222222-2222-4222-8222-222222222222';
            window.localStorage.setItem(
                inflightKeyFor(42, otherKey),
                JSON.stringify({conversationId: 42, content: 'from the other tab', key: otherKey, ts: Date.now()}),
            );
            // This tab's reconcile GET shows the server never received it.
            mock.mockResolvedValueOnce(jsonResponse(emptyConversation(42, [])));
            settlePost(new TypeError('Failed to fetch'));
            await screen.findByText(/kept as a draft/i);
            // Both unsent markers survive: this tab's absent reconciliation
            // no longer deletes its own marker nor destroys the other tab's
            // recovery state through the single shared draft slot.
            expect(window.localStorage.getItem(inflightKeyFor(42, key))).not.toBeNull();
            expect(window.localStorage.getItem(inflightKeyFor(42, otherKey))).not.toBeNull();
            // The newest unsent content is the one surfaced in the composer.
            expect(screen.getByLabelText('Message')).toHaveValue('from this tab');
            expect(window.localStorage.getItem('crank:jobsearch:draft:42')).toBe('from this tab');
        });

        test('a later check that confirms absence keeps the marker and surfaces the draft', async () => {
            await renderChat([]);
            const mock = global.fetch as jest.Mock;
            // The send and the immediate reconcile both fail to reach the
            // server: the turn stays pending with a Check action.
            mock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
            mock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'check me'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            const key = await postedKeyAfterSend(mock);
            await screen.findByTestId('pending-turn');
            // The check now reaches the server and it never received the turn.
            mock.mockResolvedValueOnce(jsonResponse(emptyConversation(42, [])));
            fireEvent.click(screen.getByTestId('check-response-button'));
            await screen.findByText(/may not have been sent/i);
            // The kept marker surfaces in the composer; the optimistic
            // pending bubble stops posing as in-flight.
            expect(screen.queryByTestId('pending-turn')).not.toBeInTheDocument();
            expect(screen.getByLabelText('Message')).toHaveValue('check me');
            expect(window.localStorage.getItem('crank:jobsearch:draft:42')).toBe('check me');
            expect(window.localStorage.getItem(inflightKeyFor(42, key))).not.toBeNull();
        });

        test('a non-JSON error against a conversation deleted elsewhere reports it honestly', async () => {
            await renderChat([]);
            const mock = global.fetch as jest.Mock;
            const settlePost = holdNextFetch(mock);
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'gateway doomed'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            const key = await postedKeyAfterSend(mock);
            mock.mockResolvedValueOnce(jsonResponse({detail: 'gone'}, 404));
            settlePost(new Response('plain text error', {status: 502}));
            await screen.findByText(/this conversation is no longer available/i);
            expect(window.localStorage.getItem(inflightKeyFor(42, key))).toBeNull();
        });

        test('a network failure against a conversation deleted elsewhere reports it honestly', async () => {
            await renderChat([]);
            const mock = global.fetch as jest.Mock;
            const settlePost = holdNextFetch(mock);
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'doomed'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            const key = await postedKeyAfterSend(mock);
            mock.mockResolvedValueOnce(jsonResponse({detail: 'gone'}, 404));
            settlePost(new TypeError('Failed to fetch'));
            await screen.findByText(/this conversation is no longer available/i);
            expect(window.localStorage.getItem(inflightKeyFor(42, key))).toBeNull();
        });
    });

    describe('localStorage failure tolerance', () => {
        // jsdom's localStorage is not spyable; swap the window property.
        function breakStorage(method: 'getItem' | 'setItem' | 'removeItem') {
            const original = window.localStorage;
            const failing = {
                getItem: original.getItem.bind(original),
                setItem: original.setItem.bind(original),
                removeItem: original.removeItem.bind(original),
                clear: original.clear.bind(original),
                key: original.key.bind(original),
                get length() { return original.length; },
                [method]: () => { throw new Error('storage unavailable'); },
            };
            Object.defineProperty(window, 'localStorage', {value: failing, configurable: true});
            return () => {
                Object.defineProperty(window, 'localStorage', {value: original, configurable: true});
            };
        }

        test('turns still send when localStorage writes fail', async () => {
            const restoreSet = breakStorage('setItem');
            const restoreRemove = breakStorage('removeItem');
            try {
                await renderChatAs([]);
                (global.fetch as jest.Mock).mockResolvedValueOnce(
                    jsonResponse({message: assistantMessage(6, 'works anyway'), preferences_changed: false}, 201),
                );
                fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'no storage'}});
                fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
                await screen.findByText('works anyway');
            } finally {
                // Undo in reverse (LIFO) order: each breakStorage() snapshots
                // whatever window.localStorage currently is, so undoing
                // restoreSet before restoreRemove would re-clobber the real
                // storage with the still-broken intermediate object and leak
                // a permanently broken localStorage into every later test.
                restoreRemove();
                restoreSet();
            }
        });

        test('loading still works when localStorage reads fail', async () => {
            const restoreGet = breakStorage('getItem');
            try {
                (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(42)));
                render(<JobSearchChat/>);
                await screen.findByLabelText('Message');
                await waitFor(() => expect(screen.getByLabelText('Message')).toBeEnabled());
            } finally {
                restoreGet();
            }
        });
    });
});

describe('signed-out visitor and account-switch purge (issue #465)', () => {
    beforeEach(() => {
        global.fetch = statusAwareFetch();
        window.localStorage.clear();
        window.sessionStorage.clear();
    });

    afterEach(() => {
        jest.restoreAllMocks();
        window.localStorage.clear();
        window.sessionStorage.clear();
    });

    function conversationsCalls(fetchMock: jest.Mock): unknown[][] {
        return fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/api/agent/conversations/'));
    }

    test('isAuthenticated=false renders the introduction and CTA, gates the composer, and issues no conversation fetch', async () => {
        render(<JobSearchChat
            isAuthenticated={false}
            visitorState="anonymous_first_visit"
            signInUrl="/accounts/login/?next=%2Fchat%2F"
            signedOutMessage="Ask the CRank assistant about compensation."
        />);

        const intro = await screen.findByTestId('signed-out-introduction');
        expect(intro).toHaveTextContent('Ask the CRank assistant about compensation.');
        const cta = screen.getByTestId('chat-sign-in-cta');
        expect(cta).toHaveAttribute('href', '/accounts/login/?next=%2Fchat%2F');
        expect(screen.getByRole('button', {name: 'Send message'})).toBeDisabled();
        // The textarea itself stays usable so a draft can be typed (AC-8);
        // only sending is gated on an account.
        expect(screen.getByLabelText('Message')).toBeEnabled();
        expect(screen.queryByTestId('empty-history')).not.toBeInTheDocument();

        // Give any (wrongly issued) resume fetch a tick to fire, then assert
        // it never did: an anonymous GET must create no conversation row.
        await act(async () => { await Promise.resolve(); });
        expect(conversationsCalls(global.fetch as jest.Mock)).toHaveLength(0);
    });

    test('visitorState=session_expired renders whatever signedOutMessage the server resolved', async () => {
        // The server (crank.views.job_search_page) already resolves
        // visitorState into the one correct message and sends only that one
        // down as signedOutMessage — this component never branches on
        // visitorState itself, so an anonymous-first-visit response can
        // never leak the expiry copy (or vice versa) via an unused prop.
        render(<JobSearchChat
            isAuthenticated={false}
            visitorState="session_expired"
            signInUrl="/accounts/login/?next=%2Fchat%2F"
            signedOutMessage="Your session has expired."
        />);

        const intro = await screen.findByTestId('signed-out-introduction');
        expect(intro).toHaveTextContent('Your session has expired.');
        expect(screen.getByRole('log', {name: 'Message history'})).toBeEmptyDOMElement();
    });

    test('a draft typed while signed out is written to the pending pre-conversation slot', async () => {
        render(<JobSearchChat isAuthenticated={false} visitorState="anonymous_first_visit"
                               signedOutMessage="intro"/>);
        const input = await screen.findByLabelText('Message');

        fireEvent.change(input, {target: {value: 'looking for remote roles'}});

        expect(window.localStorage.getItem('crank:jobsearch:draft:pending')).toBe('looking for remote roles');

        fireEvent.change(input, {target: {value: ''}});
        expect(window.localStorage.getItem('crank:jobsearch:draft:pending')).toBeNull();
    });

    test('a pending draft is adopted into the composer once a conversation exists after sign-in', async () => {
        window.localStorage.setItem('crank:jobsearch:draft:pending', 'restored draft text');
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({detail: 'not found'}, 404));
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(99)));

        render(<JobSearchChat isAuthenticated/>);

        await waitFor(() => expect(screen.getByLabelText('Message')).toHaveValue('restored draft text'));
        expect(window.localStorage.getItem('crank:jobsearch:draft:pending')).toBeNull();
        expect(window.localStorage.getItem('crank:jobsearch:draft:99')).toBe('restored draft text');
    });

    test('crank:auth-hydrated with a username different from crank:last-account purges storage and resets the view', async () => {
        window.localStorage.setItem('crank:last-account', 'alice');
        window.localStorage.setItem('crank:jobsearch:draft:42', 'alice draft');
        await renderChat([userMessage('a secret message from alice')]);
        expect(screen.getByText('a secret message from alice')).toBeInTheDocument();

        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(55)));
        act(() => {
            document.dispatchEvent(new CustomEvent('crank:auth-hydrated', {detail: {authenticated: true, username: 'bob'}}));
        });

        await waitFor(() => expect(screen.queryByText('a secret message from alice')).not.toBeInTheDocument());
        expect(window.localStorage.getItem('crank:jobsearch:draft:42')).toBeNull();
        expect(window.localStorage.getItem('crank:last-account')).toBe(accountDigest('bob'));
        // The view re-resumes for the new account rather than staying blank.
        await waitFor(() => expect(conversationsCalls(global.fetch as jest.Mock).length).toBeGreaterThan(1));
    });

    test('crank:auth-hydrated with the same username purges nothing', async () => {
        window.localStorage.setItem('crank:last-account', 'alice');
        window.localStorage.setItem('crank:jobsearch:draft:42', 'alice draft');
        await renderChat([userMessage('alice can still see this')]);

        act(() => {
            document.dispatchEvent(new CustomEvent('crank:auth-hydrated', {detail: {authenticated: true, username: 'alice'}}));
        });

        expect(screen.getByText('alice can still see this')).toBeInTheDocument();
        expect(window.localStorage.getItem('crank:jobsearch:draft:42')).toBe('alice draft');
    });

    test('an unobserved (failed whoami) crank:auth-hydrated keeps the signed-in state and the per-conversation draft', async () => {
        window.localStorage.setItem('crank:last-account', 'alice');
        await renderChat([userMessage('alice transcript')]);

        act(() => {
            document.dispatchEvent(new CustomEvent('crank:auth-hydrated', {
                detail: {authenticated: false, username: null, unobserved: true},
            }));
        });

        expect(screen.queryByTestId('signed-out-introduction')).not.toBeInTheDocument();
        expect(screen.getByText('alice transcript')).toBeInTheDocument();
        fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'private typing'}});
        await waitFor(() => expect(window.localStorage.getItem('crank:jobsearch:draft:42')).toBe('private typing'));
        expect(window.localStorage.getItem('crank:jobsearch:draft:pending')).toBeNull();
    });

    test('crank:private-state-purged aborts an in-flight send and clears the view', async () => {
        const abortSpy = jest.spyOn(AbortController.prototype, 'abort');
        await renderChat([]);
        const mock = global.fetch as jest.Mock;
        const settlePost = holdNextFetch(mock);
        fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'in flight'}});
        fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
        await postedKeyAfterSend(mock);
        expect(getWorkspaceSnapshot().conversationId).toBe(42);

        act(() => {
            document.dispatchEvent(new CustomEvent('crank:private-state-purged'));
        });

        expect(abortSpy).toHaveBeenCalled();
        await waitFor(() => expect(screen.getByLabelText('Message')).toHaveValue(''));
        // The previous account's conversation id must not outlive the purge.
        expect(getWorkspaceSnapshot().conversationId).toBeNull();
        expect(screen.queryByText('in flight')).not.toBeInTheDocument();
        settlePost(new Response(null, {status: 499}));
    });

    test('the server-rendered accountKey purges the previous account before the resume can adopt its draft', async () => {
        // The regression this covers: conversation resume and
        // adoptPendingDraft() run from mount effects, while the whoami
        // hydration that used to be the only account-switch signal resolves
        // much later. Between the two, alice's pending draft could be
        // adopted into bob's conversation (issue #465 AC-9/10). The trusted
        // server-rendered accountKey is compared synchronously instead.
        window.localStorage.setItem('crank:last-account', 'alice');
        window.localStorage.setItem('crank:jobsearch:draft:pending', 'alice private draft');
        window.localStorage.setItem('crank:jobsearch:draft:7', 'alice conversation draft');
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(77)));

        render(<JobSearchChat isAuthenticated accountKey="bob"/>);

        await screen.findByLabelText('Message');
        await waitFor(() => expect(screen.getByLabelText('Message')).toBeEnabled());
        expect(screen.getByLabelText('Message')).toHaveValue('');
        expect(window.localStorage.getItem('crank:jobsearch:draft:pending')).toBeNull();
        expect(window.localStorage.getItem('crank:jobsearch:draft:7')).toBeNull();
        expect(window.localStorage.getItem('crank:last-account')).toBe(accountDigest('bob'));

        // The delayed whoami finally lands and agrees: nothing further to
        // purge, and alice's draft has never been on screen.
        act(() => {
            document.dispatchEvent(new CustomEvent('crank:auth-hydrated', {detail: {authenticated: true, username: 'bob'}}));
        });
        expect(screen.getByLabelText('Message')).toHaveValue('');
    });

    test('the same accountKey still adopts the pending draft (AC-8 is not over-purged)', async () => {
        window.localStorage.setItem('crank:last-account', 'alice');
        window.localStorage.setItem('crank:jobsearch:draft:pending', 'alice draft');
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({detail: 'not found'}, 404));
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(99)));

        render(<JobSearchChat isAuthenticated accountKey="alice"/>);

        await waitFor(() => expect(screen.getByLabelText('Message')).toHaveValue('alice draft'));
        expect(window.localStorage.getItem('crank:last-account')).toBe(accountDigest('alice'));
    });

    test('a stored digest of the same account is not a switch and stays a digest', async () => {
        window.localStorage.setItem('crank:last-account', accountDigest('alice'));
        window.localStorage.setItem('crank:jobsearch:draft:pending', 'alice draft');
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({detail: 'not found'}, 404));
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(99)));

        render(<JobSearchChat isAuthenticated accountKey="alice"/>);

        await waitFor(() => expect(screen.getByLabelText('Message')).toHaveValue('alice draft'));
        expect(window.localStorage.getItem('crank:last-account')).toBe(accountDigest('alice'));
        expect(window.localStorage.getItem('crank:last-account')).not.toContain('alice');
    });

    test('a first sign-in records the account and keeps the draft composed while signed out', async () => {
        // No prior crank:last-account: the signed-out draft belongs to the
        // person who just signed in, so AC-8 restoration must still happen.
        window.localStorage.setItem('crank:jobsearch:draft:pending', 'draft from before sign-in');
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({detail: 'not found'}, 404));
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(101)));

        render(<JobSearchChat isAuthenticated accountKey="alice"/>);

        await waitFor(() => expect(screen.getByLabelText('Message')).toHaveValue('draft from before sign-in'));
        expect(window.localStorage.getItem('crank:last-account')).toBe(accountDigest('alice'));
    });

    test('an empty accountKey (signed-out render) neither purges nor records an account', async () => {
        window.localStorage.setItem('crank:last-account', 'alice');
        window.localStorage.setItem('crank:jobsearch:draft:pending', 'alice draft');

        render(<JobSearchChat isAuthenticated={false} visitorState="session_expired"
                               signedOutMessage="Your session has expired." accountKey=""/>);

        await screen.findByTestId('signed-out-introduction');
        expect(window.localStorage.getItem('crank:last-account')).toBe('alice');
        // AC-8: the same person's draft survives their own session expiry.
        await waitFor(() => expect(screen.getByLabelText('Message')).toHaveValue('alice draft'));
    });

    test('a resume response that arrives after an account switch is discarded, not rendered', async () => {
        window.localStorage.setItem('crank:last-account', 'alice');
        const mock = global.fetch as jest.Mock;
        const settleResume = holdNextFetch(mock);
        const abortSpy = jest.spyOn(AbortController.prototype, 'abort');

        render(<JobSearchChat isAuthenticated accountKey="alice"/>);
        await screen.findByLabelText('Message');

        // The account switches while alice's resume is still in flight; the
        // new account's own resume is queued behind it.
        mock.mockResolvedValueOnce(jsonResponse(emptyConversation(88)));
        act(() => {
            document.dispatchEvent(new CustomEvent('crank:auth-hydrated', {detail: {authenticated: true, username: 'bob'}}));
        });
        expect(abortSpy).toHaveBeenCalled();

        // alice's response lands late. The purge epoch moved on, so it must
        // be dropped rather than rendered into bob's view.
        await act(async () => {
            settleResume(jsonResponse(emptyConversation(42, [userMessage('alice private message')])));
            await Promise.resolve();
        });

        await waitFor(() => expect(screen.getByLabelText('Message')).toBeEnabled());
        expect(screen.queryByText('alice private message')).not.toBeInTheDocument();
    });

    test('crank:auth-hydrated tolerates a broken localStorage read without throwing', async () => {
        await renderChat([userMessage('alice message')]);
        const original = window.localStorage;
        const failing: Storage = {
            ...original,
            getItem: () => { throw new Error('storage unavailable'); },
        };
        Object.defineProperty(window, 'localStorage', {value: failing, configurable: true});
        try {
            expect(() => {
                act(() => {
                    document.dispatchEvent(new CustomEvent('crank:auth-hydrated', {detail: {authenticated: true, username: 'bob'}}));
                });
            }).not.toThrow();
            // A failed read is treated as no prior account: nothing to
            // compare against, so nothing is purged.
            expect(screen.getByText('alice message')).toBeInTheDocument();
        } finally {
            Object.defineProperty(window, 'localStorage', {value: original, configurable: true});
        }
    });
});

describe('an account switch leaves the previous account nothing to act with (issue #588)', () => {
    type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>;
    interface Route {
        test: (url: string, init?: RequestInit) => boolean;
        run: Handler;
        once: boolean;
    }
    let routes: Route[];
    let fetchMock: jest.Mock;

    const methodOf = (init?: RequestInit) => init?.method ?? 'GET';
    const when = (method: string, url: string) => (u: string, init?: RequestInit) => u === url && methodOf(init) === method;
    const STATUS_URL = '/api/agent/assistant-status/';
    const AVAILABILITY_URL = '/api/job-matches/status/';
    const CONVERSATIONS_URL = '/api/agent/conversations/';
    const isStatus = (u: string) => u.includes(STATUS_URL);
    const isResume = when('GET', CONVERSATIONS_URL);
    const isCreate = when('POST', CONVERSATIONS_URL);
    const isAvailability = when('GET', AVAILABILITY_URL);

    // The last route that matches answers; a held route is used once.
    const route = (test: Route['test'], run: Handler, once = false) => { routes.push({test, run, once}); };
    const answer = (test: Route['test'], payload: unknown, status = 200) => route(test, () => jsonResponse(payload, status));
    function hold(test: Route['test']) {
        let settle: (outcome: Response | Error) => void = () => undefined;
        let arrive: () => void = () => undefined;
        const arrived = new Promise<void>((resolve) => { arrive = resolve; });
        route(test, () => {
            arrive();
            return new Promise<Response>((resolve, reject) => {
                settle = (outcome) => (outcome instanceof Error ? reject(outcome) : resolve(outcome));
            });
        }, true);
        return {arrived, settle: (outcome: Response | Error) => settle(outcome)};
    }

    const callsTo = (url: string, method?: string) => fetchMock.mock.calls.filter(([u, init]) =>
        String(u) === url && (method === undefined || methodOf(init as RequestInit | undefined) === method));
    const messagePosts = (id: number) => callsTo(`${CONVERSATIONS_URL}${id}/`, 'POST');
    const created = () => callsTo(CONVERSATIONS_URL, 'POST');
    const sentBodies = () => fetchMock.mock.calls.map(([, init]) => String((init as RequestInit | undefined)?.body ?? ''));
    const storedFor = (id: number) => Object.keys(window.localStorage).filter((k) => new RegExp(`:${id}(:|$)`).test(k));

    const resumeWith = (id: number, messages: ChatMessage[]) => answer(isResume, emptyConversation(id, messages));
    const newAccount = () => resumeWith(55, [assistantMessage(70, 'New account reply.')]);
    const purgeEvent = () => document.dispatchEvent(new CustomEvent('crank:private-state-purged'));

    async function mountOld(messages: ChatMessage[] = [assistantMessage(1, 'Old account reply.')], props: {createOnMount?: boolean} = {}) {
        resumeWith(42, messages);
        render(<JobSearchChat {...props}/>);
        await screen.findByLabelText('Message');
        await waitFor(() => expect(screen.queryByTestId('chat-loading')).not.toBeInTheDocument());
        await screen.findByText(messages[0].content);
    }
    async function mountOldWithoutConversation() {
        route(isResume, () => jsonResponse({}, 404));
        render(<JobSearchChat createOnMount={false}/>);
        await screen.findByTestId('empty-history');
    }

    // The account switch while a request is out: the purge, then the new account's own conversation.
    async function switchAccount() {
        newAccount();
        act(() => { purgeEvent(); });
        await screen.findByText('New account reply.');
    }
    // A press made before the view has been redrawn without the control: the
    // purge is dispatched and the old control is pressed in the same instant.
    async function pressAfterSwitch(press: () => void, nextAccount = newAccount) {
        nextAccount();
        const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            purgeEvent();
            press();
            await act(async () => { await Promise.resolve(); });
        } finally {
            quiet.mockRestore();
        }
        await screen.findByText('New account reply.');
    }
    const type = (value: string) => fireEvent.change(screen.getByLabelText('Message'), {target: {value}});
    const send = () => fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
    const pressEnter = () => fireEvent.keyDown(screen.getByLabelText('Message'), {key: 'Enter'});

    const originalCreateObjectURL = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const originalRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
    const restoreUrl = (name: 'createObjectURL' | 'revokeObjectURL', original?: PropertyDescriptor) => {
        if (original) Object.defineProperty(URL, name, original);
        else delete (URL as unknown as Record<string, unknown>)[name];
    };

    beforeEach(() => {
        resetWorkspaceForTests();
        window.localStorage.clear();
        window.sessionStorage.clear();
        routes = [];
        fetchMock = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            for (let i = routes.length - 1; i >= 0; i--) {
                const candidate = routes[i];
                if (candidate.test(url, init)) {
                    if (candidate.once) routes.splice(i, 1);
                    return Promise.resolve().then(() => candidate.run(url, init));
                }
            }
            return Promise.reject(new Error(`unrouted ${methodOf(init)} ${url}`));
        });
        global.fetch = fetchMock;
        answer(isStatus, assistantStatus('ready'));
        answer(isAvailability, {state: 'ok', title: 'Matches ready', message: 'You have matches.'});
    });

    afterEach(() => {
        jest.restoreAllMocks();
        restoreUrl('createObjectURL', originalCreateObjectURL);
        restoreUrl('revokeObjectURL', originalRevokeObjectURL);
        window.localStorage.clear();
        window.sessionStorage.clear();
    });

    describe('New conversation, Delete and Export answered after the switch', () => {
        test('a New conversation answered after the switch is not adopted', async () => {
            await mountOld();
            const reset = hold(when('POST', `${CONVERSATIONS_URL}42/reset/`));
            startNewConversation();
            await reset.arrived;
            await switchAccount();
            await act(async () => { reset.settle(jsonResponse(emptyConversation(555))); });
            expect(screen.getByText('New account reply.')).toBeInTheDocument();
            expect(getWorkspaceSnapshot().conversationId).toBe(55);
            expect(screen.queryByTestId('confirm-action')).not.toBeInTheDocument();
            expect(screen.queryByTestId('chat-error')).not.toBeInTheDocument();
            expect(screen.getByTestId('conversation-status')).toBeEmptyDOMElement();
            expect(storedFor(555)).toEqual([]);
            // Typing stores under the next account's conversation only, and its next message goes there.
            type('typed by the new account');
            expect(storedFor(55)).not.toEqual([]);
            expect(storedFor(555)).toEqual([]);
            expect(storedFor(42)).toEqual([]);
            answer(when('POST', `${CONVERSATIONS_URL}55/`), {message: assistantMessage(90, 'New account answer.'), preferences_changed: false}, 201);
            send();
            await screen.findByText('New account answer.');
            expect(messagePosts(55)).toHaveLength(1);
            expect(messagePosts(555)).toHaveLength(0);
        });

        test('a New conversation answered without a switch is adopted', async () => {
            await mountOld();
            const reset = hold(when('POST', `${CONVERSATIONS_URL}42/reset/`));
            startNewConversation();
            await reset.arrived;
            await act(async () => { reset.settle(jsonResponse(emptyConversation(555))); });
            await screen.findByTestId('empty-history');
            expect(getWorkspaceSnapshot().conversationId).toBe(555);
        });

        test('a Delete answered after the switch leaves the next account its conversation', async () => {
            await mountOld();
            const del = hold(when('POST', `${CONVERSATIONS_URL}42/delete/`));
            deleteConversation();
            await del.arrived;
            await switchAccount();
            await act(async () => { del.settle(jsonResponse({deleted: true})); });
            expect(screen.getByText('New account reply.')).toBeInTheDocument();
            expect(getWorkspaceSnapshot().conversationId).toBe(55);
            expect(screen.queryByTestId('confirm-action')).not.toBeInTheDocument();
            answer(when('POST', `${CONVERSATIONS_URL}55/`), {message: assistantMessage(90, 'New account answer.'), preferences_changed: false}, 201);
            type('new account question');
            send();
            await screen.findByText('New account answer.');
            expect(messagePosts(55)).toHaveLength(1);
            expect(created()).toHaveLength(0);
        });

        test('a Delete answered without a switch empties the view', async () => {
            await mountOld();
            const del = hold(when('POST', `${CONVERSATIONS_URL}42/delete/`));
            deleteConversation();
            await del.arrived;
            await act(async () => { del.settle(jsonResponse({deleted: true})); });
            await screen.findByTestId('empty-history');
            expect(getWorkspaceSnapshot().conversationId).toBeNull();
        });

        test('an Export answered after the switch downloads nothing and announces nothing', async () => {
            const createUrl = jest.fn().mockReturnValue('blob:old-account');
            Object.defineProperty(URL, 'createObjectURL', {value: createUrl, configurable: true});
            Object.defineProperty(URL, 'revokeObjectURL', {value: jest.fn(), configurable: true});
            const click = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
            await mountOld();
            const exported = hold(when('GET', `${CONVERSATIONS_URL}42/export/`));
            chooseMenuItem('conversation-export');
            await exported.arrived;
            await switchAccount();
            await act(async () => { exported.settle(new Response(new Blob(['{"user":"old"}'], {type: 'application/json'}))); });
            expect(createUrl).not.toHaveBeenCalled();
            expect(click).not.toHaveBeenCalled();
            expect(screen.getByTestId('conversation-status')).toBeEmptyDOMElement();
            expect(screen.queryByTestId('export-error')).not.toBeInTheDocument();
        });

        test('an Export answered without a switch downloads the file and announces it', async () => {
            const createUrl = jest.fn().mockReturnValue('blob:old-account');
            Object.defineProperty(URL, 'createObjectURL', {value: createUrl, configurable: true});
            Object.defineProperty(URL, 'revokeObjectURL', {value: jest.fn(), configurable: true});
            const click = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
            await mountOld();
            const exported = hold(when('GET', `${CONVERSATIONS_URL}42/export/`));
            chooseMenuItem('conversation-export');
            await exported.arrived;
            await act(async () => { exported.settle(new Response(new Blob(['{}']), {headers: {'Content-Type': 'application/json'}})); });
            await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
            expect(createUrl).toHaveBeenCalledTimes(1);
            expect(screen.getByTestId('conversation-status')).toHaveTextContent('Conversation exported');
        });

        const actions = [
            ['New conversation', startNewConversation, 'reset', 'POST', 'Could not reset the conversation.'],
            ['Delete', deleteConversation, 'delete', 'POST', 'Could not delete the conversation.'],
            ['Export', () => chooseMenuItem('conversation-export'), 'export', 'GET', 'Could not export your conversation.'],
        ] as const;
        const failures = [
            ['an HTTP error', () => jsonResponse({}, 500)],
            ['a network error', () => new Error('offline')],
        ] as const;
        const cases = actions.flatMap(([name, start, path, method, copy]) => failures.flatMap(([kind, fail]) => [
            {name, kind, start, path, method, copy, fail, switched: true, outcome: 'is dropped after an account switch'},
            {name, kind, start, path, method, copy, fail, switched: false, outcome: 'is reported in the same account'},
        ]));
        test.each(cases)('$name failing with $kind $outcome', async ({start, path, method, copy, fail, switched}) => {
            await mountOld();
            const held = hold(when(method, `${CONVERSATIONS_URL}42/${path}/`));
            start();
            await held.arrived;
            if (switched) await switchAccount();
            await act(async () => { held.settle(fail()); });
            if (switched) {
                expect(screen.queryByText(copy)).not.toBeInTheDocument();
                expect(screen.queryByTestId('export-error')).not.toBeInTheDocument();
                expect(screen.queryByTestId('confirm-action')).not.toBeInTheDocument();
            } else {
                expect(await screen.findByText(copy)).toBeInTheDocument();
            }
        });
    });

    describe('a history action pressed in the instant after the switch', () => {
        test.each([
            ['New conversation', 'reset'],
            ['Delete', 'delete'],
        ])('%s confirmed after the switch asks the server nothing', async (_name, path) => {
            await mountOld();
            openMore();
            fireEvent.click(screen.getByTestId(path === 'reset' ? 'conversation-new' : 'conversation-delete'));
            const callsBefore = fetchMock.mock.calls.length;
            await pressAfterSwitch(() => { confirmPanelAction(); });
            expect(fetchMock.mock.calls.slice(callsBefore).filter(([u]) => String(u).endsWith(`/${path}/`))).toEqual([]);
            expect(getWorkspaceSnapshot().conversationId).toBe(55);
            expect(screen.queryByTestId('confirm-panel')).not.toBeInTheDocument();
        });

        test.each([
            ['New conversation', 'reset', startNewConversation],
            ['Delete', 'delete', deleteConversation],
        ])('%s dropped by a switch returns focus to More', async (_name, path, start) => {
            await mountOld();
            const held = hold(when('POST', `${CONVERSATIONS_URL}42/${path}/`));
            start();
            await held.arrived;
            await switchAccount();
            await act(async () => { held.settle(jsonResponse(path === 'reset' ? emptyConversation(555) : {deleted: true})); });
            await waitFor(() => expect(screen.queryByTestId('confirm-panel')).not.toBeInTheDocument());
            expect(screen.getByTestId('conversation-more')).toHaveFocus();
        });

        test.each([
            ['New conversation', 'reset', startNewConversation],
            ['Delete', 'delete', deleteConversation],
        ])('%s dropped by a switch leaves focus in the composer the next reader is typing in', async (_name, path, start) => {
            await mountOld();
            const held = hold(when('POST', `${CONVERSATIONS_URL}42/${path}/`));
            start();
            await held.arrived;
            await switchAccount();
            const composer = screen.getByLabelText('Message');
            composer.focus();
            type('bob types');
            await act(async () => { held.settle(jsonResponse(path === 'reset' ? emptyConversation(555) : {deleted: true})); });
            await waitFor(() => expect(screen.queryByTestId('confirm-panel')).not.toBeInTheDocument());
            expect(composer).toHaveFocus();
            expect(composer).toHaveValue('bob types');
        });

        test('New conversation dropped by a switch leaves focus on a control outside the chat', async () => {
            resumeWith(42, [assistantMessage(1, 'Old account reply.')]);
            render(<><button type="button" data-testid="outside">Outside</button><JobSearchChat/></>);
            await screen.findByText('Old account reply.');
            const held = hold(when('POST', `${CONVERSATIONS_URL}42/reset/`));
            startNewConversation();
            await held.arrived;
            await switchAccount();
            screen.getByTestId('outside').focus();
            await act(async () => { held.settle(jsonResponse(emptyConversation(555))); });
            await waitFor(() => expect(screen.queryByTestId('confirm-panel')).not.toBeInTheDocument());
            expect(screen.getByTestId('outside')).toHaveFocus();
        });

        test('Export dropped by a switch returns focus to More in the workspace panel', async () => {
            setWorkspaceAccount({status: 'authenticated', key: 'alice'});
            resumeWith(42, [assistantMessage(1, 'Old account reply.')]);
            render(<JobSearchChat workspaceMode="docked"/>);
            await screen.findByText('Old account reply.');
            const held = hold(when('GET', `${CONVERSATIONS_URL}42/export/`));
            openMore();
            const item = screen.getByTestId('conversation-export');
            item.focus();
            fireEvent.click(item);
            await held.arrived;
            await switchAccount();
            await act(async () => { held.settle(new Response(new Blob(['{}']), {headers: {'Content-Type': 'application/json'}})); });
            expect(screen.getByTestId('conversation-more')).toHaveFocus();
            expect(screen.queryByTestId('export-error')).not.toBeInTheDocument();
        });

        test('Export dropped by a switch leaves focus in the composer the next reader is typing in', async () => {
            setWorkspaceAccount({status: 'authenticated', key: 'alice'});
            resumeWith(42, [assistantMessage(1, 'Old account reply.')]);
            render(<JobSearchChat workspaceMode="docked"/>);
            await screen.findByText('Old account reply.');
            const held = hold(when('GET', `${CONVERSATIONS_URL}42/export/`));
            openMore();
            const item = screen.getByTestId('conversation-export');
            item.focus();
            fireEvent.click(item);
            await held.arrived;
            await switchAccount();
            const composer = screen.getByLabelText('Message');
            composer.focus();
            await act(async () => { held.settle(new Response(new Blob(['{}']), {headers: {'Content-Type': 'application/json'}})); });
            expect(composer).toHaveFocus();
        });

        test('Export pressed after the switch asks the server nothing', async () => {
            await mountOld();
            openMore();
            const item = screen.getByTestId('conversation-export');
            await pressAfterSwitch(() => fireEvent.click(item));
            expect(callsTo(`${CONVERSATIONS_URL}42/export/`)).toEqual([]);
            expect(screen.queryByTestId('export-error')).not.toBeInTheDocument();
        });

        test('Start a conversation pressed after the switch creates nothing', async () => {
            route(isResume, () => jsonResponse({}, 500));
            render(<JobSearchChat/>);
            const start = await screen.findByRole('button', {name: 'Start a conversation'});
            await pressAfterSwitch(() => fireEvent.click(start));
            expect(created()).toEqual([]);
            expect(screen.queryByText(/could not start a conversation/i)).not.toBeInTheDocument();
        });
    });

    describe('a conversation that could not be started after the switch', () => {
        const kinds = [
            ['an HTTP error', () => jsonResponse({}, 500)],
            ['a network error', () => new Error('offline')],
        ] as const;

        test.each(kinds)('the first message failing with %s tells the next account nothing', async (_kind, fail) => {
            await mountOldWithoutConversation();
            type('old account question');
            const create = hold(isCreate);
            send();
            await create.arrived;
            // The next account's own conversation is still on its way when the old answer lands.
            const resume = hold(isResume);
            act(() => { purgeEvent(); });
            await resume.arrived;
            await act(async () => { create.settle(fail()); });
            expect(screen.queryByText(/could not start a conversation/i)).not.toBeInTheDocument();
            expect(screen.getByLabelText('Message')).toBeInTheDocument();
            expect(screen.getByTestId('chat-loading')).toBeInTheDocument();
            await act(async () => { resume.settle(jsonResponse(emptyConversation(55, [assistantMessage(70, 'New account reply.')]))); });
            await screen.findByText('New account reply.');
            expect(screen.queryByTestId('chat-error')).not.toBeInTheDocument();
        });

        test.each(kinds)('Start a conversation failing with %s tells the next account nothing and ends none of its loading', async (_kind, fail) => {
            route(isResume, () => jsonResponse({}, 500));
            render(<JobSearchChat/>);
            const start = await screen.findByRole('button', {name: 'Start a conversation'});
            const create = hold(isCreate);
            fireEvent.click(start);
            await create.arrived;
            const resume = hold(isResume);
            act(() => { purgeEvent(); });
            await resume.arrived;
            await act(async () => { create.settle(fail()); });
            expect(screen.queryByText(/could not start a conversation/i)).not.toBeInTheDocument();
            expect(screen.queryByRole('button', {name: 'Start a conversation'})).not.toBeInTheDocument();
            // The next account is still loading: the old call does not end it.
            expect(screen.getByTestId('chat-loading')).toBeInTheDocument();
            await act(async () => { resume.settle(jsonResponse(emptyConversation(55, [assistantMessage(70, 'New account reply.')]))); });
            await screen.findByText('New account reply.');
        });

        test('a Start a conversation that succeeds after the switch adopts nothing', async () => {
            route(isResume, () => jsonResponse({}, 500));
            render(<JobSearchChat/>);
            const start = await screen.findByRole('button', {name: 'Start a conversation'});
            const create = hold(isCreate);
            fireEvent.click(start);
            await create.arrived;
            const resume = hold(isResume);
            act(() => { purgeEvent(); });
            await resume.arrived;
            await act(async () => { create.settle(jsonResponse(emptyConversation(777, [assistantMessage(1, 'Old account reply.')]))); });
            expect(screen.queryByText('Old account reply.')).not.toBeInTheDocument();
            expect(screen.getByTestId('chat-loading')).toBeInTheDocument();
            await act(async () => { resume.settle(jsonResponse(emptyConversation(55, [assistantMessage(70, 'New account reply.')]))); });
            await screen.findByText('New account reply.');
            expect(getWorkspaceSnapshot().conversationId).toBe(55);
        });

        test('without a switch the first message failing shows the alert and its button', async () => {
            await mountOldWithoutConversation();
            type('my question');
            answer(isCreate, {}, 500);
            send();
            expect(await screen.findByText('Could not start a conversation. Please try again.')).toBeInTheDocument();
            expect(screen.getByRole('button', {name: 'Start a conversation'})).toBeInTheDocument();
        });

        test('without a switch Start a conversation failing shows the alert again', async () => {
            route(isResume, () => jsonResponse({}, 500));
            render(<JobSearchChat/>);
            const start = await screen.findByRole('button', {name: 'Start a conversation'});
            answer(isCreate, {}, 500);
            fireEvent.click(start);
            expect(await screen.findByText(/could not start a conversation/i)).toBeInTheDocument();
        });

        test('without a switch Start a conversation opens the new conversation', async () => {
            route(isResume, () => jsonResponse({}, 500));
            render(<JobSearchChat/>);
            const start = await screen.findByRole('button', {name: 'Start a conversation'});
            answer(isCreate, emptyConversation(60, [assistantMessage(1, 'A fresh start.')]));
            fireEvent.click(start);
            await screen.findByText('A fresh start.');
            expect(getWorkspaceSnapshot().conversationId).toBe(60);
        });
    });

    describe('the availability notice belongs to one account', () => {
        const noMatches = {state: 'no_matches', title: 'Old account has no matches', message: 'None meet its requirements.', actions: ['chat']};
        const nextNoMatches = {state: 'no_matches', title: 'New account has no matches', message: 'None meet its requirements.', actions: ['chat']};
        const availabilityCalls = () => callsTo(AVAILABILITY_URL, 'GET');

        test('the previous account\'s notice is gone at the purge and the next account asks once for its own', async () => {
            answer(isAvailability, noMatches);
            await mountOld();
            expect(await screen.findByTestId('availability-notice')).toHaveTextContent('Old account has no matches');
            expect(availabilityCalls()).toHaveLength(1);
            const resume = hold(isResume);
            act(() => { purgeEvent(); });
            await resume.arrived;
            expect(screen.queryByTestId('availability-notice')).not.toBeInTheDocument();
            expect(availabilityCalls()).toHaveLength(1);
            // The next account's own read is still out: nothing of the previous account's shows meanwhile.
            const read = hold(isAvailability);
            await act(async () => { resume.settle(jsonResponse(emptyConversation(55, [assistantMessage(70, 'New account reply.')]))); });
            await read.arrived;
            expect(screen.getByText('New account reply.')).toBeInTheDocument();
            expect(screen.queryByTestId('availability-notice')).not.toBeInTheDocument();
            await act(async () => { read.settle(jsonResponse(nextNoMatches)); });
            expect(await screen.findByTestId('availability-notice')).toHaveTextContent('New account has no matches');
            expect(availabilityCalls()).toHaveLength(2);
        });

        test('a status read started before the purge and answered after it is not shown', async () => {
            const read = hold(isAvailability);
            await mountOld();
            await read.arrived;
            answer(isAvailability, {state: 'ok', title: 'Matches ready', message: 'You have matches.'});
            await switchAccount();
            await waitFor(() => expect(availabilityCalls()).toHaveLength(2));
            await act(async () => { read.settle(jsonResponse(noMatches)); });
            expect(screen.queryByTestId('availability-notice')).not.toBeInTheDocument();
        });

        test('in one account a second reply without results asks nothing more', async () => {
            answer(isAvailability, noMatches);
            await mountOld();
            await screen.findByTestId('availability-notice');
            answer(when('POST', `${CONVERSATIONS_URL}42/`), {message: assistantMessage(5, 'Nothing again.'), preferences_changed: false}, 201);
            type('anything else?');
            send();
            await screen.findByText('Nothing again.');
            expect(availabilityCalls()).toHaveLength(1);
        });
    });

    describe('an answer whose body is still being read when the account switches', () => {
        // The headers have arrived; the body is still on its way. Each check must come after the body read.
        function heldBody(kind: 'blob' | 'json') {
            let release: (value: unknown) => void = () => undefined;
            const body = new Promise((resolve) => { release = resolve; });
            let arrive: () => void = () => undefined;
            const reading = new Promise<void>((resolve) => { arrive = resolve; });
            const res = {ok: true, status: 200, headers: new Headers({'Content-Type': 'application/json'}),
                [kind]: () => { arrive(); return body; }} as unknown as Response;
            return {res, reading, release};
        }
        const oldNotice = {state: 'no_matches', title: 'Old account notice', message: 'Old account availability.'};

        test('an Export whose blob is still being read at the switch is not saved', async () => {
            const createUrl = jest.fn().mockReturnValue('blob:old-account');
            Object.defineProperty(URL, 'createObjectURL', {value: createUrl, configurable: true});
            Object.defineProperty(URL, 'revokeObjectURL', {value: jest.fn(), configurable: true});
            const click = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
            await mountOld();
            const body = heldBody('blob');
            route(when('GET', `${CONVERSATIONS_URL}42/export/`), () => body.res, true);
            chooseMenuItem('conversation-export');
            await body.reading;
            await switchAccount();
            await act(async () => { body.release(new Blob(['{"user":"old"}'])); });
            expect(createUrl).not.toHaveBeenCalled();
            expect(click).not.toHaveBeenCalled();
            expect(screen.getByTestId('conversation-status')).toBeEmptyDOMElement();
        });

        test('a New conversation whose body is still being read at the switch is not adopted', async () => {
            await mountOld();
            const body = heldBody('json');
            route(when('POST', `${CONVERSATIONS_URL}42/reset/`), () => body.res, true);
            startNewConversation();
            await body.reading;
            await switchAccount();
            await act(async () => { body.release(emptyConversation(555)); });
            expect(screen.getByText('New account reply.')).toBeInTheDocument();
            expect(getWorkspaceSnapshot().conversationId).toBe(55);
            expect(storedFor(555)).toEqual([]);
        });

        test('an availability notice whose body is still being read at the switch is not shown', async () => {
            const body = heldBody('json');
            route(isAvailability, () => body.res, true);
            await mountOld();
            await body.reading;
            await switchAccount();
            await waitFor(() => expect(callsTo(AVAILABILITY_URL, 'GET')).toHaveLength(2));
            await act(async () => { body.release(oldNotice); });
            await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
            expect(screen.queryByText('Old account notice')).not.toBeInTheDocument();
        });

        test('an availability notice whose body is still being read without a switch is shown', async () => {
            const body = heldBody('json');
            route(isAvailability, () => body.res, true);
            await mountOld();
            await body.reading;
            await act(async () => { body.release(oldNotice); });
            expect(await screen.findByText('Old account notice')).toBeInTheDocument();
        });

        test('a conversation created for the first message, its body still being read at the switch, posts nothing', async () => {
            await mountOldWithoutConversation();
            const body = heldBody('json');
            route(isCreate, () => body.res, true);
            answer(when('POST', `${CONVERSATIONS_URL}77/`), {message: assistantMessage(9, 'Answer for 77.'), preferences_changed: false}, 201);
            type('previous account question');
            send();
            await body.reading;
            await switchAccount();
            await act(async () => { body.release(emptyConversation(77)); });
            await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
            expect(messagePosts(77)).toHaveLength(0);
            expect(getWorkspaceSnapshot().conversationId).toBe(55);
            expect(screen.queryByText('previous account question')).not.toBeInTheDocument();
            expect(screen.getByText('New account reply.')).toBeInTheDocument();
        });

        test('a conversation created for the first message, its body still being read without a switch, takes the message', async () => {
            await mountOldWithoutConversation();
            const body = heldBody('json');
            route(isCreate, () => body.res, true);
            answer(when('POST', `${CONVERSATIONS_URL}77/`), {message: assistantMessage(9, 'Answer for 77.'), preferences_changed: false}, 201);
            type('my question');
            send();
            await body.reading;
            await act(async () => { body.release(emptyConversation(77)); });
            await screen.findByText('Answer for 77.');
            expect(messagePosts(77)).toHaveLength(1);
        });
    });

    describe('Start a conversation answered after the switch does not move focus', () => {
        test('the next reader\'s focus stays where they put it', async () => {
            jest.useFakeTimers({doNotFake: ['queueMicrotask', 'nextTick', 'setImmediate']});
            try {
                route(isResume, () => jsonResponse({}, 404));
                route(isCreate, () => jsonResponse({}, 500), true);
                render(<JobSearchChat createOnMount/>);
                const start = await screen.findByRole('button', {name: 'Start a conversation'});
                const create = hold(isCreate);
                fireEvent.click(start);
                await create.arrived;
                await switchAccount();
                act(() => { jest.runOnlyPendingTimers(); });
                const more = screen.getByTestId('conversation-more');
                act(() => { more.focus(); });
                await act(async () => { create.settle(jsonResponse(emptyConversation(556))); });
                act(() => { jest.runOnlyPendingTimers(); });
                expect(more).toHaveFocus();
            } finally {
                jest.useRealTimers();
            }
        });
    });

    describe('a press in the instant after the switch', () => {
        const proposal = {
            id: 'prop-588', scope: 'account', changes: [{path: 'notes', old: '', new: 'prefers remote-first teams'}], change_count: 1,
            base_revision: 2, unsupported_criteria: [],
            token: {patch: {set: {notes: 'prefers remote-first teams'}}, scope: 'account', base_revision: 2},
        };
        const applyAnswer = {
            applied: true, scope: 'account', revision: 3,
            changes: [{path: 'notes', old: '', new: 'prefers remote-first teams'}],
            undo: {expected_revision: 3, document: {notes: ''}},
        };
        const APPLY_URL = '/api/agent/preferences/apply/';
        const UNDO_URL = '/api/agent/preferences/undo/';
        const editorOpen = () => getWorkspaceSnapshot().prioritiesEditorOpenIn;

        async function withProposal() {
            await mountOld();
            answer(when('POST', `${CONVERSATIONS_URL}42/`), {
                message: assistantMessage(9, 'I suggest these updates.'), preferences_changed: false, preference_proposal: proposal,
            }, 201);
            type('only remote');
            send();
            await screen.findByTestId('preference-proposal-notice');
        }
        async function withAppliedChange() {
            await withProposal();
            answer(when('POST', APPLY_URL), applyAnswer);
            fireEvent.click(screen.getByTestId('preference-apply-button'));
            await screen.findByTestId('preference-undo-button');
        }

        test.each([
            ['Apply', 'preference-apply-button'],
            ['This search only', 'preference-proposal-search-only-button'],
        ])('%s pressed after the switch posts nothing', async (_name, id) => {
            await withProposal();
            await pressAfterSwitch(() => fireEvent.click(screen.getByTestId(id)));
            expect(callsTo(APPLY_URL)).toHaveLength(0);
            expect(sentBodies().some((b) => b.includes('prefers remote-first teams') && b.includes('decision'))).toBe(false);
        });

        test('Apply and This search only pressed in the same account still post', async () => {
            await withProposal();
            answer(when('POST', APPLY_URL), {applied: false, scope: 'search', matches: {job_matches: [], organization_matches: []}});
            fireEvent.click(screen.getByTestId('preference-proposal-search-only-button'));
            await screen.findByTestId('preference-search-applied');
            expect(callsTo(APPLY_URL, 'POST')).toHaveLength(1);
            expect(JSON.parse(String((callsTo(APPLY_URL, 'POST')[0][1] as RequestInit).body)).proposal.scope).toBe('search');
        });

        test('Apply pressed in the same account posts the proposal', async () => {
            await withProposal();
            answer(when('POST', APPLY_URL), applyAnswer);
            fireEvent.click(screen.getByTestId('preference-apply-button'));
            await screen.findByTestId('preference-change-notice');
            expect(callsTo(APPLY_URL, 'POST')).toHaveLength(1);
        });

        test('Edit pressed after the switch opens no editor with the previous account\'s values', async () => {
            await withProposal();
            await pressAfterSwitch(() => fireEvent.click(screen.getByTestId('preference-proposal-edit-button')));
            expect(editorOpen()).toBeNull();
            expect(getWorkspaceSnapshot().prioritiesEditorSeed).toBeNull();
        });

        test('Edit pressed in the same account opens the editor with the proposed values', async () => {
            await withProposal();
            fireEvent.click(screen.getByTestId('preference-proposal-edit-button'));
            expect(editorOpen()).toBe('sidebar');
            expect(getWorkspaceSnapshot().prioritiesEditorSeed).toEqual(proposal.token.patch);
        });

        test('Review on a stale proposal pressed after the switch opens no editor', async () => {
            await withProposal();
            answer(when('POST', APPLY_URL), {error: {type: 'preference_stale', message: 'Changed since.'}}, 409);
            fireEvent.click(screen.getByTestId('preference-apply-button'));
            const review = await screen.findByTestId('preference-proposal-review-button');
            await pressAfterSwitch(() => fireEvent.click(review));
            expect(editorOpen()).toBeNull();
            expect(getWorkspaceSnapshot().prioritiesEditorSeed).toBeNull();
        });

        test('Review on a stale proposal pressed in the same account opens the editor', async () => {
            await withProposal();
            answer(when('POST', APPLY_URL), {error: {type: 'preference_stale', message: 'Changed since.'}}, 409);
            fireEvent.click(screen.getByTestId('preference-apply-button'));
            fireEvent.click(await screen.findByTestId('preference-proposal-review-button'));
            expect(editorOpen()).toBe('sidebar');
        });

        // The next account's own conversation comes back with a changed-preferences flag: its banner must show.
        const nextAccountWithBanner = () => answer(isResume, {...emptyConversation(55, [assistantMessage(70, 'New account reply.')]), preferences_changed: true});
        const nextAccountBanner = () => screen.queryByRole('status', {name: 'Preference update'});

        test.each([
            ['the change notice', async () => { await withAppliedChange(); return screen.getByRole('button', {name: /dismiss/i}); }],
            ['the search-only notice', async () => {
                await withProposal();
                answer(when('POST', APPLY_URL), {applied: false, scope: 'search', matches: {job_matches: [], organization_matches: []}});
                fireEvent.click(screen.getByTestId('preference-proposal-search-only-button'));
                await screen.findByTestId('preference-search-applied');
                return screen.getByRole('button', {name: 'Dismiss search filter notice'});
            }],
            ['the preferences banner', async () => {
                answer(isResume, {...emptyConversation(42, [assistantMessage(1, 'Old account reply.')]), preferences_changed: true});
                render(<JobSearchChat/>);
                await screen.findByText('Old account reply.');
                return screen.findByRole('button', {name: 'Dismiss preference notice'});
            }],
        ])('Dismiss on %s pressed after the switch leaves the next account its own banner', async (_name, open) => {
            const dismiss = await open();
            await pressAfterSwitch(() => fireEvent.click(dismiss), nextAccountWithBanner);
            expect(nextAccountBanner()).toBeInTheDocument();
        });

        test('Dismiss on the preferences banner pressed in the same account hides it', async () => {
            answer(isResume, {...emptyConversation(42, [assistantMessage(1, 'Old account reply.')]), preferences_changed: true});
            render(<JobSearchChat/>);
            fireEvent.click(await screen.findByRole('button', {name: 'Dismiss preference notice'}));
            expect(nextAccountBanner()).not.toBeInTheDocument();
        });

        test('Undo pressed after the switch posts nothing', async () => {
            await withAppliedChange();
            await pressAfterSwitch(() => fireEvent.click(screen.getByTestId('preference-undo-button')));
            expect(callsTo(UNDO_URL)).toHaveLength(0);
        });

        test('Undo pressed in the same account posts the token', async () => {
            await withAppliedChange();
            answer(when('POST', UNDO_URL), {undone: true, revision: 4, changes: []});
            fireEvent.click(screen.getByTestId('preference-undo-button'));
            await screen.findByTestId('preference-change-undone');
            expect(callsTo(UNDO_URL, 'POST')).toHaveLength(1);
        });

        test('Review on a failed Undo pressed after the switch opens no editor', async () => {
            await withAppliedChange();
            answer(when('POST', UNDO_URL), {error: {type: 'preference_stale', message: 'Changed since.'}}, 409);
            fireEvent.click(screen.getByTestId('preference-undo-button'));
            const review = await screen.findByTestId('preference-review-button');
            await pressAfterSwitch(() => fireEvent.click(review));
            expect(editorOpen()).toBeNull();
        });

        test('Review on a failed Undo pressed in the same account opens the editor', async () => {
            await withAppliedChange();
            answer(when('POST', UNDO_URL), {error: {type: 'preference_stale', message: 'Changed since.'}}, 409);
            fireEvent.click(screen.getByTestId('preference-undo-button'));
            fireEvent.click(await screen.findByTestId('preference-review-button'));
            expect(editorOpen()).toBe('sidebar');
        });
    });

    describe('sending in the instant after the switch', () => {
        const OLD_QUESTION = 'old account private question';

        test('Send on a first message creates nothing and posts nothing', async () => {
            await mountOldWithoutConversation();
            type(OLD_QUESTION);
            await pressAfterSwitch(send);
            expect(created()).toHaveLength(0);
            expect(sentBodies().some((b) => b.includes(OLD_QUESTION))).toBe(false);
            expect(screen.getByLabelText('Message')).toHaveValue('');
        });

        test('Enter on a first message creates nothing and posts nothing', async () => {
            await mountOldWithoutConversation();
            type(OLD_QUESTION);
            await pressAfterSwitch(pressEnter);
            expect(created()).toHaveLength(0);
            expect(sentBodies().some((b) => b.includes(OLD_QUESTION))).toBe(false);
        });

        test.each([['Send', send], ['Enter', pressEnter]])('%s in an existing conversation posts nothing', async (_name, press) => {
            await mountOld();
            type(OLD_QUESTION);
            await pressAfterSwitch(press);
            expect(sentBodies().some((b) => b.includes(OLD_QUESTION))).toBe(false);
            expect(messagePosts(42)).toHaveLength(0);
            expect(messagePosts(55)).toHaveLength(0);
        });

        test('a message sent in the same account is posted', async () => {
            await mountOld();
            answer(when('POST', `${CONVERSATIONS_URL}42/`), {message: assistantMessage(5, 'Answered.'), preferences_changed: false}, 201);
            type(OLD_QUESTION);
            pressEnter();
            await screen.findByText('Answered.');
            expect(messagePosts(42)).toHaveLength(1);
        });

        const failedTurn = userTurn(OLD_QUESTION, 'k-old', 'failed', 2);
        test('Retry response posts nothing', async () => {
            await mountOld([assistantMessage(1, 'Old account reply.'), failedTurn]);
            await pressAfterSwitch(() => fireEvent.click(screen.getByTestId('retry-response-button')));
            expect(sentBodies().some((b) => b.includes(OLD_QUESTION))).toBe(false);
        });

        test('Retry response in the same account posts the turn again', async () => {
            await mountOld([assistantMessage(1, 'Old account reply.'), failedTurn]);
            answer(when('POST', `${CONVERSATIONS_URL}42/`), {message: assistantMessage(5, 'Answered.'), preferences_changed: false}, 201);
            fireEvent.click(screen.getByTestId('retry-response-button'));
            await screen.findByText('Answered.');
            expect(messagePosts(42)).toHaveLength(1);
        });

        test('Edit as new message leaves the composer empty and writes no draft', async () => {
            await mountOld([assistantMessage(1, 'Old account reply.'), failedTurn]);
            await pressAfterSwitch(() => fireEvent.click(screen.getByTestId('edit-as-new-button')));
            expect(screen.getByLabelText('Message')).toHaveValue('');
            expect(Object.keys(window.localStorage).filter((k) => k.startsWith('crank:jobsearch:draft:'))).toEqual([]);
        });

        test('Edit as new message in the same account fills the composer and keeps the draft', async () => {
            await mountOld([assistantMessage(1, 'Old account reply.'), failedTurn]);
            fireEvent.click(screen.getByTestId('edit-as-new-button'));
            expect(screen.getByLabelText('Message')).toHaveValue(OLD_QUESTION);
            expect(storedFor(42)).not.toEqual([]);
        });

        test('Check for response pressed in the same account asks the server about the turn', async () => {
            const pendingTurn = userTurn(OLD_QUESTION, 'k-pending', 'pending', 2);
            await mountOld([assistantMessage(1, 'Old account reply.'), pendingTurn]);
            const callsBefore = fetchMock.mock.calls.length;
            answer(when('GET', `${CONVERSATIONS_URL}42/`), emptyConversation(42, [assistantMessage(1, 'Old account reply.'), pendingTurn]));
            fireEvent.click(screen.getByTestId('check-response-button'));
            await waitFor(() => expect(fetchMock.mock.calls.slice(callsBefore).filter(([u]) => String(u) === `${CONVERSATIONS_URL}42/`).length).toBeGreaterThan(0));
        });

        test('Check for response pressed after the switch asks the server nothing', async () => {
            const pendingTurn = userTurn(OLD_QUESTION, 'k-pending', 'pending', 2);
            await mountOld([assistantMessage(1, 'Old account reply.'), pendingTurn]);
            const callsBefore = fetchMock.mock.calls.length;
            await pressAfterSwitch(() => fireEvent.click(screen.getByTestId('check-response-button')));
            expect(fetchMock.mock.calls.slice(callsBefore).filter(([u]) => String(u) === `${CONVERSATIONS_URL}42/`)).toEqual([]);
            expect(screen.queryByTestId('chat-error')).not.toBeInTheDocument();
        });

        test('a keystroke in that instant is stored under no previous conversation', async () => {
            await mountOld();
            await pressAfterSwitch(() => type('typed at the switch'));
            expect(storedFor(42)).toEqual([]);
        });

        test('a keystroke in that instant does not carry the previous draft into the next account\'s composer or its Send', async () => {
            await mountOld();
            type('alice private draft');
            await pressAfterSwitch(() => type('alice private draft!'));
            expect(screen.getByLabelText('Message')).toHaveValue('');
            expect(storedFor(55)).toEqual([]);
            answer(when('POST', `${CONVERSATIONS_URL}55/`), {message: assistantMessage(91, 'Answer.'), preferences_changed: false}, 201);
            send();
            // Send posts the message only after the status check has answered, so wait for it.
            await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
            expect(messagePosts(55).map(([, init]) => String((init as RequestInit).body))).toEqual([]);
        });

        test('a keystroke in the same account fills its composer', async () => {
            await mountOld();
            type('alice private draft');
            expect(screen.getByLabelText('Message')).toHaveValue('alice private draft');
        });

        test('a keystroke in the same account is stored under its conversation', async () => {
            await mountOld();
            type('typed by the same account');
            expect(storedFor(42)).not.toEqual([]);
        });
    });

    describe('one submit at a time', () => {
        const CREATED = emptyConversation(60, []);
        const answered = {message: assistantMessage(90, 'Only answer.'), preferences_changed: false};
        const form = () => screen.getByLabelText('Message').closest('form') as HTMLFormElement;

        async function submitTwiceWhileTheStatusIsChecked() {
            type('my first message');
            const status = hold((u) => isStatus(u));
            send();
            await status.arrived;
            // Send is off from the first press, before any request has answered.
            expect(screen.getByRole('button', {name: 'Send message'})).toBeDisabled();
            send();
            pressEnter();
            // A submit that does not come through the disabled button.
            fireEvent.submit(form());
            await act(async () => { status.settle(statusResponse('ready')); });
        }

        test('a first message submitted repeatedly creates one conversation and posts one message', async () => {
            await mountOldWithoutConversation();
            answer(isCreate, CREATED);
            answer(when('POST', `${CONVERSATIONS_URL}60/`), answered, 201);
            await submitTwiceWhileTheStatusIsChecked();
            await screen.findByText('Only answer.');
            expect(created()).toHaveLength(1);
            expect(messagePosts(60)).toHaveLength(1);
            // The turn is over: Send works again.
            type('and a second one');
            expect(screen.getByRole('button', {name: 'Send message'})).toBeEnabled();
        });

        test('a message in an existing conversation submitted repeatedly posts once', async () => {
            await mountOld();
            answer(when('POST', `${CONVERSATIONS_URL}42/`), answered, 201);
            await submitTwiceWhileTheStatusIsChecked();
            await screen.findByText('Only answer.');
            expect(created()).toHaveLength(0);
            expect(messagePosts(42)).toHaveLength(1);
            type('and a second one');
            expect(screen.getByRole('button', {name: 'Send message'})).toBeEnabled();
        });

        test('a submit of the previous account still out does not hold up the next account', async () => {
            await mountOld();
            type('old account question');
            const oldStatus = hold((u) => isStatus(u));
            send();
            await oldStatus.arrived;
            await switchAccount();
            type('new account question');
            expect(screen.getByRole('button', {name: 'Send message'})).toBeEnabled();
            await act(async () => { oldStatus.settle(statusResponse('ready')); });
            expect(sentBodies().some((b) => b.includes('old account question'))).toBe(false);
        });

        test('a submit of the previous account ending does not end the next account\'s submit', async () => {
            await mountOld();
            type('old account question');
            const oldStatus = hold((u) => isStatus(u));
            send();
            await oldStatus.arrived;
            await switchAccount();
            type('new account question');
            const newStatus = hold((u) => isStatus(u));
            send();
            await newStatus.arrived;
            expect(screen.getByRole('button', {name: 'Send message'})).toBeDisabled();
            await act(async () => { oldStatus.settle(statusResponse('ready')); });
            // The old submit has ended; the new one is still checking the status.
            expect(screen.getByRole('button', {name: 'Send message'})).toBeDisabled();
            answer(when('POST', `${CONVERSATIONS_URL}55/`), {message: assistantMessage(90, 'New account answer.'), preferences_changed: false}, 201);
            await act(async () => { newStatus.settle(statusResponse('ready')); });
            await screen.findByText('New account answer.');
            expect(messagePosts(55)).toHaveLength(1);
            expect(sentBodies().some((b) => b.includes('old account question'))).toBe(false);
        });

        test('Send is off for the whole turn, from the first press to the answer', async () => {
            await mountOld();
            const reply = hold(when('POST', `${CONVERSATIONS_URL}42/`));
            type('slow question');
            send();
            await reply.arrived;
            expect(screen.getByRole('button', {name: 'Send message'})).toBeDisabled();
            await act(async () => { reply.settle(jsonResponse(answered, 201)); });
            await screen.findByText('Only answer.');
            type('next question');
            expect(screen.getByRole('button', {name: 'Send message'})).toBeEnabled();
        });
    });

    describe('a reply that lands after the conversation it was asked in is gone (issue #547 item 6)', () => {
        async function askAndSwitch(settleWith: (reply: ReturnType<typeof hold>) => void | Promise<void>, stop = false) {
            await mountOld();
            const reply = hold(when('POST', `${CONVERSATIONS_URL}42/`));
            type('a question');
            send();
            await reply.arrived;
            if (stop) fireEvent.click(await screen.findByTestId('stop-button'));
            await switchAccount();
            const callsBefore = fetchMock.mock.calls.length;
            await act(async () => { await settleWith(reply); });
            return callsBefore;
        }
        const heldJson = () => {
            let release: (value: unknown) => void = () => undefined;
            const body = new Promise<unknown>((resolve) => { release = resolve; });
            return {body, release};
        };
        const nothingOfTheOldTurn = (callsBefore: number) => {
            expect(screen.getByText('New account reply.')).toBeInTheDocument();
            expect(screen.queryByText('Late answer.')).not.toBeInTheDocument();
            expect(screen.queryByTestId('chat-error')).not.toBeInTheDocument();
            expect(screen.queryByTestId('retry-button')).not.toBeInTheDocument();
            expect(fetchMock.mock.calls.slice(callsBefore).filter(([u]) => String(u).startsWith(`${CONVERSATIONS_URL}42/`))).toEqual([]);
        };

        test('a success that lands is neither read nor shown (the check after the request)', async () => {
            const json = jest.fn();
            const callsBefore = await askAndSwitch((reply) => reply.settle({ok: true, status: 201, json} as unknown as Response));
            expect(json).not.toHaveBeenCalled();
            nothingOfTheOldTurn(callsBefore);
        });

        // The answer arrives while the conversation is still the same; the switch lands while its body is being read.
        async function switchWhileTheBodyIsRead(status: number) {
            await mountOld();
            const reply = hold(when('POST', `${CONVERSATIONS_URL}42/`));
            type('a question');
            send();
            await reply.arrived;
            const held = heldJson();
            await act(async () => { reply.settle({ok: status < 400, status, json: () => held.body} as unknown as Response); });
            await switchAccount();
            return {held, callsBefore: fetchMock.mock.calls.length};
        }

        test('a success whose body is read after the switch is not shown (the check after the body)', async () => {
            const {held, callsBefore} = await switchWhileTheBodyIsRead(201);
            await act(async () => { held.release({message: assistantMessage(99, 'Late answer.'), preferences_changed: false}); });
            nothingOfTheOldTurn(callsBefore);
        });

        test('an error whose body is read after the switch shows nothing and resends nothing (the check after the error body)', async () => {
            const {held, callsBefore} = await switchWhileTheBodyIsRead(500);
            await act(async () => { held.release({error: {type: 'server_error', message: 'Late failure.'}}); });
            nothingOfTheOldTurn(callsBefore);
            expect(screen.queryByText('Late failure.')).not.toBeInTheDocument();
        });

        test('a network failure that lands shows nothing and asks the server nothing (the check in the catch)', async () => {
            const callsBefore = await askAndSwitch((reply) => reply.settle(new Error('offline')));
            nothingOfTheOldTurn(callsBefore);
        });

        test('a stopped wait that lands shows nothing and asks the server nothing (the check in the catch, abort path)', async () => {
            const callsBefore = await askAndSwitch((reply) => reply.settle(Object.assign(new Error('aborted'), {name: 'AbortError'})), true);
            nothingOfTheOldTurn(callsBefore);
        });

        test('in the same conversation a late success is shown', async () => {
            await mountOld();
            const reply = hold(when('POST', `${CONVERSATIONS_URL}42/`));
            type('a question');
            send();
            await reply.arrived;
            await act(async () => { reply.settle(jsonResponse({message: assistantMessage(99, 'Late answer.'), preferences_changed: false}, 201)); });
            expect(await screen.findByText('Late answer.')).toBeInTheDocument();
        });
    });

    describe('what the purge clears when the next account has no conversation yet (issue #547 item 6)', () => {
        async function switchToAccountWithoutConversation() {
            route(isResume, () => jsonResponse({}, 404));
            act(() => { purgeEvent(); });
            await screen.findByTestId('empty-history');
        }

        test('the transcript is emptied', async () => {
            await mountOld([assistantMessage(1, 'Old account reply.')]);
            await switchToAccountWithoutConversation();
            expect(screen.queryByText('Old account reply.')).not.toBeInTheDocument();
        });

        test('a search-only confirmation is removed', async () => {
            await mountOld();
            answer(when('POST', `${CONVERSATIONS_URL}42/`), {
                message: assistantMessage(9, 'I suggest these updates.'), preferences_changed: false,
                preference_proposal: {
                    id: 'prop-588', scope: 'account', changes: [{path: 'notes', old: '', new: 'x'}], change_count: 1, base_revision: 2,
                    unsupported_criteria: [], token: {patch: {set: {notes: 'x'}}, scope: 'account', base_revision: 2},
                },
            }, 201);
            type('only remote');
            send();
            await screen.findByTestId('preference-proposal-notice');
            answer(when('POST', '/api/agent/preferences/apply/'), {applied: false, scope: 'search', matches: {job_matches: [], organization_matches: []}});
            fireEvent.click(screen.getByTestId('preference-proposal-search-only-button'));
            await screen.findByTestId('preference-search-applied');
            await switchToAccountWithoutConversation();
            expect(screen.queryByTestId('preference-search-applied')).not.toBeInTheDocument();
        });

        test('an applied change and its Undo are removed', async () => {
            await mountOld();
            answer(when('POST', `${CONVERSATIONS_URL}42/`), {
                message: assistantMessage(9, 'I suggest these updates.'), preferences_changed: false,
                preference_proposal: {
                    id: 'prop-588', scope: 'account', changes: [{path: 'notes', old: '', new: 'x'}], change_count: 1, base_revision: 2,
                    unsupported_criteria: [], token: {patch: {set: {notes: 'x'}}, scope: 'account', base_revision: 2},
                },
            }, 201);
            type('only remote');
            send();
            await screen.findByTestId('preference-proposal-notice');
            answer(when('POST', '/api/agent/preferences/apply/'), {
                applied: true, scope: 'account', revision: 3, changes: [{path: 'notes', old: '', new: 'x'}],
                undo: {expected_revision: 3, document: {notes: ''}},
            });
            fireEvent.click(screen.getByTestId('preference-apply-button'));
            await screen.findByTestId('preference-undo-button');
            await switchToAccountWithoutConversation();
            expect(screen.queryByTestId('preference-undo-button')).not.toBeInTheDocument();
            expect(screen.queryByTestId('preference-change-notice')).not.toBeInTheDocument();
        });

        test('a stale-context note does not follow a reply with the same number', async () => {
            await mountOld([assistantMessage(1, 'Old account reply.')]);
            act(() => setWorkspaceContext({surface: 'company', organizationId: 3, organizationName: 'Acme'}));
            const reply = hold(when('POST', `${CONVERSATIONS_URL}42/`));
            type('tell me about them');
            send();
            await reply.arrived;
            act(() => clearWorkspaceContext());
            await act(async () => { reply.settle(jsonResponse({message: assistantMessage(99, 'Acme is a great fit'), preferences_changed: false}, 201)); });
            expect(await screen.findByTestId('stale-context-note')).toHaveTextContent('Asked while viewing Acme');
            await switchToAccountWithoutConversation();
            // The next account's first reply happens to carry the same message number.
            answer(isCreate, emptyConversation(60, []));
            answer(when('POST', `${CONVERSATIONS_URL}60/`), {message: assistantMessage(99, 'Next account answer.'), preferences_changed: false}, 201);
            type('a new question');
            send();
            await screen.findByText('Next account answer.');
            expect(screen.queryByTestId('stale-context-note')).not.toBeInTheDocument();
        });

        test('a resume answered after the switch is not adopted (the check after the body)', async () => {
            let release: (value: unknown) => void = () => undefined;
            const body = new Promise<unknown>((resolve) => { release = resolve; });
            route(isResume, () => ({ok: true, status: 200, json: () => body}) as unknown as Response);
            render(<JobSearchChat/>);
            await waitFor(() => expect(fetchMock.mock.calls.some(([u, init]) => isResume(String(u), init as RequestInit))).toBe(true));
            route(isResume, () => jsonResponse({}, 404));
            act(() => { purgeEvent(); });
            await screen.findByTestId('empty-history');
            await act(async () => { release(emptyConversation(42, [assistantMessage(1, 'Old account reply.')])); });
            expect(screen.queryByText('Old account reply.')).not.toBeInTheDocument();
            expect(getWorkspaceSnapshot().conversationId).toBeNull();
        });
    });
});

describe('preference proposal → apply → undo (issue #466 review)', () => {
    beforeEach(() => {
        resetWorkspaceForTests();
        global.fetch = jest.fn();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    const undoToken = {expected_revision: 3, document: {notes: ''}};
    const changes = [
        {path: 'compensation.minimum_salary', old: null, new: 200000},
        {path: 'work_location.modes', old: [], new: ['remote']},
        {path: 'notes', old: '', new: 'prefers remote-first teams'},
    ];
    const proposal = {
        id: 'prop-1',
        scope: 'account',
        changes,
        change_count: 3,
        base_revision: 2,
        unsupported_criteria: [],
        token: {patch: {"set": {"notes": "prefers remote-first teams"}}, scope: 'account', base_revision: 2},
    };

    async function submitTurnWithProposal(payload: object) {
        await renderChat();
        (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(payload, 201));
        fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'only remote, 200k+'}});
        fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
        await screen.findByTestId('preference-proposal-notice');
    }

    async function submitAndApply(applyResponse: object, status = 200) {
        await submitTurnWithProposal({
            message: assistantMessage(9, 'I suggest these updates.', false),
            preferences_changed: false,
            preference_proposal: proposal,
        });
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(applyResponse, status));
        fireEvent.click(screen.getByTestId('preference-apply-button'));
    }

    test('the turn renders the read-only proposal diff with Apply/Dismiss', async () => {
        await submitTurnWithProposal({
            message: assistantMessage(9, 'I suggest these updates.', false),
            preferences_changed: false,
            preference_proposal: proposal,
        });

        const notice = screen.getByTestId('preference-proposal-notice');
        expect(notice).toHaveAttribute('role', 'status');
        expect(screen.getByText('Compensation › minimum salary')).toBeInTheDocument();
        expect(screen.getByText('Work location › modes')).toBeInTheDocument();
        expect(screen.getByText('Notes')).toBeInTheDocument();
        expect(screen.getAllByText('Not set').length).toBeGreaterThanOrEqual(2);
        expect(screen.getByText('$200,000')).toBeInTheDocument();
        expect(screen.getByText('prefers remote-first teams')).toBeInTheDocument();
        // Nothing was applied yet: no applied notice, no plain banner.
        expect(screen.queryByTestId('preference-change-notice')).not.toBeInTheDocument();
        expect(screen.queryByRole('status', {name: 'Preference update'})).not.toBeInTheDocument();
        expect(screen.getByTestId('preference-apply-button')).toBeEnabled();
        expect(screen.getByTestId('preference-proposal-dismiss-button')).toBeEnabled();
    });

    test('dismiss discards the proposal without any apply request', async () => {
        await submitTurnWithProposal({
            message: assistantMessage(10, 'I suggest these updates.', false),
            preferences_changed: false,
            preference_proposal: proposal,
        });
        fireEvent.click(screen.getByTestId('preference-proposal-dismiss-button'));
        expect(screen.queryByTestId('preference-proposal-notice')).not.toBeInTheDocument();
        const applyBodies = postBodies(global.fetch as jest.Mock, '/api/agent/preferences/apply/');
        expect(applyBodies).toHaveLength(0);
    });

    test('apply posts the token and renders the applied diff with Undo', async () => {
        await submitAndApply({
            applied: true, scope: 'account', revision: 3, changes, undo: undoToken,
        });
        const notice = await screen.findByTestId('preference-change-notice');
        expect(notice).toBeInTheDocument();
        expect(screen.getByText('Compensation › minimum salary')).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'Undo preference update'})).toBeEnabled();
        const applyBodies = postBodies(global.fetch as jest.Mock, '/api/agent/preferences/apply/');
        expect(applyBodies).toHaveLength(1);
        expect(applyBodies[0]).toEqual({proposal: proposal.token, decision: 'apply'});
        // The proposal is consumed.
        expect(screen.queryByTestId('preference-proposal-notice')).not.toBeInTheDocument();
    });

    test('apply button is disabled and busy while the request is in flight', async () => {
        await submitTurnWithProposal({
            message: assistantMessage(11, 'I suggest these updates.', false),
            preferences_changed: false,
            preference_proposal: proposal,
        });
        let resolveApply: (response: Response) => void = () => {};
        (global.fetch as jest.Mock).mockImplementationOnce(
            () => new Promise<Response>((resolve) => { resolveApply = resolve; }),
        );
        fireEvent.click(screen.getByTestId('preference-apply-button'));
        const busyButton = await screen.findByRole('button', {name: 'Applying preference proposal'});
        expect(busyButton).toBeDisabled();
        expect(busyButton).toHaveAttribute('aria-busy', 'true');
        await act(async () => {
            resolveApply(jsonResponse({
                applied: true, scope: 'account', revision: 3, changes, undo: undoToken,
            }));
        });
        expect(await screen.findByTestId('preference-change-notice')).toBeInTheDocument();
    });

    test('a stale conflict on apply surfaces the review action and applies nothing', async () => {
        await submitAndApply({
            error: {
                type: 'preference_stale',
                message: 'Your preferences changed since this proposal was prepared.',
                request_id: 'req-1',
            },
        }, 409);
        const errorPanel = await screen.findByTestId('preference-proposal-error');
        expect(errorPanel).toHaveAttribute('role', 'alert');
        expect(errorPanel).toHaveTextContent(/changed since this proposal/i);
        // The proposal stays visible; nothing was applied.
        expect(screen.getByTestId('preference-proposal-notice')).toBeInTheDocument();
        expect(screen.queryByTestId('preference-change-notice')).not.toBeInTheDocument();
        const reviewButton = screen.getByTestId('preference-proposal-review-button');
        expect(reviewButton).toHaveTextContent('Review current preferences');
        fireEvent.click(reviewButton);
        expect(getWorkspaceSnapshot().prioritiesEditorOpenIn).toBe('sidebar');
        expect(getWorkspaceSnapshot().prioritiesEditorSeed).toEqual(proposal.token.patch);
    });

    test('a 403 on apply shows neutral copy, disables Apply and offers review', async () => {
        await submitAndApply({
            error: {type: 'forbidden', message: 'This change expired. Reload to review it again.', request_id: 'req-1'},
        }, 403);
        const errorPanel = await screen.findByTestId('preference-proposal-error');
        expect(errorPanel).toHaveTextContent('This change expired. Reload to review it again.');
        expect(errorPanel).not.toHaveTextContent(/different account/i);
        expect(screen.getByTestId('preference-apply-button')).toBeDisabled();
        expect(screen.getByTestId('preference-proposal-review-button')).toBeInTheDocument();
    });

    test('a network failure on apply shows retry copy, not the stale-only review action', async () => {
        await submitTurnWithProposal({
            message: assistantMessage(14, 'I suggest these updates.', false),
            preferences_changed: false,
            preference_proposal: proposal,
        });
        (global.fetch as jest.Mock).mockRejectedValueOnce(new Error('offline'));
        fireEvent.click(screen.getByTestId('preference-apply-button'));
        const errorPanel = await screen.findByTestId('preference-proposal-error');
        expect(errorPanel).toHaveTextContent(/check your connection/i);
        // Transient failure: retry stays possible; the stale-only review
        // action does NOT appear for a connectivity failure (issue #466 review).
        expect(screen.getByTestId('preference-apply-button')).toBeEnabled();
        expect(screen.queryByTestId('preference-proposal-review-button')).not.toBeInTheDocument();
    });

    test('a this-search-only proposal applies unsaved and confirms', async () => {
        const searchProposal = {...proposal, scope: 'search', token: {...proposal.token, scope: 'search'}};
        await submitTurnWithProposal({
            message: assistantMessage(15, 'Try this filter.', false),
            preferences_changed: false,
            preference_proposal: searchProposal,
        });
        expect(screen.getByText(/will not be saved/i)).toBeInTheDocument();
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({
            applied: false, scope: 'search',
            matches: {job_matches: [{listing_id: 1}], organization_matches: []},
        }));
        fireEvent.click(screen.getByTestId('preference-apply-button'));
        const confirmation = await screen.findByTestId('preference-search-applied');
        expect(confirmation).toHaveTextContent(/this search only/i);
        expect(confirmation).toHaveTextContent(/not saved/i);
        // Nothing persisted: no applied notice with Undo.
        expect(screen.queryByTestId('preference-change-notice')).not.toBeInTheDocument();
    });

    const probeProposal = {
        ...proposal,
        changes: [{path: 'compensation.minimum_salary', old: 271828, new: 300000}],
        change_count: 1,
        token: {patch: {set: {'compensation.minimum_salary': 300000}}, scope: 'account', base_revision: 2},
    };

    const purgePaths: Array<[string, () => void]> = [
        ['sign-out', () => document.dispatchEvent(new CustomEvent('crank:private-state-purged'))],
        ['bfcache restore (pageshow purge)', () => document.dispatchEvent(new CustomEvent('crank:private-state-purged'))],
        ['cross-tab account switch', () => {
            window.localStorage.setItem('crank:last-account', 'alice');
            document.dispatchEvent(new CustomEvent('crank:auth-hydrated', {detail: {authenticated: true, username: 'bob'}}));
        }],
    ];

    test.each(purgePaths)('a pending proposal and its editor seed are cleared on %s', async (_name, purge) => {
        window.localStorage.setItem('crank:last-account', 'alice');
        await submitTurnWithProposal({
            message: assistantMessage(30, 'I suggest this.', false),
            preferences_changed: false,
            preference_proposal: probeProposal,
        });
        expect(screen.getByTestId('preference-proposal-notice')).toHaveTextContent('271,828');
        (global.fetch as jest.Mock).mockResolvedValue(jsonResponse(emptyConversation(55)));
        act(() => setPrioritiesEditorOpen('sidebar', probeProposal.token.patch));
        expect(getWorkspaceSnapshot().prioritiesEditorSeed).not.toBeNull();
        act(() => purge());
        await waitFor(() => expect(screen.queryByTestId('preference-proposal-notice')).not.toBeInTheDocument());
        expect(screen.queryByText(/271,828/)).not.toBeInTheDocument();
        expect(screen.queryByTestId('preference-search-applied')).not.toBeInTheDocument();
        expect(getWorkspaceSnapshot().prioritiesEditorSeed).toBeNull();
        expect(getWorkspaceSnapshot().prioritiesEditorOpenIn).toBeNull();
    });

    test('an apply response that lands after a purge is dropped (no diff, no Undo, no revision)', async () => {
        await submitTurnWithProposal({
            message: assistantMessage(32, 'I suggest this.', false),
            preferences_changed: false,
            preference_proposal: probeProposal,
        });
        const settle = holdNextFetch(global.fetch as jest.Mock);
        fireEvent.click(screen.getByTestId('preference-apply-button'));
        (global.fetch as jest.Mock).mockResolvedValue(jsonResponse(emptyConversation(55)));
        act(() => { document.dispatchEvent(new CustomEvent('crank:private-state-purged')); });
        await act(async () => {
            settle(jsonResponse({applied: true, scope: 'account', revision: 3, changes, undo: undoToken}));
        });
        expect(screen.queryByTestId('preference-change-notice')).not.toBeInTheDocument();
        expect(screen.queryByTestId('preference-undo-button')).not.toBeInTheDocument();
        expect(getWorkspaceSnapshot().prioritiesRevision).toBeNull();
    });

    test('a failed or non-JSON apply that lands after a purge shows nothing', async () => {
        await submitTurnWithProposal({
            message: assistantMessage(33, 'I suggest this.', false),
            preferences_changed: false,
            preference_proposal: probeProposal,
        });
        const settle = holdNextFetch(global.fetch as jest.Mock);
        fireEvent.click(screen.getByTestId('preference-apply-button'));
        (global.fetch as jest.Mock).mockResolvedValue(jsonResponse(emptyConversation(55)));
        act(() => { document.dispatchEvent(new CustomEvent('crank:private-state-purged')); });
        await act(async () => { settle(jsonResponse({error: {type: 'preference_stale', message: 'x'}}, 409)); });
        expect(screen.queryByTestId('preference-proposal-error')).not.toBeInTheDocument();
    });

    test('a network failure on apply after a purge shows nothing', async () => {
        await submitTurnWithProposal({
            message: assistantMessage(34, 'I suggest this.', false),
            preferences_changed: false,
            preference_proposal: probeProposal,
        });
        const settle = holdNextFetch(global.fetch as jest.Mock);
        fireEvent.click(screen.getByTestId('preference-apply-button'));
        (global.fetch as jest.Mock).mockResolvedValue(jsonResponse(emptyConversation(55)));
        act(() => { document.dispatchEvent(new CustomEvent('crank:private-state-purged')); });
        await act(async () => { settle(new Error('offline')); });
        expect(screen.queryByTestId('preference-proposal-error')).not.toBeInTheDocument();
    });

    describe('undo across a purge', () => {
        async function applied() {
            await submitAndApply({applied: true, scope: 'account', revision: 3, changes, undo: undoToken});
            await screen.findByTestId('preference-change-notice');
            return screen.getByTestId('preference-undo-button');
        }
        const purgeNow = () => {
            (global.fetch as jest.Mock).mockResolvedValue(jsonResponse(emptyConversation(55)));
            act(() => { document.dispatchEvent(new CustomEvent('crank:private-state-purged')); });
        };

        test('a successful undo that lands after a purge is dropped', async () => {
            const button = await applied();
            const settle = holdNextFetch(global.fetch as jest.Mock);
            fireEvent.click(button);
            purgeNow();
            await act(async () => { settle(jsonResponse({undone: true, revision: 4, changes: []})); });
            expect(getWorkspaceSnapshot().prioritiesRevision).not.toBe(4);
            expect(screen.queryByTestId('preference-change-notice')).not.toBeInTheDocument();
        });

        test('a failed undo that lands after a purge is dropped', async () => {
            const button = await applied();
            const settle = holdNextFetch(global.fetch as jest.Mock);
            fireEvent.click(button);
            purgeNow();
            await act(async () => { settle(jsonResponse({error: {type: 'preference_stale', message: 'x'}}, 409)); });
            expect(screen.queryByTestId('preference-undo-error')).not.toBeInTheDocument();
        });

        test('a network failure on undo after a purge is dropped', async () => {
            const button = await applied();
            const settle = holdNextFetch(global.fetch as jest.Mock);
            fireEvent.click(button);
            purgeNow();
            await act(async () => { settle(new Error('offline')); });
            expect(screen.queryByTestId('preference-undo-error')).not.toBeInTheDocument();
        });
    });

    test('Edit opens the inline editor and drops the proposal without any write (issue #480)', async () => {
        await submitTurnWithProposal({
            message: assistantMessage(20, 'I suggest these updates.', false),
            preferences_changed: false,
            preference_proposal: proposal,
        });
        const calls = (global.fetch as jest.Mock).mock.calls.length;
        fireEvent.click(screen.getByTestId('preference-proposal-edit-button'));
        expect(getWorkspaceSnapshot().prioritiesEditorOpenIn).toBe('sidebar');
        // The proposed patch seeds the editor so Edit never opens empty.
        expect(getWorkspaceSnapshot().prioritiesEditorSeed).toEqual(proposal.token.patch);
        expect(screen.queryByTestId('preference-proposal-notice')).not.toBeInTheDocument();
        expect((global.fetch as jest.Mock).mock.calls.length).toBe(calls);
    });

    test('the proposal reads list entries one per token and money with its currency (issue #480 review)', async () => {
        const listProposal = {
            ...proposal,
            changes: [
                {path: 'exclusions.locations', old: [], new: ['San Francisco, CA', 'Boston']},
                {path: 'compensation.minimum_salary', old: null, new: 150000},
            ],
        };
        await submitTurnWithProposal({
            message: assistantMessage(22, 'I suggest these updates.', false),
            preferences_changed: false,
            preference_proposal: listProposal,
        });
        const notice = screen.getByTestId('preference-proposal-notice');
        expect(within(notice).getByText('San Francisco, CA')).toHaveClass('pref-change-token');
        expect(within(notice).getByText('Boston')).toHaveClass('pref-change-token');
        expect(within(notice).getByText('$150,000')).toBeInTheDocument();
    });

    test.each([
        ['a whole priorities map', {set: {priorities: {culture: 0.5}}}],
        ['a priorities subtree', {remove: {priorities: ['culture']}}],
    ])('Edit keeps the proposal when it carries %s, and a second Edit re-sends the same seed (issue #480 review)', async (_name, patch) => {
        const keptProposal = {...proposal, token: {...proposal.token, patch}};
        await submitTurnWithProposal({
            message: assistantMessage(23, 'I suggest these updates.', false),
            preferences_changed: false,
            preference_proposal: keptProposal,
        });
        fireEvent.click(screen.getByTestId('preference-proposal-edit-button'));
        expect(getWorkspaceSnapshot().prioritiesEditorSeed).toEqual(keptProposal.token.patch);
        expect(screen.getByTestId('preference-proposal-notice')).toBeInTheDocument();
        act(() => setPrioritiesEditorOpen(null));
        expect(getWorkspaceSnapshot().prioritiesEditorSeed).toBeNull();
        fireEvent.click(screen.getByTestId('preference-proposal-edit-button'));
        expect(getWorkspaceSnapshot().prioritiesEditorOpenIn).toBe('sidebar');
        expect(getWorkspaceSnapshot().prioritiesEditorSeed).toEqual(keptProposal.token.patch);
    });

    test('Edit drops a proposal that only removes an importance weight, since the editor can show it (issue #480 review)', async () => {
        const weightProposal = {
            ...proposal,
            token: {...proposal.token, patch: {remove: {importance: ['compensation.minimum_salary']}}},
        };
        await submitTurnWithProposal({
            message: assistantMessage(25, 'I suggest these updates.', false),
            preferences_changed: false,
            preference_proposal: weightProposal,
        });
        fireEvent.click(screen.getByTestId('preference-proposal-edit-button'));
        expect(getWorkspaceSnapshot().prioritiesEditorSeed).toEqual(weightProposal.token.patch);
        expect(screen.queryByTestId('preference-proposal-notice')).not.toBeInTheDocument();
    });

    test('the proposal shows money in the saved currency the server names (issue #480 review)', async () => {
        await submitTurnWithProposal({
            message: assistantMessage(26, 'I suggest these updates.', false),
            preferences_changed: false,
            preference_proposal: {
                ...proposal,
                currency: 'EUR',
                changes: [{path: 'compensation.minimum_salary', old: 150000, new: 160000}],
            },
        });
        const notice = screen.getByTestId('preference-proposal-notice');
        expect(notice).toHaveTextContent('EUR 150,000');
        expect(notice).toHaveTextContent('EUR 160,000');
        expect(notice).not.toHaveTextContent('$');
    });

    test('a search-only confirmation marks a capped match count (issue #480 review)', async () => {
        const searchProposal = {...proposal, scope: 'search', token: {...proposal.token, scope: 'search'}};
        await submitTurnWithProposal({
            message: assistantMessage(24, 'Try this filter.', false),
            preferences_changed: false,
            preference_proposal: searchProposal,
        });
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({
            applied: false, scope: 'search',
            matches: {job_matches: new Array(25).fill({listing_id: 1}), organization_matches: []},
        }));
        fireEvent.click(screen.getByTestId('preference-apply-button'));
        expect(await screen.findByTestId('preference-search-applied')).toHaveTextContent('(25+ matches)');
    });

    test('This search only applies the same patch with scope=search and never saves (issue #480)', async () => {
        await submitTurnWithProposal({
            message: assistantMessage(21, 'I suggest these updates.', false),
            preferences_changed: false,
            preference_proposal: proposal,
        });
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({
            applied: false, scope: 'search', matches: {job_matches: [], organization_matches: []},
        }));
        fireEvent.click(screen.getByTestId('preference-proposal-search-only-button'));
        await screen.findByTestId('preference-search-applied');
        const body = JSON.parse((global.fetch as jest.Mock).mock.calls.at(-1)[1].body);
        expect(body.proposal.scope).toBe('search');
        expect(body.proposal.patch).toEqual(proposal.token.patch);
        expect(getWorkspaceSnapshot().prioritiesRevision).toBeNull();
    });

    test('apply and undo publish the new revision to the workspace store (issue #480)', async () => {
        await submitAndApply({scope: 'account', revision: 3, changes, undo: undoToken});
        await screen.findByTestId('preference-change-notice');
        expect(getWorkspaceSnapshot().prioritiesRevision).toBe(3);
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({revision: 4}));
        fireEvent.click(screen.getByRole('button', {name: 'Undo preference update'}));
        await screen.findByTestId('preference-change-undone');
        expect(getWorkspaceSnapshot().prioritiesRevision).toBe(4);
    });

    test('legacy response without a proposal renders no proposal notice', async () => {
        await renderChat();
        (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({
            message: assistantMessage(16, 'Reply.', false),
            preferences_changed: false,
        }, 201));
        fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'legacy'}});
        fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
        await screen.findByText('Reply.');
        expect(screen.queryByTestId('preference-proposal-notice')).not.toBeInTheDocument();
    });

    test('keyboard: apply and dismiss controls are focusable buttons', async () => {
        await submitTurnWithProposal({
            message: assistantMessage(17, 'I suggest these updates.', false),
            preferences_changed: false,
            preference_proposal: proposal,
        });
        const applyButton = screen.getByTestId('preference-apply-button');
        applyButton.focus();
        expect(applyButton).toHaveFocus();
        const dismissButton = screen.getByTestId('preference-proposal-dismiss-button');
        dismissButton.focus();
        expect(dismissButton).toHaveFocus();
    });
});

describe('preference change undo (issue #466)', () => {
    beforeEach(() => {
        global.fetch = jest.fn();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    const undoToken = {expected_revision: 3, document: {notes: ''}};
    const changes = [
        {path: 'compensation.minimum_salary', old: null, new: 200000},
        {path: 'notes', old: '', new: 'prefers remote-first teams'},
    ];
    const proposal = {
        id: 'prop-undo',
        scope: 'account',
        changes,
        change_count: 2,
        base_revision: 2,
        unsupported_criteria: [],
        token: {patch: {"set": {"notes": "prefers remote-first teams"}}, scope: 'account', base_revision: 2},
    };

    async function applyProposalThen() {
        await renderChat();
        (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({
            message: assistantMessage(20, 'I suggest these updates.', false),
            preferences_changed: false,
            preference_proposal: proposal,
        }, 201));
        fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'only remote'}});
        fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
        await screen.findByTestId('preference-proposal-notice');
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({
            applied: true, scope: 'account', revision: 3, changes, undo: undoToken,
        }));
        fireEvent.click(screen.getByTestId('preference-apply-button'));
        await screen.findByTestId('preference-change-notice');
    }

    test('successful undo posts the token and confirms', async () => {
        await applyProposalThen();
        (global.fetch as jest.Mock).mockResolvedValueOnce(
            jsonResponse({undone: true, revision: 4, changes: [{path: 'notes', old: 'x', new: ''}]}),
        );
        fireEvent.click(screen.getByRole('button', {name: 'Undo preference update'}));
        expect(await screen.findByTestId('preference-change-undone')).toHaveTextContent(/undone/i);

        const undoBodies = postBodies(global.fetch as jest.Mock, '/api/agent/preferences/undo/');
        expect(undoBodies).toHaveLength(1);
        expect(undoBodies[0]).toEqual({undo: undoToken});
        expect(screen.queryByTestId('preference-change-notice')).not.toBeInTheDocument();
    });

    test('loading state: undo button is disabled and busy while the request is in flight', async () => {
        await applyProposalThen();
        let resolveUndo: (response: Response) => void = () => {};
        (global.fetch as jest.Mock).mockImplementationOnce(
            () => new Promise<Response>((resolve) => { resolveUndo = resolve; }),
        );
        fireEvent.click(screen.getByRole('button', {name: 'Undo preference update'}));
        const busyButton = await screen.findByRole('button', {name: 'Undoing preference update'});
        expect(busyButton).toBeDisabled();
        expect(busyButton).toHaveAttribute('aria-busy', 'true');

        await act(async () => {
            resolveUndo(jsonResponse({undone: true, revision: 4, changes: []}));
        });
        expect(await screen.findByTestId('preference-change-undone')).toBeInTheDocument();
    });

    test('error state: a stale-revision conflict (409) surfaces the review action', async () => {
        await applyProposalThen();
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({
            error: {
                type: 'preference_stale',
                message: 'Your preferences changed since this update. Please review the current preferences before undoing.',
                request_id: 'req-1',
            },
        }, 409));
        fireEvent.click(screen.getByRole('button', {name: 'Undo preference update'}));
        const errorPanel = await screen.findByTestId('preference-undo-error');
        expect(errorPanel).toHaveAttribute('role', 'alert');
        expect(errorPanel).toHaveTextContent(/changed since this update/i);
        expect(screen.getByTestId('preference-change-notice')).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'Undo preference update'})).toBeEnabled();
        // The primary recovery after a stale conflict is reviewing the
        // current preferences, not retrying the dead undo token.
        const reviewButton = screen.getByTestId('preference-review-button');
        expect(reviewButton).toHaveTextContent('Review current preferences');
        fireEvent.click(reviewButton);
        expect(getWorkspaceSnapshot().prioritiesEditorOpenIn).toBe('sidebar');
    });

    test('error state: a 403 on undo disables Undo and offers review', async () => {
        await applyProposalThen();
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({
            error: {type: 'forbidden', message: 'This change expired. Reload to review it again.', request_id: 'req-1'},
        }, 403));
        fireEvent.click(screen.getByRole('button', {name: 'Undo preference update'}));
        const errorPanel = await screen.findByTestId('preference-undo-error');
        expect(errorPanel).toHaveTextContent('This change expired.');
        expect(screen.getByRole('button', {name: 'Undo preference update'})).toBeDisabled();
        expect(screen.getByTestId('preference-review-button')).toBeInTheDocument();
    });

    test('error state: a network failure shows retry copy and NOT the stale-only review action', async () => {
        await applyProposalThen();
        (global.fetch as jest.Mock).mockRejectedValueOnce(new Error('offline'));
        fireEvent.click(screen.getByRole('button', {name: 'Undo preference update'}));
        const errorPanel = await screen.findByTestId('preference-undo-error');
        expect(errorPanel).toHaveTextContent(/check your connection/i);
        // Transient failure: retry stays possible; the stale-only review
        // action does NOT appear for a connectivity failure (issue #466 review).
        expect(screen.getByRole('button', {name: 'Undo preference update'})).toBeEnabled();
        expect(screen.queryByTestId('preference-review-button')).not.toBeInTheDocument();
    });

    test('dismiss hides the notice and discards the token', async () => {
        await applyProposalThen();
        fireEvent.click(screen.getByRole('button', {name: 'Dismiss preference notice'}));
        expect(screen.queryByTestId('preference-change-notice')).not.toBeInTheDocument();
        expect(screen.queryByRole('status', {name: 'Preference update'})).not.toBeInTheDocument();
    });
});

describe('preference diff formatting helpers (issue #466)', () => {
    test('preferencePathLabel prettifies dotted paths', async () => {
        const {preferencePathLabel} = await import('./JobSearchChat');
        expect(preferencePathLabel('compensation.minimum_salary')).toBe('Compensation › minimum salary');
        expect(preferencePathLabel('notes')).toBe('Notes');
        expect(preferencePathLabel('work_location.modes')).toBe('Work location › modes');
    });

    test('preferenceValueLabel renders every value shape', async () => {
        const {preferenceValueLabel} = await import('./JobSearchChat');
        expect(preferenceValueLabel(null)).toBe('Not set');
        expect(preferenceValueLabel(undefined)).toBe('Not set');
        expect(preferenceValueLabel('')).toBe('Not set');
        expect(preferenceValueLabel(true)).toBe('Yes');
        expect(preferenceValueLabel(false)).toBe('No');
        expect(preferenceValueLabel(200000)).toBe('200,000');
        expect(preferenceValueLabel('remote')).toBe('remote');
        expect(preferenceValueLabel([])).toBe('None');
        expect(preferenceValueLabel(['remote', 'hybrid'])).toBe('remote, hybrid');
        expect(preferenceValueLabel({channel: 'email'})).toBe('Channel: email');
    });
});

describe('workspace navigation state (issue #479)', () => {
    beforeEach(() => {
        global.fetch = jest.fn();
        resetWorkspaceForTests();
        window.localStorage.clear();
    });

    afterEach(() => {
        resetWorkspaceForTests();
        window.localStorage.clear();
    });

    function conversationCalls(): unknown[][] {
        return (global.fetch as jest.Mock).mock.calls
            .filter(([url]) => String(url) === '/api/agent/conversations/');
    }

    test('an unknown account defers resume and pending-draft adoption until hydration, reconciling first', async () => {
        window.localStorage.setItem('crank:last-account', 'previous-user');
        window.localStorage.setItem('crank:jobsearch:draft:pending', 'previous user secret');
        (global.fetch as jest.Mock).mockImplementation((url: string) => Promise.resolve(
            String(url).includes('/api/agent/assistant-status/')
                ? statusResponse('ready')
                : jsonResponse(emptyConversation(42, [])),
        ));
        render(<JobSearchChat workspaceMode="drawer"/>);
        await Promise.resolve();
        expect(conversationCalls()).toHaveLength(0);
        expect(screen.getByLabelText('Message')).toHaveValue('');

        act(() => setWorkspaceAccount({status: 'authenticated', key: 'new-user'}));

        await waitFor(() => expect(conversationCalls()).toHaveLength(1));
        // The composer is enabled while history is still loading, so wait for
        // the resume to land before asserting on its results.
        await waitFor(() => expect(getWorkspaceSnapshot().conversationId).toBe(42));
        await waitFor(() => expect(screen.queryByTestId('chat-loading')).not.toBeInTheDocument());
        await waitFor(() => expect(screen.getByLabelText('Message')).toBeEnabled());
        // The previous account's pending draft was purged by the reconcile
        // that ran before the resume, so it is never adopted.
        expect(screen.getByLabelText('Message')).toHaveValue('');
        expect(window.localStorage.getItem('crank:jobsearch:draft:pending')).toBeNull();
        expect(window.localStorage.getItem('crank:last-account')).toBe(accountDigest('new-user'));
    });

    test('a same-account pending draft is adopted after hydration', async () => {
        window.localStorage.setItem('crank:last-account', 'alice');
        window.localStorage.setItem('crank:jobsearch:draft:pending', 'carry me over');
        (global.fetch as jest.Mock).mockImplementation((url: string) => Promise.resolve(
            String(url).includes('/api/agent/assistant-status/')
                ? statusResponse('ready')
                : jsonResponse(emptyConversation(42, [])),
        ));
        render(<JobSearchChat workspaceMode="drawer"/>);
        act(() => setWorkspaceAccount({status: 'authenticated', key: 'alice'}));
        await waitFor(() => expect(screen.getByLabelText('Message')).toHaveValue('carry me over'));
    });

    test('an already-known account at mount (lazy mount after hydration) resumes without waiting', async () => {
        setWorkspaceAccount({status: 'authenticated', key: 'alice'});
        (global.fetch as jest.Mock).mockImplementation((url: string) => Promise.resolve(
            String(url).includes('/api/agent/assistant-status/')
                ? statusResponse('ready')
                : jsonResponse(emptyConversation(7, [])),
        ));
        render(<JobSearchChat workspaceMode="docked"/>);
        await waitFor(() => expect(getWorkspaceSnapshot().conversationId).toBe(7));
        expect(window.localStorage.getItem('crank:last-account')).toBe(accountDigest('alice'));
    });

    test('an anonymous account never issues the resume request', async () => {
        setWorkspaceAccount({status: 'anonymous', key: ''});
        (global.fetch as jest.Mock).mockImplementation(() => Promise.resolve(statusResponse('ready')));
        render(<JobSearchChat workspaceMode="docked"/>);
        await waitFor(() => expect(screen.getByLabelText('Message')).toBeInTheDocument());
        expect(conversationCalls()).toHaveLength(0);
        expect(getWorkspaceSnapshot().conversationId).toBeNull();
    });

    test('the conversation id follows reset in the store', async () => {
        setWorkspaceAccount({status: 'authenticated', key: 'alice'});
        (global.fetch as jest.Mock).mockImplementation((url: string) => Promise.resolve(
            String(url).includes('/api/agent/assistant-status/')
                ? statusResponse('ready')
                : jsonResponse(emptyConversation(11, [])),
        ));
        render(<JobSearchChat workspaceMode="docked"/>);
        await waitFor(() => expect(getWorkspaceSnapshot().conversationId).toBe(11));
        act(() => { document.dispatchEvent(new CustomEvent('crank:private-state-purged')); });
        await waitFor(() => expect(getWorkspaceSnapshot().conversationId).toBe(11));
    });

    test('a reply that lands after the context changed is appended with an "Asked while viewing" note (no claim the model saw it) and leaves the store alone', async () => {
        global.fetch = statusAwareFetch();
        await renderChat([]);
        act(() => setWorkspaceContext({surface: 'company', organizationId: 3, organizationName: 'Acme'}));
        const mock = global.fetch as jest.Mock;
        const settlePost = holdNextFetch(mock);
        fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'tell me about them'}});
        fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
        await postedKeyAfterSend(mock);

        act(() => clearWorkspaceContext());
        const revision = getWorkspaceSnapshot().contextRevision;
        const contextAfterClear = getWorkspaceSnapshot().context;

        settlePost(jsonResponse({message: assistantMessage(99, 'Acme is a great fit'), preferences_changed: false}));

        await screen.findByText('Acme is a great fit');
        expect(screen.getByTestId('stale-context-note')).toHaveTextContent('Asked while viewing Acme');
        expect(screen.getByTestId('stale-context-note')).not.toHaveTextContent(/answered/i);
        expect(getWorkspaceSnapshot().contextRevision).toBe(revision);
        expect(getWorkspaceSnapshot().context).toEqual(contextAfterClear);
    });

    test('a reply under an unchanged context has no note', async () => {
        global.fetch = statusAwareFetch();
        await renderChat([]);
        act(() => setWorkspaceContext({surface: 'company', organizationId: 3, organizationName: 'Acme'}));
        const mock = global.fetch as jest.Mock;
        const settlePost = holdNextFetch(mock);
        fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'hello'}});
        fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
        await postedKeyAfterSend(mock);
        settlePost(jsonResponse({message: assistantMessage(98, 'Hi there'), preferences_changed: false}));
        await screen.findByText('Hi there');
        expect(screen.queryByTestId('stale-context-note')).not.toBeInTheDocument();
    });
});

describe('validated page context and assistant actions (issue #484)', () => {
    const remoteAction = {type: 'propose_filters', target: 'rankings', filters: {rto_policy: 'R'}};

    beforeEach(() => {
        global.fetch = statusAwareFetch();
        window.localStorage.clear();
    });

    afterEach(() => {
        resetWorkspaceForTests();
        jest.restoreAllMocks();
    });

    async function send(text: string, reply: Record<string, unknown>) {
        const mock = global.fetch as jest.Mock;
        const settle = holdNextFetch(mock);
        fireEvent.change(screen.getByLabelText('Message'), {target: {value: text}});
        fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
        await postedKeyAfterSend(mock);
        return {mock, settle: () => settle(jsonResponse(reply))};
    }

    test('the POST carries the snake_case context without names or search text', async () => {
        await renderChat([]);
        act(() => setWorkspaceContext({
            surface: 'rankings', page: 2, algorithmId: 3, searchTerm: 'private', organizationName: 'Secret Co',
            filters: {rtoPolicy: 'R'}, resultGeneration: 4, preferenceRevision: 5,
        }));
        const revision = getWorkspaceSnapshot().contextRevision;
        const {mock, settle} = await send('hi', {message: assistantMessage(90, 'ok'), preferences_changed: false});
        settle();
        await screen.findByText('ok');
        const body = postBodies(mock, messageUrl()).pop();
        expect(body.context).toEqual({
            revision, surface: 'rankings', page: 2, algorithm_id: 3,
            filters: {rto_policy: 'R'}, preference_revision: 5, result_generation: 4,
        });
        expect(JSON.stringify(body)).not.toMatch(/private|Secret/);
    });

    test('with no page context the POST has no context key', async () => {
        await renderChat([]);
        const {mock, settle} = await send('hi', {message: assistantMessage(90, 'ok'), preferences_changed: false});
        settle();
        await screen.findByText('ok');
        expect(postBodies(mock, messageUrl()).pop()).not.toHaveProperty('context');
    });

    test('a mismatched echo is judged by the revision that was sent: note shown, no actions kept', async () => {
        await renderChat([]);
        act(() => setWorkspaceContext({surface: 'company', organizationId: 3, organizationName: 'Acme'}));
        const sent = getWorkspaceSnapshot().contextRevision;
        const {settle} = await send('hi', {
            message: assistantMessage(91, 'Odd echo'), preferences_changed: false,
            context: {revision: sent + 1}, actions: [remoteAction],
        });
        act(() => setWorkspaceContext({organizationId: 4, organizationName: 'Other'}));
        settle();
        await screen.findByText('Odd echo');
        expect(screen.getByTestId('stale-context-note')).toHaveTextContent('Asked while viewing Acme');
        expect(screen.queryByTestId('assistant-actions')).not.toBeInTheDocument();
    });

    test('a retried turn is sent with the page it was first asked from', async () => {
        await renderChat([]);
        act(() => setWorkspaceContext({surface: 'company', organizationId: 3, organizationName: 'Alpha'}));
        const asked = getWorkspaceSnapshot().contextRevision;
        const mock = global.fetch as jest.Mock;
        const failFirst = holdNextFetch(mock);
        fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'Is this company remote?'}});
        fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
        await postedKeyAfterSend(mock);
        failFirst(jsonResponse({error: {type: 'service_error', message: 'down', request_id: 'r1'}}, 500));
        const retry = await screen.findByTestId('retry-button');

        act(() => setWorkspaceContext({organizationId: 4, organizationName: 'Beta'}));
        expect(getWorkspaceSnapshot().contextRevision).toBeGreaterThan(asked);
        mock.mockResolvedValueOnce(jsonResponse({message: assistantMessage(88, 'Retried'), preferences_changed: false}, 201));
        fireEvent.click(retry);
        await screen.findByText('Retried');

        const posts = postBodies(mock, messageUrl());
        expect(posts).toHaveLength(2);
        expect(posts[1].context).toEqual(posts[0].context);
        expect(posts[1].context).toMatchObject({revision: asked, organization_id: 3});
    });

    test('an echo behind the live revision shows the note', async () => {
        await renderChat([]);
        act(() => setWorkspaceContext({surface: 'company', organizationId: 3, organizationName: 'Acme'}));
        const sent = getWorkspaceSnapshot().contextRevision;
        const {settle} = await send('hi', {
            message: assistantMessage(92, 'Older view'), preferences_changed: false, context: {revision: sent},
        });
        act(() => setWorkspaceContext({organizationId: 4, organizationName: 'Other'}));
        settle();
        await screen.findByText('Older view');
        expect(screen.getByTestId('stale-context-note')).toHaveTextContent('Asked while viewing Acme');
    });

    test('actions render for the answered view and disable once the page moves on', async () => {
        await renderChat([]);
        act(() => setWorkspaceContext({surface: 'rankings'}));
        const revision = getWorkspaceSnapshot().contextRevision;
        const {settle} = await send('only remote', {
            message: assistantMessage(93, 'Here you go'), preferences_changed: false,
            context: {revision}, actions: [remoteAction],
        });
        settle();
        const button = await screen.findByRole('button', {name: 'Apply remote filter'});
        expect(button).toHaveAttribute('aria-disabled', 'false');
        act(() => setWorkspaceContext({surface: 'rankings', page: 2}));
        expect(screen.getByRole('button', {name: 'Apply remote filter'})).toHaveAttribute('aria-disabled', 'true');
        expect(screen.getByTestId('assistant-actions-stale')).toHaveTextContent('This suggestion was for an earlier view.');
    });

    test('open_company actions use the name from the reply result cards', async () => {
        await renderChat([]);
        act(() => setWorkspaceContext({surface: 'rankings'}));
        const revision = getWorkspaceSnapshot().contextRevision;
        const {settle} = await send('open acme', {
            message: assistantMessage(94, 'Found it', false, {organizations: [{id: 8, name: 'Acme', url: '/?company=8'}]}),
            preferences_changed: false, context: {revision},
            actions: [{type: 'open_company', organization_id: 8}],
        });
        settle();
        expect(await screen.findByRole('button', {name: 'Open Acme'})).toBeInTheDocument();
    });

    test('invalid_context: the turn is resent once without the context, so the view never blocks sending', async () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        await renderChat([]);
        act(() => setWorkspaceContext({surface: 'rankings', page: 2}));
        const mock = global.fetch as jest.Mock;
        mock.mockResolvedValueOnce(jsonResponse(
            {error: {type: 'invalid_context', message: "Invalid page context: {'x': 1}", request_id: 'r1'}}, 400));
        mock.mockResolvedValueOnce(jsonResponse({message: assistantMessage(95, 'Answered'), preferences_changed: false}, 201));
        fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'hello'}});
        fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
        await screen.findByText('Answered');
        const bodies = postBodies(mock, messageUrl());
        expect(bodies).toHaveLength(2);
        expect(bodies[0]).toHaveProperty('context');
        expect(bodies[1]).not.toHaveProperty('context');
        expect(bodies[1].idempotency_key).toBe(bodies[0].idempotency_key);
        expect(screen.getAllByText('hello')).toHaveLength(1);
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        expect(screen.queryByTestId('assistant-actions')).not.toBeInTheDocument();
        expect(warn).toHaveBeenCalledTimes(1);
        // The next send carries the context again.
        mock.mockResolvedValueOnce(jsonResponse({message: assistantMessage(96, 'Again'), preferences_changed: false}, 201));
        fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'more'}});
        fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
        await screen.findByText('Again');
        expect(postBodies(mock, messageUrl()).pop()).toHaveProperty('context');
    });

    test('invalid_context with no context to drop shows plain words, never the serializer dump', async () => {
        await renderChat([]);
        const mock = global.fetch as jest.Mock;
        mock.mockResolvedValueOnce(jsonResponse(
            {error: {type: 'invalid_context', message: "Invalid page context: {'x': 1}", request_id: 'r1'}}, 400));
        fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'hello'}});
        fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
        const alert = await screen.findByRole('alert');
        expect(alert).toHaveTextContent('Your message was not sent.');
        expect(alert).not.toHaveTextContent(/Invalid page context/);
        expect(postBodies(mock, messageUrl())).toHaveLength(1);
        expect(screen.getByLabelText('Message')).toHaveValue('hello');
    });

    test('an open_company action for a company the reply does not name is dropped', async () => {
        await renderChat([]);
        act(() => setWorkspaceContext({surface: 'rankings'}));
        const revision = getWorkspaceSnapshot().contextRevision;
        const {settle} = await send('open one', {
            message: assistantMessage(97, 'Here', false, {organizations: [{id: 8, name: 'Acme', url: '/?company=8'}]}),
            preferences_changed: false, context: {revision},
            actions: [{type: 'open_company', organization_id: 99}, {type: 'open_company', organization_id: 8}],
        });
        settle();
        expect(await screen.findByRole('button', {name: 'Open Acme'})).toBeInTheDocument();
        expect(screen.getAllByTestId('assistant-action-open_company')).toHaveLength(1);
    });

    test('an open_company action names the company the question was asked from', async () => {
        await renderChat([]);
        act(() => setWorkspaceContext({surface: 'company', organizationId: 3, organizationName: 'Acme'}));
        const revision = getWorkspaceSnapshot().contextRevision;
        const {settle} = await send('open it', {
            message: assistantMessage(95, 'Sure'), preferences_changed: false, context: {revision},
            actions: [{type: 'open_company', organization_id: 3}],
        });
        settle();
        expect(await screen.findByRole('button', {name: 'Open Acme'})).toBeInTheDocument();
    });

    test('a reply without a context echo never renders actions', async () => {
        await renderChat([]);
        act(() => setWorkspaceContext({surface: 'rankings'}));
        const {settle} = await send('only remote', {
            message: assistantMessage(96, 'No echo'), preferences_changed: false, actions: [remoteAction],
        });
        settle();
        await screen.findByText('No echo');
        expect(screen.queryByTestId('assistant-actions')).not.toBeInTheDocument();
    });

    test('hostile actions are dropped and the reply still renders', async () => {
        await renderChat([]);
        act(() => setWorkspaceContext({surface: 'rankings'}));
        const revision = getWorkspaceSnapshot().contextRevision;
        const {settle} = await send('x', {
            message: assistantMessage(97, 'Still here'), preferences_changed: false, context: {revision},
            actions: [
                {type: 'navigate', url: 'javascript:alert(1)'},
                {type: 'compare_companies', organization_ids: [1, 2]},
                {type: 'open_company', organization_id: 'DROP'},
            ],
        });
        settle();
        await screen.findByText('Still here');
        expect(screen.queryByTestId('assistant-actions')).not.toBeInTheDocument();
    });

    test('a reloaded transcript shows past replies without actions', async () => {
        await renderChat([userMessage('only remote'), assistantMessage(98, 'Earlier reply')]);
        await screen.findByText('Earlier reply');
        expect(screen.queryByTestId('assistant-actions')).not.toBeInTheDocument();
    });

    test('an account switch purge drops the rendered actions and their reply', async () => {
        await renderChat([]);
        act(() => setWorkspaceContext({surface: 'rankings'}));
        const revision = getWorkspaceSnapshot().contextRevision;
        const first = await send('only remote', {
            message: assistantMessage(99, 'First'), preferences_changed: false,
            context: {revision}, actions: [remoteAction],
        });
        first.settle();
        await screen.findByRole('button', {name: 'Apply remote filter'});
        act(() => { document.dispatchEvent(new CustomEvent('crank:private-state-purged')); });
        await waitFor(() => expect(screen.queryByTestId('assistant-actions')).not.toBeInTheDocument());
        expect(screen.queryByText('First')).not.toBeInTheDocument();
    });

    // A response whose body read is held open: the fetch has resolved (abort()
    // can no longer stop it) and the component is awaiting res.json().
    function heldJsonResponse(payload: unknown, status: number) {
        let release: () => void = () => {};
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const res = jsonResponse(payload, status);
        const realJson = res.json.bind(res);
        const json = jest.fn(() => gate.then(() => realJson()));
        res.json = json;
        return {res, json, release: () => release()};
    }

    async function purgeWhileBodyIsRead(text: string, payload: unknown, status: number) {
        const mock = global.fetch as jest.Mock;
        const settle = holdNextFetch(mock);
        fireEvent.change(screen.getByLabelText('Message'), {target: {value: text}});
        fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
        const key = await postedKeyAfterSend(mock);
        const held = heldJsonResponse(payload, status);
        settle(held.res);
        await waitFor(() => expect(held.json).toHaveBeenCalled());
        // The purge lands mid-read; the next account's resume answers empty.
        mock.mockResolvedValueOnce(jsonResponse(emptyConversation(43)));
        act(() => { document.dispatchEvent(new CustomEvent('crank:private-state-purged')); });
        await waitFor(() => expect(mock.mock.calls.some(([url]) => String(url) === '/api/agent/conversations/')).toBe(true));
        const callsAtPurge = mock.mock.calls.length;
        await act(async () => {
            held.release();
            await new Promise((resolve) => setTimeout(resolve, 0));
        });
        return {mock, key, callsAtPurge};
    }

    test.each([
        ['invalid_context', 400],
        ['conversation_closed', 409],
    ])('a purge while the %s error body is read resends nothing and writes nothing', async (type, status) => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        await renderChat([]);
        act(() => setWorkspaceContext({surface: 'rankings', page: 2}));
        const {mock, key, callsAtPurge} = await purgeWhileBodyIsRead(
            'previous account question',
            {error: {type, message: 'Rejected', request_id: 'r1'}},
            status,
        );
        // No resend, no switch to the new session's conversation.
        expect(mock.mock.calls.length).toBe(callsAtPurge);
        expect(postBodies(mock, messageUrl())).toHaveLength(1);
        expect(postBodies(mock, '/api/agent/conversations/43/')).toHaveLength(0);
        // Nothing of the previous account reaches the purged view or storage.
        expect(screen.queryByText('previous account question')).not.toBeInTheDocument();
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        expect(screen.queryByTestId('retry-button')).not.toBeInTheDocument();
        expect(screen.getByLabelText('Message')).toHaveValue('');
        expect(window.localStorage.getItem(inflightKeyFor(42, key))).toBeNull();
        expect(Object.keys(window.localStorage).filter((k) => k.startsWith('crank:jobsearch:inflight:'))).toEqual([]);
        expect(warn).not.toHaveBeenCalled();
    });

    test('a reply read after a purge renders neither the reply nor its actions', async () => {
        await renderChat([]);
        act(() => setWorkspaceContext({surface: 'rankings'}));
        const revision = getWorkspaceSnapshot().contextRevision;
        await purgeWhileBodyIsRead('only remote', {
            message: assistantMessage(99, 'Late reply'), preferences_changed: false,
            context: {revision}, actions: [remoteAction],
        }, 201);
        expect(screen.queryByText('Late reply')).not.toBeInTheDocument();
        expect(screen.queryByTestId('assistant-actions')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'Apply remote filter'})).not.toBeInTheDocument();
    });

    test('a purge drops the stored actions, not only the messages that show them', async () => {
        await renderChat([]);
        act(() => setWorkspaceContext({surface: 'rankings'}));
        const revision = getWorkspaceSnapshot().contextRevision;
        const first = await send('only remote', {
            message: assistantMessage(99, 'First'), preferences_changed: false,
            context: {revision}, actions: [remoteAction],
        });
        first.settle();
        await screen.findByRole('button', {name: 'Apply remote filter'});
        // The next session's transcript reuses the message id: only clearing
        // the actions themselves keeps the old buttons off it.
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(
            emptyConversation(43, [userMessage('other question'), assistantMessage(99, 'Other account reply')]),
        ));
        act(() => { document.dispatchEvent(new CustomEvent('crank:private-state-purged')); });
        await screen.findByText('Other account reply');
        expect(screen.queryByTestId('assistant-actions')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'Apply remote filter'})).not.toBeInTheDocument();
    });

    test('an account switch purge also clears the sent-context snapshots', async () => {
        const snapshotMaps = new Set<Map<string, unknown>>();
        const realSet = Map.prototype.set;
        jest.spyOn(Map.prototype, 'set').mockImplementation(function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
            if (value && typeof value === 'object' && 'contextRevision' in (value as object)) {
                snapshotMaps.add(this as Map<string, unknown>);
            }
            return realSet.call(this, key, value);
        });
        await renderChat([]);
        act(() => setWorkspaceContext({surface: 'rankings'}));
        const first = await send('only remote', {
            message: assistantMessage(99, 'First'), preferences_changed: false,
            context: {revision: getWorkspaceSnapshot().contextRevision}, actions: [remoteAction],
        });
        first.settle();
        await screen.findByRole('button', {name: 'Apply remote filter'});
        expect(snapshotMaps.size).toBeGreaterThan(0);
        expect([...snapshotMaps].some((m) => m.size > 0)).toBe(true);
        act(() => { document.dispatchEvent(new CustomEvent('crank:private-state-purged')); });
        await waitFor(() => expect(screen.queryByTestId('assistant-actions')).not.toBeInTheDocument());
        expect([...snapshotMaps].every((m) => m.size === 0)).toBe(true);
    });

    test.each([
        ['start a new conversation', startNewConversation, () => jsonResponse(emptyConversation(7))],
        ['delete the conversation', deleteConversation, () => jsonResponse({deleted: true})],
    ])('%s clears the sent-context snapshots', async (_label, act_, response) => {
        const snapshotMaps = new Set<Map<string, unknown>>();
        const realSet = Map.prototype.set;
        jest.spyOn(Map.prototype, 'set').mockImplementation(function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
            if (value && typeof value === 'object' && 'contextRevision' in (value as object)) {
                snapshotMaps.add(this as Map<string, unknown>);
            }
            return realSet.call(this, key, value);
        });
        await renderChat([]);
        const sent = await send('hello', {message: assistantMessage(120, 'Hi'), preferences_changed: false});
        sent.settle();
        await screen.findByText('Hi');
        expect([...snapshotMaps].some((m) => m.size > 0)).toBe(true);
        (global.fetch as jest.Mock).mockResolvedValueOnce(response());
        act_();
        await waitFor(() => expect(screen.queryByText('Hi')).not.toBeInTheDocument());
        expect([...snapshotMaps].every((m) => m.size === 0)).toBe(true);
    });
});

describe('preference notices in the transcript (issue #483)', () => {
    beforeEach(() => {
        resetWorkspaceForTests();
        window.localStorage.clear();
        global.fetch = jest.fn();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    const undoToken = {expected_revision: 3, document: {notes: ''}};
    const changes = [{path: 'notes', old: '', new: 'prefers remote-first teams'}];
    const proposal = {
        id: 'prop-483', scope: 'account', changes, change_count: 1, base_revision: 2, unsupported_criteria: [],
        token: {patch: {set: {notes: 'prefers remote-first teams'}}, scope: 'account', base_revision: 2},
    };
    const log = () => screen.getByRole('log');
    // The element of the log that comes right before the notice.
    const beforeNotice = () => screen.getByTestId('transcript-notice').previousElementSibling as HTMLElement;

    async function sendTurn(text: string, payload: object) {
        (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(payload, 201));
        fireEvent.change(screen.getByLabelText('Message'), {target: {value: text}});
        fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
    }

    async function withProposal(history: ChatMessage[] = []) {
        await renderChat(history);
        await sendTurn('only remote', {
            message: assistantMessage(9, 'I suggest these updates.', false),
            preferences_changed: false, preference_proposal: proposal,
        });
        await screen.findByTestId('preference-proposal-notice');
    }

    test('the proposal is in the log, right after the reply that made it', async () => {
        await withProposal();
        const notice = screen.getByTestId('preference-proposal-notice');
        expect(log()).toContainElement(notice);
        expect(screen.getByTestId('transcript-notice')).toContainElement(notice);
        expect(beforeNotice()).toHaveAttribute('aria-label', 'Assistant message');
        expect(beforeNotice()).toHaveTextContent('I suggest these updates.');
        expect(log()).toHaveAttribute('data-notice-anchor', '9');
        // Nothing above the transcript any more.
        expect(screen.getByTestId('job-search-chat').querySelector('.card-body > [data-testid="preference-proposal-notice"]')).toBeNull();
    });

    test('a proposal stays under its reply while later turns follow it', async () => {
        await withProposal();
        await sendTurn('and what else?', {message: assistantMessage(11, 'Nothing else.'), preferences_changed: false});
        await screen.findByText('Nothing else.');
        expect(beforeNotice()).toHaveTextContent('I suggest these updates.');
        expect(screen.getByTestId('transcript-notice').nextElementSibling).toHaveAttribute('aria-label', 'Your message');
    });

    test('the plain banner is in the log after the reply that changed preferences', async () => {
        await renderChat();
        await sendTurn('I need remote', {message: assistantMessage(5, 'Noted.'), preferences_changed: true});
        const banner = await screen.findByRole('status', {name: 'Preference update'});
        expect(log()).toContainElement(banner);
        expect(beforeNotice()).toHaveTextContent('Noted.');
    });

    test('a history that reports a change puts the banner after the last reply', async () => {
        (global.fetch as jest.Mock).mockResolvedValueOnce(statusResponse('ready'));
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({
            ...emptyConversation(42, [
                assistantMessage(1, 'first'), userMessage('second'), assistantMessage(3, 'third'), userMessage('fourth'),
            ]),
            preferences_changed: true,
        }));
        render(<JobSearchChat/>);
        const banner = await screen.findByRole('status', {name: 'Preference update'});
        expect(log()).toContainElement(banner);
        expect(beforeNotice()).toHaveTextContent('third');
        expect(log()).toHaveAttribute('data-notice-anchor', '3');
    });

    test('the search-only confirmation is in the log under the reply', async () => {
        await withProposal();
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({
            applied: false, scope: 'search', matches: {job_matches: [{listing_id: 1}], organization_matches: []},
        }));
        fireEvent.click(screen.getByTestId('preference-proposal-search-only-button'));
        const applied = await screen.findByTestId('preference-search-applied');
        expect(log()).toContainElement(applied);
        expect(beforeNotice()).toHaveTextContent('I suggest these updates.');
    });

    test('the applied notice and the undone notice are in the log under the reply', async () => {
        await withProposal();
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({applied: true, scope: 'account', revision: 3, changes, undo: undoToken}));
        fireEvent.click(screen.getByTestId('preference-apply-button'));
        const applied = await screen.findByTestId('preference-change-notice');
        expect(log()).toContainElement(applied);
        expect(beforeNotice()).toHaveTextContent('I suggest these updates.');
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({undone: true, revision: 4, changes: []}));
        fireEvent.click(screen.getByTestId('preference-undo-button'));
        const undone = await screen.findByTestId('preference-change-undone');
        expect(log()).toContainElement(undone);
        expect(beforeNotice()).toHaveTextContent('I suggest these updates.');
    });

    test('an apply failure and an undo failure show inside the transcript', async () => {
        await withProposal();
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({error: {type: 'server_error', message: 'Apply broke.'}}, 500));
        fireEvent.click(screen.getByTestId('preference-apply-button'));
        expect(log()).toContainElement(await screen.findByTestId('preference-proposal-error'));
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({applied: true, scope: 'account', revision: 3, changes, undo: undoToken}));
        fireEvent.click(screen.getByTestId('preference-apply-button'));
        await screen.findByTestId('preference-change-notice');
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({error: {type: 'server_error', message: 'Undo broke.'}}, 500));
        fireEvent.click(screen.getByTestId('preference-undo-button'));
        expect(log()).toContainElement(await screen.findByTestId('preference-undo-error'));
    });

    test('a reconcile that reports a change anchors the banner under the last reply', async () => {
        await renderChat([assistantMessage(1, 'ready')]);
        const mock = global.fetch as jest.Mock;
        mock.mockResolvedValueOnce(statusResponse('ready'));
        mock.mockResolvedValueOnce(new Response('plain text error', {status: 500}));
        // The check that follows finds the turn on the server, with the change its reply made.
        mock.mockImplementationOnce(async () => jsonResponse({
            ...emptyConversation(42, [
                assistantMessage(1, 'ready'),
                {...userMessage('boom'), id: 2, idempotency_key: lastPostedKey(mock), delivery_state: 'completed'},
                assistantMessage(3, 'Saved that.', true),
            ]),
            preferences_changed: true,
        }));
        fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'boom'}});
        fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
        const banner = await screen.findByRole('status', {name: 'Preference update'});
        expect(log()).toContainElement(banner);
        expect(beforeNotice()).toHaveTextContent('Saved that.');
        expect(log()).toHaveAttribute('data-notice-anchor', '3');
    });

    test('dismissing the search-only confirmation removes it and its anchor', async () => {
        await withProposal();
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({
            applied: false, scope: 'search', matches: {job_matches: [], organization_matches: []},
        }));
        fireEvent.click(screen.getByTestId('preference-proposal-search-only-button'));
        await screen.findByTestId('preference-search-applied');
        fireEvent.click(screen.getByRole('button', {name: 'Dismiss search filter notice'}));
        await waitFor(() => expect(screen.queryByTestId('transcript-notice')).not.toBeInTheDocument());
        expect(log()).not.toHaveAttribute('data-notice-anchor');
    });

    test('the live announcement stays on the newest article, not on a notice after it', async () => {
        await withProposal();
        const articles = log().querySelectorAll(':scope > article');
        expect(articles[articles.length - 1]).toHaveAttribute('aria-live', 'polite');
        expect(screen.getByTestId('transcript-notice')).not.toHaveAttribute('aria-live');
    });

    test('dismissing the last notice drops the anchor with it', async () => {
        await withProposal();
        fireEvent.click(screen.getByTestId('preference-proposal-dismiss-button'));
        await waitFor(() => expect(screen.queryByTestId('transcript-notice')).not.toBeInTheDocument());
        expect(log()).not.toHaveAttribute('data-notice-anchor');
    });

    test('the notice shows in the content key, so a following reader ends with it in view', async () => {
        await renderChat([assistantMessage(1, 'hello')]);
        const keyOf = () => {
            const calls = (useTranscriptScroll as jest.Mock).mock.calls;
            return calls[calls.length - 1][0].contentKey as string;
        };
        const before = keyOf();
        await sendTurn('only remote', {
            message: assistantMessage(9, 'I suggest these updates.', false),
            preferences_changed: false, preference_proposal: proposal,
        });
        await screen.findByTestId('preference-proposal-notice');
        expect(keyOf()).not.toBe(before);
        expect(keyOf().split('|')[4]).toMatch(/^9\.true\.idle/);
    });

    test('a purge leaves no notice and no anchor', async () => {
        await withProposal();
        (global.fetch as jest.Mock).mockResolvedValue(jsonResponse(emptyConversation(55)));
        act(() => { document.dispatchEvent(new CustomEvent('crank:private-state-purged')); });
        await waitFor(() => expect(screen.queryByTestId('preference-proposal-notice')).not.toBeInTheDocument());
        expect(screen.queryByTestId('transcript-notice')).not.toBeInTheDocument();
        expect(log()).not.toHaveAttribute('data-notice-anchor');
    });

    test('New conversation and Delete leave no notice and no anchor', async () => {
        await withProposal();
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(43, [])));
        startNewConversation();
        await waitFor(() => expect(screen.getByTestId('empty-history')).toBeInTheDocument());
        expect(screen.queryByTestId('preference-proposal-notice')).not.toBeInTheDocument();
        expect(log()).not.toHaveAttribute('data-notice-anchor');

        await sendTurn('again', {
            message: assistantMessage(12, 'Another suggestion.', false),
            preferences_changed: false, preference_proposal: proposal,
        });
        await screen.findByTestId('preference-proposal-notice');
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({deleted: true}));
        deleteConversation();
        await waitFor(() => expect(screen.getByTestId('empty-history')).toBeInTheDocument());
        expect(screen.queryByTestId('preference-proposal-notice')).not.toBeInTheDocument();
        expect(log()).not.toHaveAttribute('data-notice-anchor');
    });

    const proposal2 = {
        id: 'prop-483-b', scope: 'account', changes: [{path: 'notes', old: '', new: 'second change'}], change_count: 1, base_revision: 3,
        unsupported_criteria: [], token: {patch: {set: {notes: 'second change'}}, scope: 'account', base_revision: 3},
    };
    const applyAnswer = {applied: true, scope: 'account', revision: 3, changes, undo: undoToken};
    const blocks = () => screen.getAllByTestId('transcript-notice');
    const lastKey = (name: 'noticeKey' | 'contentKey') => {
        const calls = (useTranscriptScroll as jest.Mock).mock.calls;
        return calls[calls.length - 1][0][name] as string;
    };

    async function applied() {
        await withProposal();
        (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(applyAnswer));
        fireEvent.click(screen.getByTestId('preference-apply-button'));
        await screen.findByTestId('preference-change-notice');
    }

    describe('every notice keeps its own anchor', () => {
        test('an applied notice stays under its reply when a later reply brings a proposal', async () => {
            await applied();
            await sendTurn('and then?', {
                message: assistantMessage(11, 'Another suggestion.'), preferences_changed: false, preference_proposal: proposal2,
            });
            await screen.findByTestId('preference-proposal-notice');
            expect(blocks()).toHaveLength(2);
            expect(within(blocks()[0]).getByTestId('preference-change-notice')).toBeInTheDocument();
            expect(blocks()[0].previousElementSibling).toHaveTextContent('I suggest these updates.');
            expect(within(blocks()[1]).getByTestId('preference-proposal-notice')).toBeInTheDocument();
            expect(blocks()[1].previousElementSibling).toHaveTextContent('Another suggestion.');
            expect(log()).toHaveAttribute('data-notice-anchor', '11 9');
        });

        test('an undone notice stays under its reply when a later reply brings a proposal', async () => {
            await applied();
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({undone: true, revision: 4, changes: []}));
            fireEvent.click(screen.getByTestId('preference-undo-button'));
            await screen.findByTestId('preference-change-undone');
            await sendTurn('and then?', {
                message: assistantMessage(11, 'Another suggestion.'), preferences_changed: false, preference_proposal: proposal2,
            });
            await screen.findByTestId('preference-proposal-notice');
            expect(within(blocks()[0]).getByTestId('preference-change-undone')).toBeInTheDocument();
            expect(blocks()[0].previousElementSibling).toHaveTextContent('I suggest these updates.');
            expect(blocks()[1].previousElementSibling).toHaveTextContent('Another suggestion.');
        });

        test('a search-only confirmation stays under its reply when a later reply brings a proposal', async () => {
            await withProposal();
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({
                applied: false, scope: 'search', matches: {job_matches: [], organization_matches: []},
            }));
            fireEvent.click(screen.getByTestId('preference-proposal-search-only-button'));
            await screen.findByTestId('preference-search-applied');
            await sendTurn('and then?', {
                message: assistantMessage(11, 'Another suggestion.'), preferences_changed: false, preference_proposal: proposal2,
            });
            await screen.findByTestId('preference-proposal-notice');
            // A new proposal replaces the confirmation, as before; the anchor goes with it.
            expect(blocks()).toHaveLength(1);
            expect(blocks()[0].previousElementSibling).toHaveTextContent('Another suggestion.');
            expect(log()).toHaveAttribute('data-notice-anchor', '11');
        });

        test('an open proposal stays under its reply when a later reply reports a change', async () => {
            await withProposal();
            await sendTurn('save it directly', {message: assistantMessage(11, 'I saved that.', true), preferences_changed: true});
            await screen.findByRole('status', {name: 'Preference update'});
            expect(within(blocks()[0]).getByTestId('preference-proposal-notice')).toBeInTheDocument();
            expect(blocks()[0].previousElementSibling).toHaveTextContent('I suggest these updates.');
            expect(blocks()[1].previousElementSibling).toHaveTextContent('I saved that.');
            // The banner's own anchor holds: a later plain reply does not drag it along.
            await sendTurn('anything else?', {message: assistantMessage(13, 'No.'), preferences_changed: false});
            await screen.findByText('No.');
            expect(blocks()[1].previousElementSibling).toHaveTextContent('I saved that.');
            expect(log()).toHaveAttribute('data-notice-anchor', '9 11');
        });

        test('the notice identity moves when a proposal replaces an open one under a later reply, and not for a change inside it', async () => {
            await withProposal();
            const first = lastKey('noticeKey');
            expect(first).toBe('proposal@9');
            // A failed Apply is a change inside the same notice.
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({error: {type: 'server_error', message: 'Apply broke.'}}, 500));
            fireEvent.click(screen.getByTestId('preference-apply-button'));
            await screen.findByTestId('preference-proposal-error');
            expect(lastKey('noticeKey')).toBe(first);
            expect(lastKey('contentKey')).not.toBe('');
            // A second proposal under a later reply, while the first is still open.
            await sendTurn('and then?', {
                message: assistantMessage(11, 'Another suggestion.'), preferences_changed: false, preference_proposal: proposal2,
            });
            await screen.findByText('Another suggestion.');
            expect(lastKey('noticeKey')).toBe('proposal@11');
        });

        test('the identity tells the applied notice from the undone one', async () => {
            await applied();
            expect(lastKey('noticeKey')).toBe('changes@9');
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({undone: true, revision: 4, changes: []}));
            fireEvent.click(screen.getByTestId('preference-undo-button'));
            await screen.findByTestId('preference-change-undone');
            expect(lastKey('noticeKey')).toBe('undone@9');
        });
    });

    describe('New conversation and Delete clear every kind of notice', () => {
        const toApplied = applied;
        const toSearchOnly = async () => {
            await withProposal();
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({
                applied: false, scope: 'search', matches: {job_matches: [], organization_matches: []},
            }));
            fireEvent.click(screen.getByTestId('preference-proposal-search-only-button'));
            await screen.findByTestId('preference-search-applied');
        };
        const toUndone = async () => {
            await applied();
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({undone: true, revision: 4, changes: []}));
            fireEvent.click(screen.getByTestId('preference-undo-button'));
            await screen.findByTestId('preference-change-undone');
        };
        const toBanner = async () => {
            await renderChat();
            await sendTurn('I need remote', {message: assistantMessage(5, 'Noted.'), preferences_changed: true});
            await screen.findByRole('status', {name: 'Preference update'});
        };

        test.each([
            ['an applied notice', toApplied],
            ['a search-only confirmation', toSearchOnly],
            ['an undone notice', toUndone],
            ['the plain banner', toBanner],
        ])('%s does not survive New conversation, nor the next reply', async (_label, reach) => {
            await reach();
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(emptyConversation(43, [])));
            startNewConversation();
            await waitFor(() => expect(screen.getByTestId('empty-history')).toBeInTheDocument());
            expect(screen.queryByTestId('transcript-notice')).not.toBeInTheDocument();
            expect(log()).not.toHaveAttribute('data-notice-anchor');
            await sendTurn('hello again', {message: assistantMessage(30, 'Hello.'), preferences_changed: false});
            await screen.findByText('Hello.');
            expect(screen.queryByTestId('transcript-notice')).not.toBeInTheDocument();
        });

        test.each([
            ['an applied notice', toApplied],
            ['a search-only confirmation', toSearchOnly],
            ['an undone notice', toUndone],
            ['the plain banner', toBanner],
        ])('%s does not survive Delete', async (_label, reach) => {
            await reach();
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({deleted: true}));
            deleteConversation();
            await waitFor(() => expect(screen.getByTestId('empty-history')).toBeInTheDocument());
            expect(screen.queryByTestId('transcript-notice')).not.toBeInTheDocument();
            expect(log()).not.toHaveAttribute('data-notice-anchor');
        });
    });

    describe('an answer that lands after the view it was asked for is gone', () => {
        test.each([
            ['Apply', 'New conversation', startNewConversation, () => jsonResponse(emptyConversation(43, []))],
            ['Apply', 'Delete', deleteConversation, () => jsonResponse({deleted: true})],
        ])('%s answered after %s shows no notice', async (_what, _how, leave, response) => {
            await withProposal();
            const mock = global.fetch as jest.Mock;
            const settle = holdNextFetch(mock);
            fireEvent.click(screen.getByTestId('preference-apply-button'));
            mock.mockResolvedValueOnce(response());
            leave();
            await waitFor(() => expect(screen.getByTestId('empty-history')).toBeInTheDocument());
            await act(async () => { settle(jsonResponse(applyAnswer)); });
            expect(screen.queryByTestId('preference-change-notice')).not.toBeInTheDocument();
            expect(screen.queryByTestId('transcript-notice')).not.toBeInTheDocument();
            expect(log()).not.toHaveAttribute('data-notice-anchor');
        });

        test('a failed Apply answered after New conversation is dropped', async () => {
            await withProposal();
            const mock = global.fetch as jest.Mock;
            const settle = holdNextFetch(mock);
            fireEvent.click(screen.getByTestId('preference-apply-button'));
            mock.mockResolvedValueOnce(jsonResponse(emptyConversation(43, [])));
            startNewConversation();
            await waitFor(() => expect(screen.getByTestId('empty-history')).toBeInTheDocument());
            await act(async () => { settle(jsonResponse({error: {type: 'server_error', message: 'Apply broke.'}}, 500)); });
            expect(screen.queryByTestId('preference-proposal-error')).not.toBeInTheDocument();
            expect(screen.queryByTestId('transcript-notice')).not.toBeInTheDocument();
        });

        test('an Undo answered after New conversation shows no undone notice', async () => {
            await applied();
            const mock = global.fetch as jest.Mock;
            const settle = holdNextFetch(mock);
            fireEvent.click(screen.getByTestId('preference-undo-button'));
            mock.mockResolvedValueOnce(jsonResponse(emptyConversation(43, [])));
            startNewConversation();
            await waitFor(() => expect(screen.getByTestId('empty-history')).toBeInTheDocument());
            await act(async () => { settle(jsonResponse({undone: true, revision: 4, changes: []})); });
            expect(screen.queryByTestId('preference-change-undone')).not.toBeInTheDocument();
            expect(screen.queryByTestId('transcript-notice')).not.toBeInTheDocument();
        });

        test('an Apply or Undo answered in the same conversation still shows its notice', async () => {
            await applied();
            expect(screen.getByTestId('preference-change-notice')).toBeInTheDocument();
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({undone: true, revision: 4, changes: []}));
            fireEvent.click(screen.getByTestId('preference-undo-button'));
            expect(await screen.findByTestId('preference-change-undone')).toBeInTheDocument();
        });
    });

    describe('a reconcile answer that lands after the view it was asked for is gone (the leak predates this PR)', () => {
        const oldHistory = (preferencesChanged: boolean) => ({
            ...emptyConversation(42, [
                assistantMessage(1, 'Old account reply.'),
                {...userMessage('q1'), id: 2, idempotency_key: 'k-old', delivery_state: 'completed'},
                assistantMessage(3, 'Old account saved prefs.', preferencesChanged),
            ]),
            preferences_changed: preferencesChanged,
        });

        test('after an account switch the new account keeps its own conversation, with no banner and no anchor', async () => {
            await renderChat([assistantMessage(1, 'Old account reply.')]);
            const mock = global.fetch as jest.Mock;
            mock.mockResolvedValueOnce(statusResponse('ready'));
            mock.mockResolvedValueOnce(jsonResponse({error: {type: 'turn_in_progress', message: 'Another tab is running this turn.'}}, 409));
            const settle = holdNextFetch(mock);
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'q1'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            await waitFor(() => expect(mock.mock.calls.filter(([url]) => String(url) === '/api/agent/conversations/42/').length).toBe(2));
            // The account switch: the purge, then the new account's own conversation.
            mock.mockResolvedValue(jsonResponse(emptyConversation(55, [assistantMessage(70, 'New account reply.')])));
            act(() => { document.dispatchEvent(new CustomEvent('crank:private-state-purged')); });
            await screen.findByText('New account reply.');
            await act(async () => { settle(jsonResponse(oldHistory(true))); });
            expect(screen.getByText('New account reply.')).toBeInTheDocument();
            expect(screen.queryByText('Old account saved prefs.')).not.toBeInTheDocument();
            expect(screen.queryByRole('status', {name: 'Preference update'})).not.toBeInTheDocument();
            expect(screen.queryByTestId('transcript-notice')).not.toBeInTheDocument();
            expect(log()).not.toHaveAttribute('data-notice-anchor');
        });

        test('after a purge that resumes the same conversation id the old answer is still dropped (the purge epoch)', async () => {
            await renderChat([assistantMessage(1, 'Old account reply.')]);
            const mock = global.fetch as jest.Mock;
            mock.mockResolvedValueOnce(statusResponse('ready'));
            mock.mockResolvedValueOnce(jsonResponse({error: {type: 'turn_in_progress', message: 'Another tab is running this turn.'}}, 409));
            const settle = holdNextFetch(mock);
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'q1'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            await waitFor(() => expect(mock.mock.calls.filter(([url]) => String(url) === '/api/agent/conversations/42/').length).toBe(2));
            mock.mockResolvedValue(jsonResponse(emptyConversation(42, [assistantMessage(70, 'Fresh after the purge.')])));
            act(() => { document.dispatchEvent(new CustomEvent('crank:private-state-purged')); });
            await screen.findByText('Fresh after the purge.');
            await act(async () => { settle(jsonResponse(oldHistory(true))); });
            expect(screen.getByText('Fresh after the purge.')).toBeInTheDocument();
            expect(screen.queryByText('Old account saved prefs.')).not.toBeInTheDocument();
            expect(screen.queryByRole('status', {name: 'Preference update'})).not.toBeInTheDocument();
            expect(log()).not.toHaveAttribute('data-notice-anchor');
        });

        test('after New conversation the new conversation stays empty', async () => {
            const pendingTurn = {...userMessage('q1'), id: 2, idempotency_key: 'k-old', delivery_state: 'pending' as const};
            await renderChat([assistantMessage(1, 'Old account reply.'), pendingTurn]);
            const mock = global.fetch as jest.Mock;
            const settle = holdNextFetch(mock);
            fireEvent.click(await screen.findByTestId('check-response-button'));
            mock.mockResolvedValueOnce(jsonResponse(emptyConversation(43, [])));
            startNewConversation();
            await waitFor(() => expect(screen.getByTestId('empty-history')).toBeInTheDocument());
            await act(async () => { settle(jsonResponse(oldHistory(true))); });
            expect(screen.getByTestId('empty-history')).toBeInTheDocument();
            expect(screen.queryByText('Old account saved prefs.')).not.toBeInTheDocument();
            expect(screen.queryByRole('status', {name: 'Preference update'})).not.toBeInTheDocument();
            expect(log()).not.toHaveAttribute('data-notice-anchor');
        });

        test('after Delete the view stays empty', async () => {
            const pendingTurn = {...userMessage('q1'), id: 2, idempotency_key: 'k-old', delivery_state: 'pending' as const};
            await renderChat([assistantMessage(1, 'Old account reply.'), pendingTurn]);
            const mock = global.fetch as jest.Mock;
            const settle = holdNextFetch(mock);
            fireEvent.click(await screen.findByTestId('check-response-button'));
            mock.mockResolvedValueOnce(jsonResponse({deleted: true}));
            deleteConversation();
            await waitFor(() => expect(screen.getByTestId('empty-history')).toBeInTheDocument());
            await act(async () => { settle(jsonResponse(oldHistory(true))); });
            expect(screen.getByTestId('empty-history')).toBeInTheDocument();
            expect(screen.queryByText('Old account saved prefs.')).not.toBeInTheDocument();
        });

        test('in the same conversation the answer is still adopted', async () => {
            const pendingTurn = {...userMessage('q1'), id: 2, idempotency_key: 'k-old', delivery_state: 'pending' as const};
            await renderChat([assistantMessage(1, 'Old account reply.'), pendingTurn]);
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse(oldHistory(true)));
            fireEvent.click(await screen.findByTestId('check-response-button'));
            expect(await screen.findByText('Old account saved prefs.')).toBeInTheDocument();
            expect(log()).toHaveAttribute('data-notice-anchor', '3');
        });
    });

    describe('a failed send belongs to the account that made it', () => {
        const oldHistory = emptyConversation(42, [assistantMessage(1, 'Old account reply.')]);
        type Settle = (outcome: Response | Error) => void;
        const failures: Array<[string, (settlePost: Settle) => void]> = [
            ['an error the server did not type (502)', (settlePost) => settlePost(new Response('plain text error', {status: 502}))],
            ['a network failure', (settlePost) => settlePost(new TypeError('Failed to fetch'))],
            ['a Stop', (settlePost) => {
                fireEvent.click(screen.getByTestId('stop-button'));
                settlePost(new DOMException('The operation was aborted.', 'AbortError'));
            }],
        ];
        const conversationGets = (mock: jest.Mock) => mock.mock.calls.filter(([url]) => String(url) === '/api/agent/conversations/42/').length;

        async function purgeWhileReconciling(fail: (settlePost: Settle) => void) {
            await renderChat([assistantMessage(1, 'Old account reply.')]);
            const mock = global.fetch as jest.Mock;
            mock.mockResolvedValueOnce(statusResponse('ready'));
            const settlePost = holdNextFetch(mock);
            const settleGet = holdNextFetch(mock);
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'old account private question'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            await postedKeyAfterSend(mock);
            const getsBefore = conversationGets(mock);
            fail(settlePost);
            await waitFor(() => expect(conversationGets(mock)).toBe(getsBefore + 1));
            // The account switch: the purge, then the new account's own conversation.
            mock.mockResolvedValue(jsonResponse(emptyConversation(55, [assistantMessage(70, 'New account reply.')])));
            act(() => { document.dispatchEvent(new CustomEvent('crank:private-state-purged')); });
            await screen.findByText('New account reply.');
            return {mock, settleGet};
        }

        const expectNothingOfTheOldAccount = (mock: jest.Mock) => {
            expect(screen.getByText('New account reply.')).toBeInTheDocument();
            expect(screen.queryByTestId('chat-error')).not.toBeInTheDocument();
            expect(screen.queryByTestId('retry-button')).not.toBeInTheDocument();
            expect(screen.queryByText('old account private question')).not.toBeInTheDocument();
            expect(screen.queryByText(/kept as a draft/)).not.toBeInTheDocument();
            expect(screen.getByLabelText('Message')).toHaveValue('');
            // The question was posted once, to its own conversation, and never again.
            expect(mock.mock.calls.filter(([, init]) => String((init as RequestInit | undefined)?.body ?? '').includes('old account private question'))).toHaveLength(1);
        };

        test.each(failures)('%s whose check lands after an account switch arms nothing in the new account', async (_label, fail) => {
            const {mock, settleGet} = await purgeWhileReconciling(fail);
            await act(async () => { settleGet(jsonResponse(oldHistory)); });
            expectNothingOfTheOldAccount(mock);
        });

        test('a check that finds the old conversation gone writes no error into the new account', async () => {
            const {mock, settleGet} = await purgeWhileReconciling(failures[0][1]);
            await act(async () => { settleGet(jsonResponse({error: {type: 'not_found', message: 'gone'}}, 404)); });
            expectNothingOfTheOldAccount(mock);
            expect(screen.queryByText(/no longer available/)).not.toBeInTheDocument();
        });

        test('in the same account the check still arms Retry, and Retry posts the message to its own conversation', async () => {
            await renderChat([assistantMessage(1, 'Old account reply.')]);
            const mock = global.fetch as jest.Mock;
            mock.mockResolvedValueOnce(statusResponse('ready'));
            mock.mockResolvedValueOnce(new Response('plain text error', {status: 502}));
            mock.mockImplementationOnce(async () => jsonResponse(emptyConversation(42, [
                assistantMessage(1, 'Old account reply.'),
                userTurn('my question', lastPostedKey(mock), 'failed', 2),
            ])));
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'my question'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            const retry = await screen.findByTestId('retry-button');
            const key = lastPostedKey(mock);
            mock.mockResolvedValueOnce(jsonResponse({message: assistantMessage(80, 'Answered.'), preferences_changed: false}, 201));
            fireEvent.click(retry);
            await screen.findByText('Answered.');
            const posts = postBodies(mock, messageUrl());
            expect(posts[posts.length - 1]).toMatchObject({content: 'my question', idempotency_key: key});
        });

        test('a Retry pressed in the instant after an account switch posts nothing', async () => {
            await renderChat([assistantMessage(1, 'Old account reply.')]);
            const mock = global.fetch as jest.Mock;
            mock.mockResolvedValueOnce(statusResponse('ready'));
            mock.mockResolvedValueOnce(jsonResponse({error: {type: 'server_error', message: 'Broke.'}}, 500));
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'old account private question'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            const retry = await screen.findByTestId('retry-button');
            const callsBefore = mock.mock.calls.length;
            // The click lands before the view has been redrawn without the button.
            const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
            document.dispatchEvent(new CustomEvent('crank:private-state-purged'));
            fireEvent.click(retry);
            quiet.mockRestore();
            await act(async () => { await Promise.resolve(); });
            expect(postBodies(mock, messageUrl()).filter((b) => b.content === 'old account private question')).toHaveLength(1);
            expect(mock.mock.calls.slice(callsBefore).some(([, init]) => String((init as RequestInit | undefined)?.body ?? '').includes('old account private question'))).toBe(false);
        });

        // A send waits on two requests that are not part of /chat/: the creation of
        // the conversation on the first message and the lookup after "conversation closed".
        const closed409 = () => jsonResponse({error: {type: 'conversation_closed', message: 'This conversation was reset or deleted while the assistant was responding.'}}, 409);
        const conversationPostsFor = (mock: jest.Mock, id: number) => mock.mock.calls.filter(([url]) => String(url) === `/api/agent/conversations/${id}/`);
        const storedFor = (id: number) => Object.keys(window.localStorage).filter((k) => new RegExp(`:${id}(:|$)`).test(k));
        const lookupPosts = (mock: jest.Mock) => mock.mock.calls.filter(([url, init]) => String(url) === '/api/agent/conversations/' && (init as RequestInit | undefined)?.method === 'POST');

        async function switchAccountWhile(request: () => Promise<void>) {
            const mock = global.fetch as jest.Mock;
            await request();
            // The account switch: the purge, then the new account's own conversation.
            mock.mockResolvedValue(jsonResponse(emptyConversation(55, [assistantMessage(70, 'New account reply.')])));
            act(() => { document.dispatchEvent(new CustomEvent('crank:private-state-purged')); });
            await screen.findByText('New account reply.');
            return mock;
        }

        function expectNewAccountUntouched(mock: jest.Mock, strayConversation: number) {
            expect(screen.getByText('New account reply.')).toBeInTheDocument();
            expect(screen.queryByText('Old account other tab reply.')).not.toBeInTheDocument();
            expect(screen.queryByTestId('chat-error')).not.toBeInTheDocument();
            expect(screen.queryByTestId('retry-button')).not.toBeInTheDocument();
            expect(screen.getByLabelText('Message')).toHaveValue('');
            expect(conversationPostsFor(mock, strayConversation)).toHaveLength(0);
            expect(conversationPostsFor(mock, 55)).toHaveLength(0);
            expect(storedFor(strayConversation)).toEqual([]);
            expect(storedFor(55)).toEqual([]);
        }

        // The stale answer must not leave the view half switched: the new account's next send goes to its own conversation.
        async function expectNewAccountCanSend(mock: jest.Mock) {
            mock.mockResolvedValueOnce(statusResponse('ready'));
            mock.mockResolvedValueOnce(jsonResponse({message: assistantMessage(90, 'New account answer.'), preferences_changed: false}, 201));
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'new account question'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            await screen.findByText('New account answer.');
            expect(postBodies(mock, '/api/agent/conversations/55/').map((b) => b.content)).toEqual(['new account question']);
        }

        test('a first-message conversation creation answered after an account switch writes nothing into the new account', async () => {
            const mock = global.fetch as jest.Mock;
            mock.mockResolvedValueOnce(statusResponse('ready'));
            mock.mockResolvedValueOnce(jsonResponse({}, 404));
            render(<JobSearchChat/>);
            await screen.findByTestId('empty-history');
            mock.mockResolvedValueOnce(statusResponse('ready'));
            let settleCreate: (outcome: Response | Error) => void = () => {};
            await switchAccountWhile(async () => {
                settleCreate = holdNextFetch(mock);
                fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'old account first question'}});
                fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
                await waitFor(() => expect(lookupPosts(mock)).toHaveLength(1));
            });
            await act(async () => { settleCreate(jsonResponse(emptyConversation(44, []))); });
            expectNewAccountUntouched(mock, 44);
            await expectNewAccountCanSend(mock);
            expect(screen.queryByText('old account first question')).not.toBeInTheDocument();
        });

        test('in the same account a first-message creation is still adopted and the question sent', async () => {
            const mock = global.fetch as jest.Mock;
            mock.mockResolvedValueOnce(statusResponse('ready'));
            mock.mockResolvedValueOnce(jsonResponse({}, 404));
            render(<JobSearchChat/>);
            await screen.findByTestId('empty-history');
            mock.mockResolvedValueOnce(statusResponse('ready'));
            mock.mockResolvedValueOnce(jsonResponse(emptyConversation(44, [])));
            mock.mockResolvedValueOnce(jsonResponse({message: assistantMessage(9, 'Answered.'), preferences_changed: false}, 201));
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'first question'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            await screen.findByText('Answered.');
            expect(postBodies(mock, '/api/agent/conversations/44/')).toHaveLength(1);
        });

        // The status check a send waits for before anything else (issue #457) is a third request outside /chat/.
        const sentAnywhere = (mock: jest.Mock, text: string) => mock.mock.calls.filter(([, init]) => String((init as RequestInit | undefined)?.body ?? '').includes(text));
        const statusCalls = (mock: jest.Mock) => mock.mock.calls.filter(([url]) => String(url).includes('assistant-status'));

        test('a pre-send status check answered after an account switch sends and creates nothing for a first message', async () => {
            const mock = global.fetch as jest.Mock;
            mock.mockResolvedValueOnce(statusResponse('ready'));
            mock.mockResolvedValueOnce(jsonResponse({}, 404));
            render(<JobSearchChat/>);
            await screen.findByTestId('empty-history');
            let settleStatus: (outcome: Response | Error) => void = () => {};
            await switchAccountWhile(async () => {
                settleStatus = holdNextFetch(mock);
                fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'old account first question'}});
                fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
                await waitFor(() => expect(statusCalls(mock)).toHaveLength(2));
            });
            await act(async () => { settleStatus(statusResponse('ready')); });
            await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
            expect(lookupPosts(mock)).toHaveLength(0);
            expect(sentAnywhere(mock, 'old account first question')).toHaveLength(0);
            expect(screen.queryByText('old account first question')).not.toBeInTheDocument();
            expectNewAccountUntouched(mock, 57);
            await expectNewAccountCanSend(mock);
        });

        test('a pre-send status check answered after an account switch posts nothing to the old conversation', async () => {
            await renderChat([assistantMessage(1, 'Old account reply.')]);
            const mock = global.fetch as jest.Mock;
            let settleStatus: (outcome: Response | Error) => void = () => {};
            await switchAccountWhile(async () => {
                settleStatus = holdNextFetch(mock);
                fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'old account private question'}});
                fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
                await waitFor(() => expect(statusCalls(mock)).toHaveLength(2));
            });
            await act(async () => { settleStatus(statusResponse('ready')); });
            await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
            expect(conversationPostsFor(mock, 42)).toHaveLength(0);
            expect(sentAnywhere(mock, 'old account private question')).toHaveLength(0);
            expect(screen.queryByText('old account private question')).not.toBeInTheDocument();
            expect(screen.queryByTestId('pending-turn')).not.toBeInTheDocument();
            expect(screen.getByText('New account reply.')).toBeInTheDocument();
            expect(screen.queryByTestId('chat-error')).not.toBeInTheDocument();
            expect(screen.getByLabelText('Message')).toHaveValue('');
            expect(storedFor(55)).toEqual([]);
            await expectNewAccountCanSend(mock);
        });

        test('in the same account a slow pre-send status check still lets the question go', async () => {
            await renderChat([assistantMessage(1, 'Old account reply.')]);
            const mock = global.fetch as jest.Mock;
            const settleStatus = holdNextFetch(mock);
            mock.mockResolvedValueOnce(jsonResponse({message: assistantMessage(80, 'Answered.'), preferences_changed: false}, 201));
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'my question'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            await act(async () => { settleStatus(statusResponse('ready')); });
            await screen.findByText('Answered.');
            expect(postBodies(mock, '/api/agent/conversations/42/').map((b) => b.content)).toEqual(['my question']);
        });

        async function sendClosedThenSwitchWhileLooking() {
            await renderChat([assistantMessage(1, 'Old account reply.')]);
            const mock = global.fetch as jest.Mock;
            mock.mockResolvedValueOnce(statusResponse('ready'));
            mock.mockResolvedValueOnce(closed409());
            let settleLookup: (outcome: Response | Error) => void = () => {};
            await switchAccountWhile(async () => {
                settleLookup = holdNextFetch(mock);
                fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'old account private question'}});
                fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
                await waitFor(() => expect(lookupPosts(mock)).toHaveLength(1));
            });
            return {mock, settleLookup};
        }

        test('a conversation lookup after "conversation closed" that answers after an account switch writes and replays nothing', async () => {
            const {mock, settleLookup} = await sendClosedThenSwitchWhileLooking();
            await act(async () => {
                settleLookup(jsonResponse(emptyConversation(43, [userMessage('old account other tab question'), assistantMessage(31, 'Old account other tab reply.')])));
            });
            expectNewAccountUntouched(mock, 43);
            await expectNewAccountCanSend(mock);
            expect(screen.queryByText('old account other tab question')).not.toBeInTheDocument();
            expect(screen.queryByText('old account private question')).not.toBeInTheDocument();
            expect(mock.mock.calls.filter(([, init]) => String((init as RequestInit | undefined)?.body ?? '').includes('old account private question'))).toHaveLength(1);
        });

        test('a conversation lookup after "conversation closed" that fails after an account switch arms no error and no Retry', async () => {
            const {mock, settleLookup} = await sendClosedThenSwitchWhileLooking();
            await act(async () => { settleLookup(jsonResponse({error: {type: 'service_error', message: 'nope'}}, 500)); });
            expectNewAccountUntouched(mock, 43);
            await expectNewAccountCanSend(mock);
            expect(screen.queryByText(/reset or deleted/)).not.toBeInTheDocument();
        });

        test('in the same account a failed lookup after "conversation closed" still shows the error with Retry', async () => {
            await renderChat([assistantMessage(1, 'Old account reply.')]);
            const mock = global.fetch as jest.Mock;
            mock.mockResolvedValueOnce(statusResponse('ready'));
            mock.mockResolvedValueOnce(closed409());
            mock.mockResolvedValueOnce(jsonResponse({}, 500));
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'my question'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            expect(await screen.findByText(/reset or deleted/)).toBeInTheDocument();
            expect(screen.getByTestId('retry-button')).toBeInTheDocument();
        });

        test('Retry posts nothing for a send made before a same-account re-login', async () => {
            // The typed error lands after the account re-signed in and the same conversation
            // came back: only the Retry comparison stops the old send from being replayed.
            await renderChat([assistantMessage(1, 'Old account reply.')]);
            const mock = global.fetch as jest.Mock;
            mock.mockResolvedValueOnce(statusResponse('ready'));
            const settlePost = holdNextFetch(mock);
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'old account private question'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            await postedKeyAfterSend(mock);
            mock.mockResolvedValue(jsonResponse(emptyConversation(42, [assistantMessage(1, 'Old account reply.')])));
            act(() => { document.dispatchEvent(new CustomEvent('crank:private-state-purged')); });
            await screen.findByText('Old account reply.');
            await act(async () => { settlePost(jsonResponse({error: {type: 'service_error', message: 'Broke.'}}, 500)); });
            fireEvent.click(screen.getByTestId('retry-button'));
            await act(async () => { await Promise.resolve(); });
            expect(postBodies(mock, messageUrl()).filter((b) => b.content === 'old account private question')).toHaveLength(1);
        });

        test('an uncertain failure whose check lands after a same-account re-login shows no error from the old send', async () => {
            await renderChat([assistantMessage(1, 'Reply one.')]);
            const mock = global.fetch as jest.Mock;
            mock.mockResolvedValueOnce(statusResponse('ready'));
            mock.mockResolvedValueOnce(new Response('plain text error', {status: 502}));
            const settleGet = holdNextFetch(mock);
            const getsBefore = conversationGets(mock);
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'my question'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            const key = await postedKeyAfterSend(mock);
            // The send's own POST and the check on its way both address this URL.
            await waitFor(() => expect(conversationGets(mock)).toBe(getsBefore + 2));
            const served = emptyConversation(42, [assistantMessage(1, 'Reply one.'), userTurn('my question', key, 'failed', 2)]);
            mock.mockResolvedValue(jsonResponse(served));
            act(() => { document.dispatchEvent(new CustomEvent('crank:private-state-purged')); });
            await screen.findByText('Reply one.');
            await act(async () => { settleGet(jsonResponse(served)); });
            expect(screen.queryByTestId('chat-error')).not.toBeInTheDocument();
            expect(screen.queryByTestId('retry-button')).not.toBeInTheDocument();
        });

        test('New conversation leaves no failed send to retry', async () => {
            await renderChat([assistantMessage(1, 'Old account reply.')]);
            const mock = global.fetch as jest.Mock;
            mock.mockResolvedValueOnce(statusResponse('ready'));
            mock.mockResolvedValueOnce(jsonResponse({error: {type: 'server_error', message: 'Broke.'}}, 500));
            fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'old conversation question'}});
            fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
            expect(await screen.findByTestId('retry-button')).toBeInTheDocument();
            mock.mockResolvedValueOnce(jsonResponse(emptyConversation(43, [])));
            startNewConversation();
            await waitFor(() => expect(screen.getByTestId('empty-history')).toBeInTheDocument());
            expect(screen.queryByTestId('retry-button')).not.toBeInTheDocument();
            expect(screen.queryByTestId('chat-error')).not.toBeInTheDocument();
            expect(postBodies(mock, '/api/agent/conversations/43/')).toHaveLength(0);
        });
    });

    describe('an Apply or Undo that lands after New conversation or Delete still updates the saved priorities', () => {
        test.each([
            ['New conversation', startNewConversation, () => jsonResponse(emptyConversation(43, []))],
            ['Delete', deleteConversation, () => jsonResponse({deleted: true})],
        ])('an account Apply answered after %s publishes its revision and no notice', async (_how, leave, response) => {
            await withProposal();
            const mock = global.fetch as jest.Mock;
            const settle = holdNextFetch(mock);
            fireEvent.click(screen.getByTestId('preference-apply-button'));
            mock.mockResolvedValueOnce(response());
            leave();
            await waitFor(() => expect(screen.getByTestId('empty-history')).toBeInTheDocument());
            expect(getWorkspaceSnapshot().prioritiesRevision).toBeNull();
            await act(async () => { settle(jsonResponse(applyAnswer)); });
            expect(getWorkspaceSnapshot().prioritiesRevision).toBe(3);
            expect(screen.queryByTestId('transcript-notice')).not.toBeInTheDocument();
        });

        test.each([
            ['New conversation', startNewConversation, () => jsonResponse(emptyConversation(43, []))],
            ['Delete', deleteConversation, () => jsonResponse({deleted: true})],
        ])('an Undo answered after %s publishes its revision and no notice', async (_how, leave, response) => {
            await applied();
            expect(getWorkspaceSnapshot().prioritiesRevision).toBe(3);
            const mock = global.fetch as jest.Mock;
            const settle = holdNextFetch(mock);
            fireEvent.click(screen.getByTestId('preference-undo-button'));
            mock.mockResolvedValueOnce(response());
            leave();
            await waitFor(() => expect(screen.getByTestId('empty-history')).toBeInTheDocument());
            await act(async () => { settle(jsonResponse({undone: true, revision: 4, changes: []})); });
            expect(getWorkspaceSnapshot().prioritiesRevision).toBe(4);
            expect(screen.queryByTestId('transcript-notice')).not.toBeInTheDocument();
        });

        test('a This-search-only answer after New conversation changes no saved priorities', async () => {
            await withProposal();
            const mock = global.fetch as jest.Mock;
            const settle = holdNextFetch(mock);
            fireEvent.click(screen.getByTestId('preference-proposal-search-only-button'));
            mock.mockResolvedValueOnce(jsonResponse(emptyConversation(43, [])));
            startNewConversation();
            await waitFor(() => expect(screen.getByTestId('empty-history')).toBeInTheDocument());
            await act(async () => { settle(jsonResponse({applied: false, scope: 'search', matches: {job_matches: [], organization_matches: []}, revision: 9})); });
            expect(getWorkspaceSnapshot().prioritiesRevision).toBeNull();
            expect(screen.queryByTestId('transcript-notice')).not.toBeInTheDocument();
        });

        // The answer's body is still being read when the account changes.
        async function purgeWhileBodyIsRead(answer: object, press: () => void) {
            const mock = global.fetch as jest.Mock;
            let release: () => void = () => {};
            const gate = new Promise<void>((resolve) => { release = resolve; });
            const res = jsonResponse(answer);
            const read = res.json.bind(res);
            res.json = jest.fn(() => gate.then(() => read()));
            mock.mockResolvedValueOnce(res);
            press();
            await waitFor(() => expect(res.json).toHaveBeenCalled());
            mock.mockResolvedValue(jsonResponse(emptyConversation(55)));
            act(() => { document.dispatchEvent(new CustomEvent('crank:private-state-purged')); });
            await waitFor(() => expect(screen.queryByTestId('transcript-notice')).not.toBeInTheDocument());
            await act(async () => { release(); });
        }

        test('an Apply whose body is read after an account switch publishes nothing', async () => {
            await withProposal();
            await purgeWhileBodyIsRead(applyAnswer, () => fireEvent.click(screen.getByTestId('preference-apply-button')));
            expect(getWorkspaceSnapshot().prioritiesRevision).toBeNull();
            expect(screen.queryByTestId('preference-change-notice')).not.toBeInTheDocument();
        });

        test('an Undo whose body is read after an account switch publishes nothing', async () => {
            await applied();
            await purgeWhileBodyIsRead({undone: true, revision: 4, changes: []}, () => fireEvent.click(screen.getByTestId('preference-undo-button')));
            expect(getWorkspaceSnapshot().prioritiesRevision).not.toBe(4);
            expect(screen.queryByTestId('preference-change-undone')).not.toBeInTheDocument();
        });

        test('an Apply or Undo answered after an account switch still publishes nothing', async () => {
            await withProposal();
            const mock = global.fetch as jest.Mock;
            const settle = holdNextFetch(mock);
            fireEvent.click(screen.getByTestId('preference-apply-button'));
            mock.mockResolvedValue(jsonResponse(emptyConversation(55)));
            act(() => { document.dispatchEvent(new CustomEvent('crank:private-state-purged')); });
            await waitFor(() => expect(screen.queryByTestId('preference-proposal-notice')).not.toBeInTheDocument());
            await act(async () => { settle(jsonResponse(applyAnswer)); });
            expect(getWorkspaceSnapshot().prioritiesRevision).toBeNull();
        });
    });

    describe('the plain banner does not follow an applied notice that was dismissed', () => {
        test('a later reply with a proposal shows the proposal alone', async () => {
            await applied();
            fireEvent.click(screen.getByRole('button', {name: /Dismiss/}));
            await waitFor(() => expect(screen.queryByTestId('preference-change-notice')).not.toBeInTheDocument());
            await sendTurn('and then?', {
                message: assistantMessage(11, 'Another suggestion.'), preferences_changed: false, preference_proposal: proposal2,
            });
            await screen.findByTestId('preference-proposal-notice');
            expect(screen.queryByRole('status', {name: 'Preference update'})).not.toBeInTheDocument();
            expect(blocks()).toHaveLength(1);
            expect(log()).toHaveAttribute('data-notice-anchor', '11');
        });

        test('a reply that reports a change of its own still brings the banner', async () => {
            await applied();
            fireEvent.click(screen.getByRole('button', {name: /Dismiss/}));
            await waitFor(() => expect(screen.queryByTestId('preference-change-notice')).not.toBeInTheDocument());
            await sendTurn('save it directly', {message: assistantMessage(11, 'I saved that.', true), preferences_changed: true});
            expect(await screen.findByRole('status', {name: 'Preference update'})).toBeInTheDocument();
            expect(log()).toHaveAttribute('data-notice-anchor', '11');
        });
    });

    describe('the search-only confirmation keeps its own anchor', () => {
        test('it stays under the reply that made it while a later reply brings the banner', async () => {
            await withProposal();
            (global.fetch as jest.Mock).mockResolvedValueOnce(jsonResponse({
                applied: false, scope: 'search', matches: {job_matches: [], organization_matches: []},
            }));
            fireEvent.click(screen.getByTestId('preference-proposal-search-only-button'));
            await screen.findByTestId('preference-search-applied');
            expect(log()).toHaveAttribute('data-notice-anchor', '9');
            await sendTurn('save it directly', {message: assistantMessage(11, 'I saved that.', true), preferences_changed: true});
            await screen.findByRole('status', {name: 'Preference update'});
            expect(within(blocks()[0]).getByTestId('preference-search-applied')).toBeInTheDocument();
            expect(blocks()[0].previousElementSibling).toHaveTextContent('I suggest these updates.');
            expect(blocks()[1].previousElementSibling).toHaveTextContent('I saved that.');
            expect(log()).toHaveAttribute('data-notice-anchor', '9 11');
        });
    });

    describe('an answer for the archived conversation that lands before the next render is already stale', () => {
        const oldHistory = {
            ...emptyConversation(42, [
                assistantMessage(1, 'Old account reply.'),
                {...userMessage('q1'), id: 2, idempotency_key: 'k-old', delivery_state: 'completed' as const},
                assistantMessage(3, 'Old account saved prefs.', true),
            ]),
            preferences_changed: true,
        };

        // The old answer's body is read in the very turn in which the view is left, so the
        // view's own state has not been rendered, and the id the code adopts is all that
        // tells the answer it is late. `onLeft` runs at that point.
        const leavingNew = (onLeft: () => void) => {
            const res = jsonResponse(emptyConversation(43, []));
            const read = res.json.bind(res);
            res.json = () => {
                const body = read();
                void body.then(onLeft);
                return body;
            };
            return res;
        };
        const leavingDelete = (onLeft: () => void) => {
            const res = jsonResponse({deleted: true});
            Object.defineProperty(res, 'ok', {get: () => { onLeft(); return true; }});
            return res;
        };

        test.each([
            ['New conversation', startNewConversation, leavingNew],
            ['Delete', deleteConversation, leavingDelete],
        ])('%s', async (_how, leave, leaving) => {
            const pendingTurn = {...userMessage('q1'), id: 2, idempotency_key: 'k-old', delivery_state: 'pending' as const};
            await renderChat([assistantMessage(1, 'Old account reply.'), pendingTurn]);
            const mock = global.fetch as jest.Mock;
            const settleCheck = holdNextFetch(mock);
            fireEvent.click(await screen.findByTestId('check-response-button'));
            let arrive: (body: unknown) => void = () => {};
            const old = jsonResponse({});
            old.json = jest.fn(() => new Promise<unknown>((resolve) => { arrive = resolve; }));
            settleCheck(old);
            await waitFor(() => expect(old.json).toHaveBeenCalled());
            mock.mockResolvedValueOnce(leaving(() => arrive(oldHistory)));
            leave();
            await waitFor(() => expect(screen.getByTestId('empty-history')).toBeInTheDocument());
            expect(screen.queryByText('Old account saved prefs.')).not.toBeInTheDocument();
            expect(screen.queryByRole('status', {name: 'Preference update'})).not.toBeInTheDocument();
        });
    });
});

describe('what the chat tells the transcript scroll (issue #483)', () => {
    const passed = () => {
        const calls = (useTranscriptScroll as jest.Mock).mock.calls;
        return calls[calls.length - 1][0] as {contentKey: string; footerKey: unknown};
    };

    beforeEach(() => {
        global.fetch = statusAwareFetch();
        window.localStorage.clear();
    });

    afterEach(() => {
        resetWorkspaceForTests();
        jest.restoreAllMocks();
    });

    test('content that arrives under the last message changes the key, one part at a time', async () => {
        // The availability state: an empty reply loads the notice.
        const mock = global.fetch as jest.Mock;
        const route = mock.getMockImplementation()!;
        mock.mockImplementation((url: string, init?: RequestInit) => (String(url).includes('/api/job-matches/status/')
            ? Promise.resolve(jsonResponse({state: 'no_matches', title: 'No matches', message: 'None yet.'}))
            : route(url, init)));
        await renderChat([assistantMessage(1, 'Nothing came back.')]);
        await screen.findByTestId('availability-notice');
        expect(passed().contentKey).toBe('no_matches||||');
    });

    test('a failed turn, its retry and a reply with actions each show in the key', async () => {
        const key = '123e4567-e89b-42d3-a456-426614174000';
        await renderChat([assistantMessage(1, 'older'), userTurn('saved question', key, 'failed', 2)]);
        expect(passed().contentKey).toBe('||failed||');
        // A retry in flight carries the turn's key.
        const settle = holdNextFetch(global.fetch as jest.Mock);
        fireEvent.click(await screen.findByTestId('retry-response-button'));
        await screen.findByTestId('retrying-turn');
        expect(passed().contentKey).toBe(`||failed|${key}|`);
    });

    test('the id of the newest reply with actions leads the key', async () => {
        await renderChat([]);
        act(() => setWorkspaceContext({surface: 'company', organizationId: 3, organizationName: 'Acme'}));
        const mock = global.fetch as jest.Mock;
        const settle = holdNextFetch(mock);
        fireEvent.change(screen.getByLabelText('Message'), {target: {value: 'open acme'}});
        fireEvent.click(screen.getByRole('button', {name: 'Send message'}));
        await postedKeyAfterSend(mock);
        settle(jsonResponse({
            message: assistantMessage(94, 'Found it', false, {organizations: [{id: 8, name: 'Acme', url: '/?company=8'}]}),
            preferences_changed: false, context: {revision: getWorkspaceSnapshot().contextRevision},
            actions: [{type: 'open_company', organization_id: 8}],
        }));
        await screen.findByRole('button', {name: 'Open Acme'});
        expect(passed().contentKey).toBe('|94|||');
    });

    test('the footer key is the init error, so a footer that mounts again is found again', async () => {
        const mock = global.fetch as jest.Mock;
        const route = mock.getMockImplementation()!;
        mock.mockImplementation((url: string, init?: RequestInit) => (String(url).includes('/api/agent/conversations/')
            ? Promise.resolve(jsonResponse({}, 500))
            : route(url, init)));
        render(<JobSearchChat/>);
        await waitFor(() => expect(typeof passed().footerKey).toBe('string'));
        expect(passed().footerKey).toMatch(/conversation/);
    });
});
