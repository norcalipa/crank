// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.

// An opener inside a hidden region is as gone as a removed one.
const isShown = (element: HTMLElement): boolean => element.isConnected
    && (typeof element.checkVisibility !== 'function' || element.checkVisibility({visibilityProperty: true}));

// Where focus goes when a blocking dialog closes (issues #574 and #626): the
// opener if it is still there, else the main content. Focus held by the
// dialog, or already dropped to <body>, moves; a reader who is anywhere else
// stays put. Checked again on each of the next two frames, because a
// Forward navigation can remove or hide the opener right after the dialog
// closes, in another React root's later render. An account change removes
// openers later still, so callers pass none for it.
export const restoreDialogFocus = (opener: HTMLElement | null, dialog: HTMLElement | null): void => {
    const target = opener === document.body ? null : opener;
    const settle = () => {
        const focused = document.activeElement;
        if (focused && focused !== document.body && focused !== target && !dialog?.contains(focused)) {
            return;
        }
        if (target && isShown(target)) {
            target.focus();
            if (document.activeElement === target) return;
        }
        document.getElementById('main-content')?.focus({preventScroll: true});
    };
    settle();
    window.requestAnimationFrame(() => {
        settle();
        window.requestAnimationFrame(settle);
    });
};
