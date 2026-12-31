// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
//
// Assistant panel chrome (issue #472). Renders the header (title, context
// line, minimize/menu/close), the sheet-mode "Back to results" control, and the
// lazily-loaded chat behind a Suspense boundary. The chat module is only
// imported on first open (React.lazy), and the `#job-search-chat` wrapper
// preserves the 33 popup.css rules and the Django e2e selectors that key
// off that id.

import * as React from 'react';
import {
    clearWorkspaceContext,
    closeAssistant,
    describeWorkspaceContext,
    markWorkspaceLoaded,
    minimizeAssistant,
} from './store';
import {WorkspaceContext, WorkspaceMode} from './types';
import {SidebarPriorities} from '../priorities/PrioritiesSection';

const LazyJobSearchChat = React.lazy(() => import('../JobSearchChat'));

function contextLine(context: WorkspaceContext | null): string {
    if (!context) {
        return '';
    }
    const entity = describeWorkspaceContext(context);
    if (entity) {
        return entity;
    }
    if (context.searchTerm) {
        return `Searching “${context.searchTerm}”`;
    }
    return '';
}

// Marks the chunk resolved once real chat content has committed; keeps
// `loaded` honest so minimize never re-imports and the e2e chunk-count
// assertion stays meaningful.
const LoadMarker: React.FC = () => {
    React.useEffect(() => {
        markWorkspaceLoaded();
    }, []);
    return null;
};

// Over a company's view, the sheet's first button says which page it returns
// to: the view's own "Back to results" goes elsewhere (issue #486). A page
// without the rankings behind the sheet has nothing to go "back" to, so the
// sheet offers Close there instead (issue #619).
function backLabel(context: WorkspaceContext | null): string | null {
    if (!document.getElementById('organization-list')) return null;
    const view = document.querySelector('[data-testid="company-view"]');
    if (!view) return 'Back to results';
    const id = context?.organizationId;
    if (id !== undefined && context?.organizationName && view.getAttribute('data-organization-id') === String(id)) {
        return `Back to ${context.organizationName}`;
    }
    return 'Back to company';
}

interface AssistantPanelProps {
    mode: WorkspaceMode;
    context: WorkspaceContext | null;
    // Whether the chat may move focus into its composer once it has loaded:
    // only when the user opened the panel on this page, never on a restore.
    autoFocusComposer?: boolean;
    // Server-rendered auth context from the pinned /chat/ workspace host
    // (issue #465 AC-9/10), forwarded verbatim to JobSearchChat.
    authProps?: {
        isAuthenticated?: boolean;
        visitorState?: string;
        signInUrl?: string;
        signedOutMessage?: string;
        accountKey?: string;
    };
    // Sheet mode only: close the sheet and open the navigation drawer.
    onMenu?: () => void;
}

