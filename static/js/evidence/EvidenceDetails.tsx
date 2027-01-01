// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
import * as React from 'react';
import {COMPANY_WIDE_LABEL, EvidenceStatusKey, EvidenceSummaryData, fieldKeyLabel, formatEvidenceDate, partialScopeWords} from '../labels';
import EvidenceBadge from './EvidenceBadge';

export interface EvidenceField {
    field_key: string;
    value: string;
    source_domain: string;
    source_url?: string | null;
    observed_at: string;
    scope: Record<string, unknown>;
    last_checked_at: string | null;
    last_successful_fetch_at: string | null;
    last_changed_at: string | null;
    last_verified_at: string | null;
    stale: boolean;
    status?: 'verified' | 'stale';
    review?: 'none' | 'pending' | 'conflicted';
    agrees_with_displayed?: boolean | null;
    policy_days?: number;
}

export interface PendingReviewItem {
    field_key: string;
    review: 'pending' | 'conflicted';
    observed_at: string;
    source_domain: string;
    observed_value: string;
}

export interface EvidenceData {
    fields?: EvidenceField[];
    unverified_fields?: string[];
    pending_review?: PendingReviewItem[];
    pending_review_total?: number;
    pending_review_more?: number;
    review_by_field?: Record<string, 'pending' | 'conflicted'>;
    summary?: EvidenceSummaryData;
}

interface EvidenceDetailsProps {
    evidence: EvidenceData;
    renderFieldAction?: (fieldKey: string) => React.ReactNode;
    // The one control for every fact without evidence; it sits beside the row that names them.
    emptyAction?: React.ReactNode;
    // Facts about the record itself, as more cells of the list that leads with fact coverage.
    recordFacts?: React.ReactNode;
}

const dateOrNever = (iso: string | null): string => (iso ? formatEvidenceDate(iso) : 'Never');

/** One label above its value; every fact in the section is drawn this way. */
export const EvidenceFact: React.FC<{label: string; children: React.ReactNode}> = ({label, children}) => (
    <dl className="evidence-fact">
        <dt>{label}</dt>
        <dd>{children}</dd>
    </dl>
);

/** A web address breaks after a dot (not the last one), never inside a word while there is another choice. */
export const BreakableHost: React.FC<{host: string}> = ({host}) => (
    <>
        {host.split('.').map((part, index, all) => (
            <React.Fragment key={index}>{part}{index < all.length - 1 && '.'}{index < all.length - 2 && <wbr/>}</React.Fragment>
        ))}
    </>
);

const SourceText: React.FC<{field: EvidenceField}> = ({field}) => {
    const host = field.source_domain || 'unknown source';
    const domain = <BreakableHost host={host}/>;
    if (field.source_url) {
        // Named whole: the break points would otherwise read as spaces inside the address.
        return (
            <a href={field.source_url} target="_blank" rel="noopener noreferrer nofollow"
               aria-label={`${host} (opens in a new tab)`} data-testid={`field-source-link-${field.field_key}`}>
                <span>{domain}<i className="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i></span>
            </a>
        );
    }
    return <span>{domain}</span>;
};

export const EvidenceSkeleton: React.FC = () => (
    <div className="evidence-skeleton" role="status" aria-busy="true" data-testid="provenance-loading">
        <span className="visually-hidden">Loading evidence…</span>
        <div className="evidence-record" aria-hidden="true">
            {[0, 1, 2, 3].map(index => (
                <div key={index}>
                    <span className="company-view-bone evidence-skeleton-label"></span>
                    <span className="company-view-bone evidence-skeleton-value"></span>
                </div>
            ))}
        </div>
        {[0, 1, 2].map(index => (
            <div className="evidence-row evidence-skeleton-row" key={index} aria-hidden="true">
                <div className="evidence-fact">
                    <span className="company-view-bone evidence-skeleton-label"></span>
                    <span className="company-view-bone evidence-skeleton-value"></span>
                </div>
                <span className="company-view-bone evidence-skeleton-meta"></span>
            </div>
        ))}
    </div>
);

/**
 * One verified or stale fact. The check history opens under the whole row, not beside its own control, so
 * pressing "Check history" moves neither the control nor anything next to it.
 */
