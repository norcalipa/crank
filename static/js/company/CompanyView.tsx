// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
import * as React from 'react';
import CompanyDetails, {
    ACTION_NAME_MAX, CompanyDetailsOrganization, CompanyDetailsSkeleton, CorrectionSource,
} from './CompanyDetails';

export type CompanyViewStatus = 'loading' | 'ready' | 'not-found' | 'error';

/** The letter on a company's tile: no logo is stored. */
export const companyInitial = (name: string): string => (name.trim().charAt(0) || '?').toUpperCase();

/** A long joined name ("PricewaterhouseCoopers") may break before an inner capital, not mid-word. */
const breakableName = (name: string): React.ReactNode => name.replace(/([a-z])(?=[A-Z])/g, '$1\n').split('\n')
    .map((part, index) => <React.Fragment key={index}>{index > 0 && <wbr/>}{part}</React.Fragment>);

export interface CompanyViewProps {
    organizationId: number;
    status: CompanyViewStatus;
    // The company's record; null while it loads for an id that is not a list row.
    organization: CompanyDetailsOrganization | null;
    // Heading while the record loads, when the list already knows the name.
    name?: string;
    // The rated dimensions the list row promises; sizes the loading score card.
    dimensions?: number;
    // The list row's evidence counts: the chips are real while the record loads.
    evidence?: CompanyDetailsOrganization['evidence'];
    isAuthenticated?: boolean;
    // See CompanyDetails.
    signInUrlTemplate?: string;
    // Returns to where the reader came from. The view never closes itself.
    onBack: () => void;
    // Names that place when it is not the results below.
    backLabel?: string;
    // Loads the record again after a failure.
    onRetry?: () => void;
    onAsk: () => void;
    onSuggestCorrection: (source: CorrectionSource, fieldKey?: string) => void;
    // See CompanyDetails.
    presetName?: string;
}

/**
 * The company, shown inside the page's main content beside the assistant
 * (issue #486). A named region, not a dialog: nothing behind it is inert, the
 * document scrolls, Escape does nothing here, and Ask and Suggest correction
 * leave it open. On open the heading takes focus and the view starts at the
 * top, so a screen reader announces the company and Tab reaches Back to
 * results, the actions and then the content.
 */
const CompanyView: React.FC<CompanyViewProps> = ({
    organizationId,
    status,
    organization,
    name,
    dimensions,
    evidence,
    isAuthenticated = false,
    signInUrlTemplate = '',
    onBack,
    backLabel = 'Back to results',
    onRetry,
    onAsk,
    onSuggestCorrection,
    presetName,
}) => {
    const headingRef = React.useRef<HTMLHeadingElement>(null);

    // Keyed on the id: opening another company from inside the view moves
    // focus to its heading too, while the record arriving later does not.
    React.useEffect(() => {
        window.scrollTo({top: 0, behavior: 'instant' as ScrollBehavior});
        headingRef.current?.focus({preventScroll: true});
    }, [organizationId]);

    const companyName = organization?.name ?? name;
    const heading = companyName !== undefined
        ? breakableName(companyName)
        : (status === 'not-found' ? 'Company not found' : (status === 'error' ? 'Company not loaded' : 'Loading…'));

    // Not found and load error are short: a compact block keeps the sentence,
    // Retry and Back to results together. Loading keeps the full width so the
    // view does not change width when the record arrives.
    const compact = status === 'not-found' || status === 'error';
    // While loading, the tile holds its place even before the name is known.
    const tileName = compact ? undefined : (companyName ?? '');
    const longName = !compact && (companyName?.length ?? 0) > ACTION_NAME_MAX;

    return (
        <section className={`company-view popup-details${compact ? ' company-view--compact' : ''}`} data-testid="company-view"
                 data-organization-id={organizationId} aria-labelledby="organization-details-title">
            <div className="company-view-header">
                <div className={`company-view-identity${tileName === undefined ? '' : ' company-view-identity--tile'}`}>
                    {tileName !== undefined && (
                        <span className="organization-tile company-view-tile" aria-hidden="true">{tileName && companyInitial(tileName)}</span>
                    )}
                    {/* The label keeps the name whole where the <wbr> would split it in two for a screen reader. */}
                    <h2 id="organization-details-title" ref={headingRef} tabIndex={-1} aria-label={companyName}
                        className={longName ? 'company-view-name--long' : undefined}>{heading}</h2>
                </div>
                <div className="company-view-controls">
                    <button type="button" className="company-view-back" data-testid="company-back"
                            onClick={onBack}>
                        <i className="fa-solid fa-arrow-left" aria-hidden="true"></i>
                        {' '}{backLabel}
                    </button>
                    <span className="assistant-slot" data-assistant-slot="title"></span>
                </div>
            </div>
            {status === 'not-found' ? (
                <div className="card-body company-view-not-found" data-testid="company-not-found" role="status">
                    <p className="mb-0">This company is no longer listed.</p>
                </div>
            ) : status === 'error' ? (
                <div className="card-body company-view-error" data-testid="company-view-error" role="alert">
                    <p>This company could not be loaded.</p>
                    {onRetry && (
                        <button type="button" className="btn btn-outline-light" data-testid="company-view-retry"
                                onClick={() => {
                                    // Retry is removed when the record arrives; the heading keeps focus in the view.
                                    headingRef.current?.focus({preventScroll: true});
                                    onRetry();
                                }}>
                            Retry
                        </button>
                    )}
                </div>
            ) : organization ? (
                <CompanyDetails
                    organization={organization}
                    isAuthenticated={isAuthenticated}
                    signInUrlTemplate={signInUrlTemplate}
                    onAsk={onAsk}
                    onSuggestCorrection={onSuggestCorrection}
                    presetName={presetName}
                />
            ) : (
                <div className="card-body company-view-loading" data-testid="company-view-loading"
                     role="status" aria-busy="true">
                    <span className="visually-hidden">Loading company details…</span>
                    <CompanyDetailsSkeleton dimensions={dimensions} unranked={name === undefined} evidence={evidence}/>
                </div>
            )}
        </section>
    );
};

export default CompanyView;
