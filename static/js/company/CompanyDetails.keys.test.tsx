// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
import '@testing-library/jest-dom';
import {render, screen} from '@testing-library/react';
import * as React from 'react';

import CompanyDetails from './CompanyDetails';

// Its own file on purpose: React warns about a missing key once per component for each module registry, so
// in a file that had already rendered CompanyDetails with source notes this could never fail.
test('the source notes are keyed, so React has nothing to warn about', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const source = (field_key: string) => ({
        field_key, value: 'Something else', source_domain: 'example.com', observed_at: '2026-01-01T00:00:00Z',
        scope: {}, last_checked_at: null, last_successful_fetch_at: null, last_changed_at: null,
        last_verified_at: null, stale: false, agrees_with_displayed: false,
    });
    global.fetch = jest.fn((url: string) => Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(url.includes('/provenance/')
            ? {
                organization_id: 1, organization_modified: null, organization_created: null,
                latest_observation: null, fields: [source('funding_round'), source('rto_policy')],
                unverified_fields: [], displayed_values: {},
            }
            : []),
    })) as unknown as typeof fetch;

    render(<CompanyDetails organization={{
        id: 1, name: 'Company 1', funding_round: 'S', rto_policy: 'R', accelerated_vesting: true,
    }} onAsk={() => {}} onSuggestCorrection={() => {}}/>);

    expect(await screen.findByTestId('profile-differs-rto_policy')).toBeInTheDocument();
    expect(screen.getByTestId('profile-differs-funding_round')).toBeInTheDocument();
    expect(errorSpy.mock.calls.filter(call => String(call[0]).includes('unique "key" prop'))).toEqual([]);
    errorSpy.mockRestore();
});
