// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
import fs from 'fs';
import path from 'path';

// Safari and iOS before 16.4 cannot parse a regex lookbehind. main.js is one
// script, so one of them stops the whole app there, and neither the type check
// nor the build notices: TypeScript and webpack leave regexes as written.
const LOOKBEHIND = /\(\?<[=!]/;

const shippedSources = (dir: string): string[] => fs.readdirSync(dir, {withFileTypes: true}).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return ['__tests__', '__mocks__', 'fixtures', 'e2e'].includes(entry.name) ? [] : shippedSources(full);
    return /\.(tsx?|jsx?)$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name) ? [full] : [];
});

test('no shipped script uses a regex lookbehind', () => {
    const files = shippedSources(__dirname);
    expect(files).toContain(path.join(__dirname, 'company', 'CompanyView.tsx'));

    const found = files.flatMap((file) => fs.readFileSync(file, 'utf8').split('\n')
        .map((line, index) => (LOOKBEHIND.test(line) ? `${path.relative(__dirname, file)}:${index + 1}: ${line.trim()}` : ''))
        .filter(Boolean));

    if (found.length) {
        throw new Error('Regex lookbehind is a syntax error in Safari and iOS before 16.4, so main.js would not load '
            + `there at all. Rewrite with a capture group or a lookahead:\n${found.join('\n')}`);
    }
});
