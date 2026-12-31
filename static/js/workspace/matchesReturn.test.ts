// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
import {cameFromMatches, returnToMatches, withoutArrivalMark} from './matchesReturn';

afterEach(() => window.history.replaceState(null, '', '/'));

test('an entry with no state did not come from the matches, and has no mark to drop', () => {
    window.history.replaceState(null, '', '/');
    expect(cameFromMatches()).toBe(false);
    expect(withoutArrivalMark(null)).toEqual({});
    expect(withoutArrivalMark({crankFromMatches: 'back', other: 1})).toEqual({other: 1});
});

test('with no mark to say an entry is behind, it goes to the matches by address', () => {
    const original = window.location;
    const assign = jest.fn();
    Object.defineProperty(window, 'location', {value: {...original, assign}, writable: true, configurable: true});
    returnToMatches();
    Object.defineProperty(window, 'location', {value: original, writable: true, configurable: true});
    expect(assign).toHaveBeenCalledWith('/chat/#job-matches');
});
