// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
import '@testing-library/jest-dom';
import {restoreDialogFocus} from './dialogFocus';

describe('restoreDialogFocus', () => {
    let main: HTMLElement;
    let opener: HTMLButtonElement;
    let dialog: HTMLDivElement;
    let inside: HTMLButtonElement;
    let frames: FrameRequestCallback[];
    let raf: jest.SpyInstance;
    const nextFrame = () => frames.splice(0).forEach(frame => frame(0));
    const shown = (element: HTMLElement, visible: () => boolean) => {
        element.checkVisibility = visible;
    };

    beforeEach(() => {
        document.body.innerHTML = '<main id="main-content" tabindex="-1"></main><button>opener</button>'
            + '<div><button>inside</button></div><input>';
        main = document.getElementById('main-content')!;
        opener = document.querySelector<HTMLButtonElement>('body > button')!;
        dialog = document.querySelector<HTMLDivElement>('div')!;
        inside = dialog.querySelector('button')!;
        frames = [];
        raf = jest.spyOn(window, 'requestAnimationFrame').mockImplementation(frame => frames.push(frame));
    });

    afterEach(() => {
        raf.mockRestore();
        document.body.innerHTML = '';
    });

    test('moves focus from the dialog to the opener', () => {
        inside.focus();
        restoreDialogFocus(opener, dialog);
        expect(opener).toHaveFocus();
        nextFrame();
        expect(opener).toHaveFocus();
    });

    test('a removed opener means the main content', () => {
        opener.remove();
        restoreDialogFocus(opener, dialog);
        expect(main).toHaveFocus();
    });

    test('a hidden opener means the main content', () => {
        shown(opener, () => false);
        restoreDialogFocus(opener, dialog);
        expect(main).toHaveFocus();
    });

    test('no opener, or <body> as the opener, means the main content', () => {
        restoreDialogFocus(null, null);
        expect(main).toHaveFocus();
        main.blur();
        restoreDialogFocus(document.body, null);
        expect(main).toHaveFocus();
    });

    test('an opener that refuses focus means the main content', () => {
        opener.disabled = true;
        restoreDialogFocus(opener, dialog);
        expect(main).toHaveFocus();
    });

    test('an opener hidden a frame later hands focus to the main content', () => {
        let visible = true;
        shown(opener, () => visible);
        restoreDialogFocus(opener, dialog);
        expect(opener).toHaveFocus();
        visible = false;
        nextFrame();
        expect(main).toHaveFocus();
    });

    test('an opener removed a frame later hands focus to the main content', () => {
        restoreDialogFocus(opener, dialog);
        opener.remove();
        nextFrame();
        expect(main).toHaveFocus();
    });

    test('an opener removed after the first frame is still caught on the second', () => {
        restoreDialogFocus(opener, dialog);
        nextFrame();
        opener.remove();
        nextFrame();
        expect(main).toHaveFocus();
    });

    test('after an account change nothing moves until the page has rendered', () => {
        restoreDialogFocus(opener, dialog, true);
        expect(document.body).toHaveFocus();
        nextFrame();
        expect(document.body).toHaveFocus();
        opener.remove();
        nextFrame();
        expect(main).toHaveFocus();
    });

    test('a reader who is elsewhere is never moved', () => {
        const elsewhere = document.querySelector('input')!;
        elsewhere.focus();
        restoreDialogFocus(opener, dialog);
        expect(elsewhere).toHaveFocus();
        opener.remove();
        restoreDialogFocus(opener, dialog);
        nextFrame();
        expect(elsewhere).toHaveFocus();
    });
});