const FactRow: React.FC<{field: EvidenceField; action?: React.ReactNode}> = ({field, action}) => {
    const [open, setOpen] = React.useState(false);
    const key = field.field_key;
    // Its own for every row, also when two rows name one field.
    const historyId = React.useId();
    const status: EvidenceStatusKey = field.status || (field.stale ? 'stale' : 'verified');
    const review = field.review && field.review !== 'none' ? field.review : null;
    const limit = partialScopeWords(field.scope);
    const badge = (
        <EvidenceBadge status={status} fieldLabel={fieldKeyLabel(key)}
                       lastVerifiedAt={field.last_verified_at}
                       testId={`field-status-${key}`}/>
    );
    return (
        <div className="evidence-row evidence-fact-row" data-testid={`field-evidence-${key}`}>
            <EvidenceFact label={fieldKeyLabel(key)}>
                <span className="evidence-value" data-testid={`field-value-${key}`}>
                    {field.value}
                </span>{' '}
                {status === 'stale'
                    ? <span data-testid={`field-stale-${key}`}>{badge}</span>
                    : badge}
                {review && (
                    <>
                        {' '}
                        <EvidenceBadge status={review} testId={`field-review-${key}`}/>
                    </>
                )}
                {limit !== null && (
                    <>
                        {' '}
                        <span className="evidence-scope-note evidence-scope-limited" data-testid={`field-scope-${key}`}>
                            Covers only {limit}
                        </span>
                    </>
                )}
            </EvidenceFact>
            <div className="evidence-row-meta">
                <span className="evidence-meta evidence-source">
                    <span className="visually-hidden">Source: </span><SourceText field={field}/>
                </span>
                <span className="evidence-meta evidence-verified text-muted">
                    {field.last_verified_at ? `Verified ${formatEvidenceDate(field.last_verified_at)}` : 'Never verified'}
                </span>
                <button type="button" className="evidence-history-toggle" aria-expanded={open} aria-controls={historyId}
                        onClick={() => setOpen(value => !value)}>
                    <i className="fa-solid fa-caret-right" aria-hidden="true"></i>
                    Check history<span className="visually-hidden"> for {fieldKeyLabel(key)}</span>
                </button>
            </div>
            <dl id={historyId} className="evidence-history" hidden={!open}>
                <div>
                    <dt>Observed</dt>
                    <dd>{formatEvidenceDate(field.observed_at)}</dd>
                </div>
                {limit === null && (
                    <div>
                        <dt>Covers</dt>
                        <dd data-testid={`field-scope-${key}`}>{COMPANY_WIDE_LABEL}</dd>
                    </div>
                )}
                {field.policy_days ? (
                    <div>
                        <dt>Re-check</dt>
                        <dd>Every {field.policy_days} days</dd>
                    </div>
                ) : null}
                <div>
                    <dt>Last checked</dt>
                    <dd>{dateOrNever(field.last_checked_at)}</dd>
                </div>
                <div>
                    <dt>Last successful fetch</dt>
                    <dd>{dateOrNever(field.last_successful_fetch_at)}</dd>
                </div>
                <div>
                    <dt>Last changed</dt>
                    <dd>{dateOrNever(field.last_changed_at)}</dd>
                </div>
                <div>
                    <dt>Last verified</dt>
                    <dd>{dateOrNever(field.last_verified_at)}</dd>
                </div>
            </dl>
            {action}
        </div>
    );
};