const AssistantPanel: React.FC<AssistantPanelProps> = ({mode, context, authProps, autoFocusComposer = false, onMenu}) => {
    const line = contextLine(context);
    const entityLabel = describeWorkspaceContext(context);
    const back = mode === 'sheet' ? backLabel(context) : null;
    // Clearing removes the strip, so focus moves to the panel heading rather
    // than being lost with the button (issue #479 a11y).
    const handleClear = () => {
        clearWorkspaceContext();
        document.getElementById('assistant-panel-title')?.focus();
    };
    // The top bar is behind the phone sheet, so the sheet carries its own way
    // to the navigation (issue #619).
    const menuButton = mode === 'sheet' && (
        <button type="button" className="btn btn-sm btn-outline-light assistant-panel-control assistant-panel-menu"
                onClick={onMenu} aria-label="Open navigation menu"
                data-testid="assistant-menu">
            <i className="fa-solid fa-bars" aria-hidden="true"></i>
            <span className="assistant-menu-label" aria-hidden="true">Menu</span>
        </button>
    );
    // On Job Search the sheet lies over the matches: its exit says so.
    const toMatches = mode === 'sheet' && back === null && !!document.getElementById('job-match-panel');
    return (
        <div className="assistant-panel-inner">
            {/* Sheet mode: Back to results is the FIRST focusable control in
                the sheet (issue #472 a11y contract), so it renders ahead of
                the header in DOM order. */}
            {/* Menu sits beside it, on one row. */}
            {back !== null && (
                <div className="assistant-panel-exit-row">
                    <button type="button" className="btn btn-outline-light assistant-back-to-results"
                            onClick={closeAssistant} data-testid="assistant-back-to-results">
                        <i className="fa-solid fa-arrow-left" aria-hidden="true"></i>
                        <span className="assistant-back-label">{back}</span>
                    </button>
                    {menuButton}
                </div>
            )}
            <div className="assistant-panel-header">
                <div className="assistant-panel-heading">
                    <h2 className="assistant-panel-title" id="assistant-panel-title" tabIndex={-1}>
                        <i className="fa-solid fa-comments" aria-hidden="true"></i> Assistant
                    </h2>
                    {line && (
                        <div className={entityLabel ? 'assistant-context-strip' : undefined}
                             data-testid={entityLabel ? 'assistant-context-strip' : undefined}>
                            <p className="assistant-panel-context" data-testid="assistant-context-line">
                                {line}
                            </p>
                            {entityLabel && (
                                <button type="button" className="btn btn-sm btn-outline-light assistant-clear-context"
                                        onClick={handleClear} aria-label={`Clear context: ${entityLabel}`}
                                        data-testid="assistant-clear-context">
                                    Clear context
                                </button>
                            )}
                        </div>
                    )}
                </div>
                <div className="assistant-panel-controls">
                    <button type="button" className="btn btn-sm btn-outline-light assistant-panel-control"
                            onClick={minimizeAssistant} aria-label="Minimize assistant"
                            data-testid="assistant-minimize">
                        <i className="fa-solid fa-window-minimize" aria-hidden="true"></i>
                        <span className="assistant-panel-control-label" aria-hidden="true">Minimize</span>
                    </button>
                    {back === null && menuButton}
                    {/* Where the sheet shows "Back to results", that is its one exit. */}
                    {back === null && (
                    <button type="button" className={`btn btn-sm btn-outline-light assistant-panel-control assistant-panel-control--close${toMatches ? ' assistant-panel-control--matches' : ''}`}
                            onClick={closeAssistant} aria-label={toMatches ? 'Back to job matches' : 'Close assistant'}
                            data-testid="assistant-close">
                        <i className={`fa-solid fa-${toMatches ? 'arrow-left' : 'xmark'}`} aria-hidden="true"></i>
                        {toMatches
                            ? <span className="assistant-matches-label" aria-hidden="true">Job matches</span>
                            : <span className="assistant-panel-control-label" aria-hidden="true">Close</span>}
                    </button>
                    )}
                </div>
            </div>
            <div className="assistant-panel-body">
                <SidebarPriorities/>
                <React.Suspense
                    fallback={(
                        <div className="assistant-loading" role="status" aria-live="polite"
                             data-testid="assistant-loading">
                            <span className="assistant-loading-line assistant-loading-line--header" aria-hidden="true"></span>
                            <span className="assistant-loading-line assistant-loading-line--message" aria-hidden="true"></span>
                            <span className="assistant-loading-line assistant-loading-line--message short" aria-hidden="true"></span>
                            <span className="assistant-loading-line assistant-loading-line--composer" aria-hidden="true"></span>
                            <span className="assistant-loading-label">Loading conversation…</span>
                        </div>
                    )}
                >
                    <LoadMarker/>
                    {/* Wrapper id preserves the popup.css rules and Django e2e
                        selectors that key off #job-search-chat (issue #472 AC-11). */}
                    <div id="job-search-chat">
                        <LazyJobSearchChat {...(authProps ?? {})} workspaceMode={mode} autoFocusComposer={autoFocusComposer}/>
                    </div>
                </React.Suspense>
            </div>
        </div>
    );
};

export default AssistantPanel;
