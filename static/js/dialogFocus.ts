// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.

// An opener inside a hidden region is as gone as a removed one.
const isShown = (element: HTMLElement): boolean => element.isConnected
    && (typeof element.checkVisibility !== 'function' || element.checkVisibility({visibilityProperty: true}));

// Where focus goes when a blocking dialog closes (issues #574 and #626): the
// opener if it is still there, else the main content. Focus held by the
// dialog, or already dropped to <body>, moves; a reader who is anywhere else
// stays put. Checked again on each of the next two frames, because an account
// change or a Forward navigation can remove or hide the opener right after the
// dialog closes, in another React root's later render (the assistant's cards
// go after the first frame). `afterRender` waits for the second frame before
// moving at all: on an account change the opener is often about to be removed,
// and focusing it first would leave the page's own removal handling to choose
// the place.
export const restoreDialogFocus = (
    opener: HTMLElement | null, dialog: HTMLElement | null, afterRender = false,
): void => {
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
    if (!afterRender) settle();
    window.requestAnimationFrame(() => {
        if (!afterRender) settle();
        window.requestAnimationFrame(settle);
    });
};