const EvidenceDetails: React.FC<EvidenceDetailsProps> = ({
    evidence, renderFieldAction, emptyAction, recordFacts
}) => {
    const fields = evidence.fields || [];
    const unverified = evidence.unverified_fields || [];
    const pending = evidence.pending_review || [];
    const summary = evidence.summary;
    // A fact with a value on record that covers only part of the company is
    // counted as unknown (the server's rule); the summary says which ones.
    const partial = fields.flatMap(field => {
        const scope = partialScopeWords(field.scope);
        return scope === null ? [] : [`${fieldKeyLabel(field.field_key)} (${scope})`];
    });
    return (
        <div data-testid="evidence-details">
            <dl className="evidence-record" data-testid="coverage-summary">
                {summary && (
                    <div data-testid="coverage-facts">
                        <dt>Fact coverage</dt>
                        <dd>
                            {summary.fact_coverage} of {summary.total} tracked facts
                            <span className="evidence-record-note">
                                {([['verified', summary.verified], ['stale', summary.stale], ['unknown', summary.unknown]] as const)
                                    .filter(([, count]) => count > 0)
                                    .map(([word, count], index) => (
                                        <React.Fragment key={word}>
                                            {index > 0 && ' · '}
                                            <span className="text-nowrap">{count} {word}</span>
                                        </React.Fragment>
                                    ))}
                            </span>
                        </dd>
                    </div>
                )}
                {recordFacts}
            </dl>
            {summary && partial.length > 0 && (
                <p className="small evidence-scope-limited mb-2" data-testid="coverage-scoped">
                    Counted as unknown because it covers only part of the company: {partial.join('; ')}.
                </p>
            )}
            {fields.length === 0 && unverified.length === 0 && (
                <div data-testid="evidence-empty">
                    <p className="mb-2">No accepted evidence for any tracked fact.</p>
                    {emptyAction}
                </div>
            )}
            {fields.length > 0 && (
                <div className="mt-2 evidence-group" data-testid="field-evidence">
                    <h4 className="h6 fw-semibold mt-3 mb-1">Field evidence</h4>
                    <div className="evidence-table">
                        {fields.map((field, index) => (
                            <FactRow key={`${field.field_key}-${index}`} field={field} action={renderFieldAction?.(field.field_key)}/>
                        ))}
                    </div>
                </div>
            )}
            {/* The facts without evidence are one row: the same words once, not one row each. Their one control
                stands beside the row, not in it, so the row is as tall for a reader who has no control. */}
            {unverified.length > 0 && (
                <div className="evidence-group evidence-unknown-group" data-testid="unverified-fields">
                    <div className="evidence-row evidence-unknown-row">
                        <EvidenceFact label="Not yet verified">
                            {unverified.map((key, index) => (
                                <React.Fragment key={key}>
                                    {index > 0 && ', '}
                                    <span data-testid={`field-unverified-${key}`}>{fieldKeyLabel(key)}</span>
                                </React.Fragment>
                            ))}
                            <span className="evidence-record-note" data-testid={fields.length > 0 ? undefined : 'evidence-empty'}>
                                {fields.length > 0
                                    ? `No source confirms ${unverified.length === 1 ? 'this' : 'these'} yet.`
                                    : 'No accepted evidence for any tracked fact. Until a source is accepted, these facts stay unknown.'}
                            </span>
                        </EvidenceFact>
                    </div>
                    {emptyAction}
                </div>
            )}
            {pending.length > 0 && (
                <div className="mt-3" data-testid="pending-review">
                    <h4 className="h6 fw-semibold mb-2">Pending review</h4>
                    <p className="text-muted small mb-1">
                        Observed but not accepted. These are not verified and do not change the facts above.
                    </p>
                    {pending.map((item, index) => (
                        <div className="evidence-row evidence-pending-item" key={`${item.field_key}-${index}`}
                             data-testid={`pending-review-${item.field_key}`}>
                            <EvidenceFact label={fieldKeyLabel(item.field_key)}>
                                <EvidenceBadge status={item.review}/>
                            </EvidenceFact>
                            <div className="evidence-row-meta">
                                {item.observed_value && (
                                    <span className="evidence-meta evidence-observed-value">
                                        Observed, not verified: “{item.observed_value}”
                                    </span>
                                )}
                                <span className="evidence-meta text-muted">
                                    <span>Observed {formatEvidenceDate(item.observed_at)} ·{' '}
                                    <BreakableHost host={item.source_domain || 'unknown source'}/> · <span className="text-nowrap">Not yet reviewed</span></span>
                                </span>
                            </div>
                        </div>
                    ))}
                    {(evidence.pending_review_more ?? 0) > 0 && (
                        <p className="text-muted small mb-0" data-testid="pending-review-more">
                            and {evidence.pending_review_more} more not shown
                        </p>
                    )}
                </div>
            )}
        </div>
    );
};

export default EvidenceDetails;
