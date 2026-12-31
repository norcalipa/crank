// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
import {safeHttpUrl} from './safeUrl';

describe('safeHttpUrl', () => {
    test.each([
        ['https://a.example.test/x', 'https://a.example.test/x'],
        ['http://a.example.test/', 'http://a.example.test/'],
        ['https://acme.example.test', 'https://acme.example.test/'],
        ['HtTpS://A.Example.Test/Path', 'https://a.example.test/Path'],
    ])('links %s', (raw, expected) => {
        expect(safeHttpUrl(raw)).toBe(expected);
    });

    test.each([
        '',
        null,
        undefined,
        'javascript:alert(1)',
        'JaVaScRiPt:alert(1)',
        'data:text/html,x',
        'ftp://a.example.test',
        '/about',
        'about',
        '//host/path',
        'acme.com',
        'not a url',
    ])('refuses %p', (raw) => {
        expect(safeHttpUrl(raw)).toBeNull();
    });
});
