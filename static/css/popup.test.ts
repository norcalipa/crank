// Copyright (c) 2024 Isaac Adams
// Licensed under the MIT License. See LICENSE file in the project root for full license information.
import fs from 'fs';
import path from 'path';

describe('rankings toolbar and disclosure styles (issue #478)', () => {
    const popupCss = fs.readFileSync(path.join(__dirname, 'popup.css'), 'utf8');

    it('floors touch targets at 44px and lays the compact row out on a six-track grid', () => {
        expect(popupCss).toMatch(/\.rankings-toolbar \.filter-chip,[^{]*\.pagination \.page-link[^{]*\{\s*min-height:\s*44px/);
        expect(popupCss).toMatch(/\.organization-row\s*\{[^}]*grid-template-areas:\s*"rank tile main evidence score cta"/);
        expect(popupCss).not.toMatch(/\.organization-table|\.organization-card\b|\.col-rank/);
    });

    it('defines the toolbar, chip and disclosure rules and drops the side-column scoring panel', () => {
        expect(popupCss).toMatch(/\.rankings-toolbar\s*\{[^}]*flex-wrap:\s*wrap/);
        expect(popupCss).toMatch(/\.filter-chip-text\s*\{[^}]*text-overflow:\s*ellipsis/);
        expect(popupCss).toMatch(/\.how-ranking-works\s*\{/);
        expect(popupCss).not.toMatch(/\.scoring-(panel|summary)/);
    });
});

describe('organization listing overflow and focus (issue #409)', () => {
    const popupCss = fs.readFileSync(path.join(__dirname, 'popup.css'), 'utf8');

    it('has no table wrapper left to scroll or clip the rows', () => {
        expect(popupCss).not.toMatch(/\.organization-table-wrap/);
        const list = popupCss.match(/\.organization-list\s*\{[^}]*\}/);
        expect(list).not.toBeNull();
        expect(list![0]).toMatch(/display:\s*grid/);
        expect(list![0]).not.toMatch(/overflow/);
    });

    it('does not suppress focus outlines or carets on organization listing elements', () => {
        // Scope the assertion to the organization-listing rules so a legitimate
        // focus/caret suppression elsewhere in the stylesheet cannot break it.
        const listingRules = (popupCss.match(/[^{}]+\{[^}]*\}/g) ?? []).filter((rule) =>
            /\.organization-(row|list|item)\b/.test(rule),
        );
        expect(listingRules.length).toBeGreaterThan(0);
        expect(listingRules.join('\n')).not.toMatch(/outline:\s*none\s*!important/);
        expect(listingRules.join('\n')).not.toMatch(/caret-color:\s*transparent\s*!important/);
    });

    it('keeps a visible keyboard focus ring on the row', () => {
        expect(popupCss).toMatch(/\.organization-row:focus-visible\s*\{[^}]*outline:\s*3px\s+solid\s+var\(--bs-warning\)/);
    });
});

describe('shared z-index layer tokens and blocking dialogs (issue #464)', () => {
    const popupCss = fs.readFileSync(path.join(__dirname, 'popup.css'), 'utf8');

    const tokenValue = (name: string): number | null => {
        const match = popupCss.match(new RegExp(`--${name}:\\s*(\\d+)`));
        return match ? parseInt(match[1], 10) : null;
    };

    // The complete shared layer-token contract: every page-level stacking
    // layer. Seven layers, all defined as :root custom properties, all
    // asserted by exact value below and all swept for adoption above
    // (review r2).
    const LAYER_TOKENS = [
        'z-mobile-topbar',
        'z-popover',
        'z-assistant',
        'z-nav-rail',
        'z-nav-toggle',
        'z-nav-overlay',
        'z-nav-drawer',
        'z-blocking-dialog',
        'z-skip-link',
    ] as const;

    // Z-index declarations intentionally NOT on the token contract: local
    // stacking contexts inside a dialog card. Each entry pins both the
    // selector and the exact value — any other raw z-index in the stylesheet
    // fails the sweep.
    const LOCAL_STACKING_CONTEXTS: Array<{selector: RegExp; value: string}> = [
        // The chat More menu floats over the transcript inside the assistant
        // card only; it never competes with the page-level layers (issue #483).
        {selector: /^\.chat-more-menu$/, value: '7'},
        // Chat card-local stacking: header, panel overlay and pinned footer
        // order themselves inside the assistant card only (issue #483).
        {selector: /^#job-search-chat \.card-header$/, value: '4'},
        {selector: /^\.chat-panel-stack$/, value: '6'},
        {selector: /^#job-search-chat \.chat-footer > \.chat-jump-row$/, value: '2'},
        {selector: /^\.chat-confirm-dismiss$/, value: '1'},
    ];

    // Splits a stylesheet into (selector, declarations) rules. Pairing both
    // braces keeps @media preludes out of inner selectors, and stripping
    // comments first keeps commented-out braces from confusing the parse.
    const cssRules = (css: string): Array<{selector: string; declarations: string}> => {
        const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
        return Array.from(stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g),
            (match) => ({selector: match[1].trim(), declarations: match[2]}));
    };

    // Review r3: the contract is enforced on EACH z-index declaration, not
    // per rule. The r2 sweep passed a rule as soon as one of its declarations
    // consumed a token, so a same-rule override (`.app-mobile-topbar {
    // z-index: var(--z-mobile-topbar); z-index: 9999; }`) escaped the sweep
    // while the raw value won in CSS. The lookbehind keeps a custom property
    // named `*z-index*` from counting as a declaration mention.
    const Z_INDEX_MENTION = /(?<![\w-])z-index\s*:/;
    const zIndexDeclarations = (declarations: string): string[] =>
        declarations.match(/(?<![\w-])z-index\s*:\s*[^;]+;/g) ?? [];

    // Returns every z-index declaration that violates the layer-token
    // contract as a [selector, offending declaration] pair. A declaration
    // is clean only when it consumes a shared layer token, or — inside a
    // whitelisted dialog-local stacking context — equals the pinned value
    // exactly; any additional raw declaration sharing the rule is flagged,
    // because it would override the clean declaration in CSS.
    const zIndexViolations = (css: string): Array<[string, string]> => {
        const tokenDeclaration =
            new RegExp(`^z-index\\s*:\\s*var\\(--(?:${LAYER_TOKENS.join('|')})\\)\\s*;$`);
        const violations: Array<[string, string]> = [];
        for (const rule of cssRules(css)) {
            if (!Z_INDEX_MENTION.test(rule.declarations)) {
                continue;
            }
            const declarations = zIndexDeclarations(rule.declarations);
            if (declarations.length === 0) {
                // The rule declares z-index but parses to nothing (e.g. a
                // missing trailing semicolon): never skip it silently.
                violations.push([rule.selector, '<unparsable z-index declaration>']);
                continue;
            }
            const context = LOCAL_STACKING_CONTEXTS.find((c) => c.selector.test(rule.selector));
            const allowedPattern = context
                ? new RegExp(`^z-index\\s*:\\s*${context.value}\\s*;$`)
                : tokenDeclaration;
            for (const declaration of declarations) {
                if (!allowedPattern.test(declaration)) {
                    violations.push([rule.selector, declaration.trim()]);
                }
            }
        }
        return violations;
    };

    it('defines the shared layer tokens as :root custom properties', () => {
        expect(tokenValue('z-nav-rail')).toBe(1100);
        expect(tokenValue('z-nav-toggle')).toBe(1200);
        expect(tokenValue('z-nav-overlay')).toBe(1250);
        expect(tokenValue('z-nav-drawer')).toBe(1300);
        expect(tokenValue('z-blocking-dialog')).toBe(1400);
        expect(tokenValue('z-skip-link')).toBe(2000);
        expect(tokenValue('z-mobile-topbar')).toBe(1030);
        expect(tokenValue('z-assistant')).toBe(1050);
    });

    it('places the assistant workspace above the mobile topbar but below every blocking dialog', () => {
        // Issue #472: the launcher/drawer/sheet float over page chrome, and
        // the blocking-dialog layer stays on top so a dialog opened over the
        // sheet is never occluded by it.
        expect(tokenValue('z-assistant')!).toBeGreaterThan(tokenValue('z-mobile-topbar')!);
        expect(tokenValue('z-assistant')!).toBeLessThan(tokenValue('z-blocking-dialog')!);
    });

    it('places the blocking dialog above all background chrome but below the skip link', () => {
        const blocking = tokenValue('z-blocking-dialog');
        expect(blocking).not.toBeNull();
        expect(blocking!).toBeGreaterThan(tokenValue('z-nav-drawer')!);
        expect(blocking!).toBeLessThan(tokenValue('z-skip-link')!);
        // The sticky mobile topbar is below the other navigation chrome so
        // the nav toggle and drawer stay reachable above it.
        expect(tokenValue('z-nav-toggle')!).toBeGreaterThan(tokenValue('z-mobile-topbar')!);
    });

    it('every z-index declaration consumes a shared layer token instead of a hard-coded number', () => {
        // Review r2: the previous sweep only inspected rules declaring
        // `position` and `z-index` in the same block and skipped any matched
        // text mentioning `.popup-details`, so raw later overrides (a
        // follow-up `.app-mobile-topbar { z-index: 1500 }` block with no
        // `position` declaration) and other page-level positioned layers
        // (`.app-messages { position: relative; z-index: 1500 }`) escaped it
        // while the suite reported complete token adoption. Sweep EVERY rule
        // that declares z-index — whatever its `position`.
        // Review r3: enforcement is per DECLARATION, so a same-rule raw
        // override can no longer hide behind a token declaration in the
        // same block — every declaration must consume a token, or be the
        // whitelisted dialog-local value with nothing else in the rule.
        const zRules = cssRules(popupCss).filter((rule) => Z_INDEX_MENTION.test(rule.declarations));
        expect(zRules.length).toBeGreaterThanOrEqual(9);

        // A failing diff lists each offending [selector, declaration] pair.
        expect(zIndexViolations(popupCss)).toEqual([]);

        // Every one of the seven layer tokens is actually consumed, so the
        // contract cannot drift: removing a consumer breaks the sweep just
        // like adding a raw value does.
        for (const token of LAYER_TOKENS) {
            expect(popupCss).toMatch(new RegExp(`var\\(--${token}\\)`));
        }

        // The known background-chrome and dialog rules map to their tokens.
        expect(popupCss).toMatch(/\.app-nav-rail\s*\{[^}]*z-index:\s*var\(--z-nav-rail\)/);
        expect(popupCss).toMatch(/\.app-nav-toggle\s*\{[^}]*z-index:\s*var\(--z-nav-toggle\)/);
        expect(popupCss).toMatch(/\.app-nav-overlay\s*\{[^}]*z-index:\s*var\(--z-nav-overlay\)/);
        expect(popupCss).toMatch(/\.app-nav-drawer\s*\{[^}]*z-index:\s*var\(--z-nav-drawer\)/);
        expect(popupCss).toMatch(/\.app-mobile-topbar\s*\{[^}]*z-index:\s*var\(--z-mobile-topbar\)/);
        expect(popupCss).toMatch(/\.skip-to-content\s*\{[^}]*z-index:\s*var\(--z-skip-link\)/);
    });

    it('rejects raw z-index values, including overrides hidden in a tokenized rule', () => {
        // Review r3 mutation probes, run through the same per-declaration
        // enforcement that guards popup.css: each synthetic violation must
        // be flagged, so the sweep cannot regress to per-rule matching.
        const mutantCss = [
            // Same-rule override: the token declaration parses, but the later
            // raw value wins in CSS.
            '.app-mobile-topbar { position: sticky; z-index: var(--z-mobile-topbar); z-index: 9999; }',
            // Whitelisted dialog-local context smuggling an extra raw value.
            '.chat-confirm-dismiss { position: absolute; z-index: 1; z-index: 15; }',
            // Page-level positioned layer with no token at all.
            '.app-messages { position: relative; z-index: 1500; }',
        ].join('\n');
        expect(zIndexViolations(mutantCss)).toEqual([
            ['.app-mobile-topbar', 'z-index: 9999;'],
            ['.chat-confirm-dismiss', 'z-index: 15;'],
            ['.app-messages', 'z-index: 1500;'],
        ]);

        // Control: the same enforcement accepts clean declarations — a
        // tokenized rule and the whitelisted dialog-local value — so it does
        // not over-block the legitimate contract.
        const cleanCss = [
            '.app-nav-rail { position: fixed; z-index: var(--z-nav-rail); }',
            '.chat-confirm-dismiss { position: absolute; z-index: 1; }',
        ].join('\n');
        expect(zIndexViolations(cleanCss)).toEqual([]);
    });

    it('the suggest modal uses the blocking dialog token and no company overlay is left', () => {
        expect(popupCss).not.toContain('.popup-overlay');
        expect(popupCss).toMatch(/\.modal\.blocking-modal\s*\{[^}]*z-index:\s*var\(--z-blocking-dialog\)/);
    });

    it('the company is not a dialog: no overlay, no pinned header and no inner scroll container', () => {
        // The details used to be a blocking dialog with a sticky header over
        // an internally scrolling body (issue #464); they are a view in the
        // page now (issue #486), so none of that may come back.
        expect(popupCss).not.toMatch(/\.popup-details\s*\{/);
        expect(popupCss).not.toMatch(/\.popup-details \.card-header/);
        const body = popupCss.match(/\.popup-details \.card-body\s*\{[^}]*\}/g) ?? [];
        expect(body.join('\n')).not.toMatch(/overflow-y:\s*auto/);
        expect(body.join('\n')).not.toMatch(/max-height/);
    });
});

describe('blocking-dialog close targets and row focus perimeter (issue #464 r2)', () => {
    const popupCss = fs.readFileSync(path.join(__dirname, 'popup.css'), 'utf8');

    it('keeps the suggest-modal Close target on the same 44px contract', () => {
        const rule = popupCss.match(/\.modal\.blocking-modal \.btn-close\s*\{[^}]*\}/);
        expect(rule).not.toBeNull();
        for (const decl of ['inline-size: 44px', 'block-size: 44px', 'min-inline-size: 44px', 'min-block-size: 44px']) {
            expect(rule![0]).toContain(decl);
        }
        expect(rule![0]).toMatch(/background-size:\s*1rem/);
        expect(popupCss).toMatch(
            /\.modal\.blocking-modal \.btn-close:focus-visible\s*\{[^}]*outline:\s*3px solid var\(--bs-warning\)/,
        );
    });

    it('draws the complete outline ring on the focused row, which no wrapper clips', () => {
        const ring = popupCss.match(/\.organization-row:focus-visible\s*\{([^}]*)\}/);
        expect(ring).not.toBeNull();
        expect(ring![1]).toMatch(/outline:\s*3px solid var\(--bs-warning\)/);
        expect(ring![1]).toMatch(/outline-offset:\s*2px/);
        expect(popupCss).not.toMatch(/\.organization-row:focus-visible > /);
    });
});

describe('company view (issue #486)', () => {
    const popupCss = fs.readFileSync(path.join(__dirname, 'popup.css'), 'utf8');
    const section = popupCss.slice(popupCss.indexOf('/* issue #486 company view */'), popupCss.indexOf('/* end issue #486 company view */'));
    const rule = (selector: string) => {
        const match = section.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`));
        return match ? match[1] : null;
    };

    it('has its own section at the end of the stylesheet', () => {
        const start = popupCss.indexOf('/* issue #486 company view */');
        const end = popupCss.indexOf('/* end issue #486 company view */');
        expect(start).toBeGreaterThan(0);
        expect(end).toBeGreaterThan(start);
        expect(section).toBe(popupCss.slice(start, end));
        expect(section.length).toBeGreaterThan(200);
        expect(section).not.toMatch(/z-index/);
    });

    it('places the website copy against the details row, so the score card is not drawn over it', () => {
        expect(section).toMatch(/\.company-view-details \{ position: relative; \}/);
        expect(section).not.toMatch(/\.company-view-detail--url \{ position: relative; \}/);
    });

    it('is an in-flow card: nothing fixed, sticky or internally scrolling', () => {
        for (const selector of ['.company-view', '.company-view-header', '.company-view .card-body']) {
            const declarations = rule(selector);
            expect(declarations).not.toBeNull();
            expect(declarations).not.toMatch(/position:\s*(fixed|sticky)/);
            expect(declarations).not.toMatch(/overflow(-y)?:\s*(auto|scroll)/);
            expect(declarations).not.toMatch(/max-height/);
        }
        expect(rule('.company-view')).toMatch(/min-width:\s*0/);
    });

    it('gives Back to results and the content controls a 44px target', () => {
        expect(rule('.company-view-back')).toMatch(/min-height:\s*44px/);
        expect(section).toMatch(/\.company-view \.popup-company-actions \.btn,\s*\.company-view \.card-body :is\(\.btn, \.btn-link\)\s*\{[^}]*min-height:\s*44px/);
    });

    it('wraps a long name instead of overflowing, and stacks the grid before a column gets narrow', () => {
        expect(rule('.company-view-header h2')).toMatch(/overflow-wrap:\s*anywhere/);
        expect(rule('.company-view-header h2')).toMatch(/min-width:\s*0/);
        expect(rule('.company-view .popup-details-grid')).toMatch(/grid-template-areas:\s*"meta" "score" "main"/);
        expect(section).toMatch(/@container company-view \(min-width: 46rem\)[\s\S]*grid-template-columns:\s*minmax\(0, 1fr\) 20rem;\s*grid-template-areas:\s*"meta meta" "main score"/);
    });

    it('puts Back to results first and text-wide on phones and keeps the heading outline off', () => {
        const phone = section.slice(section.indexOf('@media (max-width: 767.98px) {\n    .company-view {'));
        expect(phone).toMatch(/\.company-view \{\s*border:\s*0;\s*border-radius:\s*0;\s*background:\s*transparent;/);
        expect(phone).toMatch(/\.company-view-header\s*\{[^}]*flex-direction:\s*column;[^}]*padding:\s*0;/);
        // Back and the Assistant entry move as one item.
        expect(phone).toMatch(/\.company-view-controls\s*\{\s*order:\s*-1;\s*\}/);
        expect(rule('.company-view-controls')).toMatch(/display:\s*flex;\s*flex:\s*0 0 auto;/);
        expect(phone).not.toMatch(/\.company-view-back\s*\{[^}]*width:\s*100%/);
        expect(section).toMatch(/\[data-bs-theme\] \.homepage-container:has\(\.company-view\) \{\s*padding-top:\s*1rem;/);
        expect(rule('.company-view-header h2:focus')).toMatch(/outline:\s*none/);
        expect(rule('.organization-results-region:focus')).toMatch(/outline:\s*none/);
    });
});

describe('company view visual review round 1 (issue #486)', () => {
    const popupCss = fs.readFileSync(path.join(__dirname, 'popup.css'), 'utf8');
    const section = popupCss.slice(popupCss.indexOf('/* issue #486 company view */'), popupCss.indexOf('/* end issue #486 company view */'));
    const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const block = (selector: string, from = section) => {
        const match = from.match(new RegExp(`${escape(selector)}\\s*\\{([^}]*)\\}`));
        return match ? match[1] : null;
    };

    it('makes the view a named query container, so its own width decides the row layout', () => {
        expect(block('.company-view')).toMatch(/container-type:\s*inline-size/);
        expect(block('.company-view')).toMatch(/container-name:\s*company-view/);
    });

    it('hides the rankings introduction and the whole title strip while a company is open, keeping the h1 for assistive technology', () => {
        const strip = block('.homepage-container:has(.company-view) > .rankings-title-row', popupCss);
        expect(strip).toMatch(/position:\s*absolute/);
        expect(strip).toMatch(/clip:\s*rect\(0, 0, 0, 0\)/);
        expect(strip).not.toMatch(/display:\s*none/);
        const intro = block('.homepage-container:has(.company-view) > .rankings-intro');
        expect(intro).toMatch(/display:\s*none/);
        // The Assistant entry moves into the company view's own header.
        expect(strip).not.toMatch(/justify-content/);
    });

    it('puts the Assistant entry in a page slot; only a slotless page floats a 44px icon-only circle and reserves room', () => {
        expect(block('.assistant-launcher--floating,\n.assistant-restore--floating', popupCss)).toMatch(/position:\s*fixed[\s\S]*width:\s*44px[\s\S]*border-radius:\s*50%/);
        expect(block('.assistant-launcher,\n.assistant-restore', popupCss)).not.toMatch(/position:\s*fixed/);
        expect(popupCss).toMatch(/body:has\(\.assistant-dock--floating\) \.app-content \{\s*padding-bottom: calc\(44px \+ 2rem/);
        expect(popupCss).not.toMatch(/\.assistant-dock \{\s*display: flex;\s*justify-content: flex-end;\s*position: sticky/);
    });

    it('makes not found and load error a compact block of at most 40rem', () => {
        expect(block('.company-view--compact')).toMatch(/max-width:\s*40rem/);
    });

    it('centres the action labels and balances one that wraps', () => {
        const actions = block('.company-view .popup-company-actions .btn');
        expect(actions).toMatch(/justify-content:\s*center/);
        expect(actions).toMatch(/text-align:\s*center/);
        expect(actions).toMatch(/text-wrap:\s*balance/);
    });

    it('keeps the sheet\'s Back label on one line with an ellipsis', () => {
        const label = block('.assistant-back-label');
        expect(label).toMatch(/white-space:\s*nowrap/);
        expect(label).toMatch(/text-overflow:\s*ellipsis/);
        expect(label).toMatch(/overflow:\s*hidden/);
        expect(block('.assistant-back-to-results')).toMatch(/min-width:\s*0/);
    });
});

describe('company view visual review round 2 (issue #486)', () => {
    const popupCss = fs.readFileSync(path.join(__dirname, 'popup.css'), 'utf8');
    const section = popupCss.slice(popupCss.indexOf('/* issue #486 company view */'), popupCss.indexOf('/* end issue #486 company view */'));
    const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const block = (selector: string, from = section) => {
        const match = from.match(new RegExp(`${escape(selector)}\\s*\\{([^}]*)\\}`));
        return match ? match[1] : null;
    };

    it('sizes the name a step smaller only in the narrowest view', () => {
        expect(block('.company-view-header h2')).toMatch(/font-size:\s*1\.75rem;\s*font-weight:\s*700;/);
        const query = section.slice(section.indexOf('@container company-view (max-width: 20rem)'));
        expect(query).toMatch(/^@container company-view \(max-width: 20rem\)/);
        expect(block('.company-view .company-view-header h2', query)).toMatch(/font-size:\s*1\.5rem/);
    });
});

describe('company view fit and open jobs (issue #486c)', () => {
    const popupCss = fs.readFileSync(path.join(__dirname, 'popup.css'), 'utf8');
    const section = popupCss.slice(popupCss.indexOf('/* issue #486 company view */'), popupCss.indexOf('/* end issue #486 company view */'));
    const rule = (selector: string): string => {
        const start = section.indexOf(`${selector} {`);
        expect(start).toBeGreaterThanOrEqual(0);
        return section.slice(start, section.indexOf('}', start));
    };

    test('a fit that is being read again is dimmed without changing its height, and the loading placeholder is not', () => {
        const dim = rule('.company-fit [aria-busy="true"]:not([role="status"])');
        expect(dim).toMatch(/opacity:\s*\.75;/);
        expect(dim).not.toMatch(/height|display|visibility/);
    });

    test('the new rules live inside the #486 section and use no raw z-index', () => {
        expect(section).toContain('.company-fit-figures');
        expect(section).toContain('.company-job-row');
        expect(section.slice(section.indexOf('Fit and open jobs'))).not.toMatch(/z-index/);
    });

    test('the three figures stack as label / value rows when the view is narrow', () => {
        expect(rule('.company-fit-figures')).toContain('repeat(3, auto)');
        const narrow = section.slice(section.indexOf('@container company-view (max-width: 28rem) {\n    .company-fit-figures'));
        expect(narrow).toContain('grid-template-columns: minmax(0, 1fr)');
    });

    test('rows wrap and long text breaks, so nothing overflows sideways', () => {
        expect(rule('.company-fit-row,\n.company-job-row')).toContain('flex-wrap: wrap');
        for (const selector of ['.company-fit-label', '.company-fit-value', '.company-job-meta']) {
            expect(rule(selector)).toContain('min-width: 0');
            expect(rule(selector)).toContain('overflow-wrap: anywhere');
        }
    });

    test('a stand-alone link in the sections is at least 44px high', () => {
        const link = section.slice(section.indexOf('.company-job-link,'));
        expect(link).toContain('min-height: 44px');
        expect(link).toContain("[data-testid='fit-sign-in']");
    });

    test('the action row wraps so View jobs sits beside Ask or under it', () => {
        expect(rule('.company-view .popup-company-actions')).toContain('flex-wrap: wrap');
    });
});

describe('company view visual review round 1 fixes (issue #486c)', () => {
    const popupCss = fs.readFileSync(path.join(__dirname, 'popup.css'), 'utf8');
    const section = popupCss.slice(popupCss.indexOf('/* issue #486 company view */'), popupCss.indexOf('/* end issue #486 company view */'));
    const body = (selector: string, from = section): string => {
        const start = from.indexOf(`${selector} {`);
        expect(start).toBeGreaterThanOrEqual(0);
        return from.slice(start, from.indexOf('}', start));
    };

    test('a jump heading clears the phone top bar, at the breakpoint where the top bar is shown', () => {
        expect(body('.company-view .company-jump-heading')).toContain('scroll-margin-top: 1rem');
        // The top bar's own rule is the max-width 767.98px query higher up.
        const phones = section.slice(section.indexOf('@media (max-width: 767.98px) {\n    .company-view .company-jump-heading'));
        expect(body('.company-view .company-jump-heading', phones)).toContain('scroll-margin-top: 4.5rem');
        expect(popupCss.indexOf('.app-mobile-topbar {\n        position: sticky')).toBeGreaterThan(0);
    });

    test('a jump heading reached from the keyboard shows a ring that outranks the old outline:none', () => {
        const ring = body('.company-view h3.company-jump-heading[tabindex]:focus-visible');
        expect(ring).toMatch(/outline:\s*2px solid/);
        expect(ring).not.toContain('outline: none');
        expect(popupCss).toContain('.popup-details h3[tabindex="-1"]:focus {\n    outline: none;');
        expect(popupCss.indexOf('.popup-details h3[tabindex="-1"]:focus {')).toBeLessThan(popupCss.indexOf('/* issue #486 company view */'));
    });

    test('the two jump buttons share one row on phones', () => {
        expect(body('.company-view .popup-company-jumps')).toContain('display: flex');
        const phones = section.slice(section.indexOf('@media (max-width: 767.98px) {\n    .company-view .popup-company-jumps'));
        expect(body('.company-view .popup-company-jumps', phones)).toContain('flex: 1 1 100%');
        expect(body('.company-view .popup-company-jumps .btn', phones)).toContain('white-space: nowrap');
    });

    test('a value sits near its label, and the three numbers share a baseline', () => {
        expect(body('.company-fit-label')).toContain('flex: 0 1 14rem');
        expect(body('.company-fit-figures .job-match-figure')).toContain('justify-content: space-between');
    });

    test('a limit on what a fact covers is in a colour that is not the muted one', () => {
        expect(body('.company-view .evidence-scope-limited')).toContain('color: #f5c26b');
        expect(body('.company-fit-out-of-scope')).toContain('color: #f5c26b');
    });

    test('the assistant card\'s in-app action is bordered and semibold; Website stays a link', () => {
        const rule = body('.org-card .org-card-view-company');
        expect(rule).toContain('border: 1px solid currentColor');
        expect(rule).toContain('font-weight: 600');
    });

    test('the disclosure summary and the no-link note are 44px high', () => {
        expect(body('.company-fit-legend .how-ranking-works-summary')).toContain('min-height: 44px');
        expect(body('.company-job-no-link')).toContain('min-height: 44px');
    });
});

describe('company view fit sentences never end on one word (issue #584a visual review round 2)', () => {
    const popupCss = fs.readFileSync(path.join(__dirname, 'popup.css'), 'utf8');
    const section = popupCss.slice(popupCss.indexOf('/* issue #486 company view */'), popupCss.indexOf('/* end issue #486 company view */'));

    test('the out-of-scope sentence moves under the label when its column would be narrower than 13rem', () => {
        const start = section.indexOf('.company-fit-out-of-scope {');
        expect(start).toBeGreaterThanOrEqual(0);
        expect(section.slice(start, section.indexOf('}', start))).toContain('flex: 1 1 13rem');
    });

    test('the three fit sentences are balanced, inside the #486 section, with no raw z-index', () => {
        const start = section.indexOf('[data-testid="fit-priorities-none"],');
        expect(start).toBeGreaterThanOrEqual(0);
        const rule = section.slice(start, section.indexOf('}', start));
        expect(rule).toContain('[data-testid="fit-priorities-per-job"],');
        expect(rule).toContain('.company-fit-out-of-scope {');
        expect(rule).toContain('text-wrap: balance');
        expect(rule).not.toContain('z-index');
    });
});

describe('rankings responsive layout, name clamping and disclosure (issue #478 visual round 2)', () => {
    const popupCss = fs.readFileSync(path.join(__dirname, 'popup.css'), 'utf8');
    const phoneBlock = popupCss.match(/@container organization-results \(max-width: 34rem\) \{[\s\S]*?\n\}\n/)![0];
    const mediumBlock = popupCss.match(/@container organization-results \(max-width: 55rem\) \{[\s\S]*?\n\}\n/)![0];

    it('restacks the row on the results container width, not the viewport', () => {
        expect(popupCss).toMatch(/\.organization-results\s*\{[^}]*container:\s*organization-results\s*\/\s*inline-size/);
        expect(mediumBlock).toMatch(/"\.\s+\.\s+evidence evidence evidence"/);
        expect(phoneBlock).toMatch(/"rank tile main score"\s+"chips chips chips chips"\s+"checked checked checked checked"/);
    });

    it('keeps a wide name on one line, wraps a phone name to two lines, and puts the CTA on the caption line', () => {
        expect(popupCss).toMatch(/\.organization-name\s*\{[^}]*-webkit-line-clamp:\s*1/);
        expect(phoneBlock).toMatch(/\.organization-name\s*\{[^}]*-webkit-line-clamp:\s*2/);
        expect(popupCss).not.toMatch(/\.organization-name\s*\{[^}]*white-space:\s*nowrap/);
        expect(phoneBlock).toMatch(/\.organization-cta\s*\{[^}]*grid-area:\s*3 \/ 1 \/ 4 \/ -1;[^}]*justify-self:\s*end[^}]*width:\s*auto/);
        expect(phoneBlock).toMatch(/\.organization-evidence\s*\{\s*display:\s*contents/);
    });

    it('turns "How ranking works" into a small inline link on the rankings page', () => {
        expect(popupCss).toMatch(/\.how-ranking-works--inline\s*\{[^}]*border:\s*0/);
        expect(popupCss).toMatch(/\.how-ranking-works--inline\[open\]\s*\{[^}]*flex:\s*1 1 100%/);
        expect(popupCss).toMatch(/\.how-ranking-works--inline > \.how-ranking-works-summary\s*\{[^}]*text-decoration:\s*underline/);
        expect(popupCss).toMatch(/\.homepage-container:has\(\.company-view\) > \.rankings-intro\s*\{\s*display:\s*none/);
    });

    it('honours reduced motion on the row and its skeleton', () => {
        expect(popupCss).toMatch(/prefers-reduced-motion: reduce\)\s*\{\s*\.organization-row\s*\{\s*transition:\s*none/);
    });

    it('draws a rotating disclosure chevron at every width and honours reduced motion', () => {
        expect(popupCss).toMatch(/\.how-ranking-works-summary::before\s*\{[^}]*rotate\(-45deg\)/);
        expect(popupCss).toMatch(/\.how-ranking-works\[open\] > \.how-ranking-works-summary::before\s*\{[^}]*rotate\(45deg\)/);
        expect(popupCss).toMatch(/prefers-reduced-motion: reduce\)\s*\{\s*\.how-ranking-works-summary::before\s*\{\s*transition:\s*none/);
    });

    it('bounds the empty-state panel', () => {
        expect(popupCss).toMatch(/\.organization-empty-state\s*\{[^}]*max-width:\s*48rem[^}]*padding:\s*1\.25rem/);
    });
});

describe('chat layering and pinned rows (issue #483 adversarial review round 1)', () => {
    const popupCss = fs.readFileSync(path.join(__dirname, 'popup.css'), 'utf8');
    const rule = (selector: string): string => {
        const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return popupCss.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`))![1];
    };
    const zIndex = (selector: string): number => Number(rule(selector).match(/z-index:\s*(\d+)/)![1]);

    it('layers the More menu above the inline panel stack, which it shares a stacking context with', () => {
        expect(zIndex('.chat-more-menu')).toBeGreaterThan(zIndex('.chat-panel-stack'));
    });

    it('never gives the panel body scroll-padding, which would scroll it whenever focus lands in a chat bar', () => {
        expect(popupCss).not.toMatch(/\.assistant-panel-body[^{]*\{[^}]*scroll-padding/);
    });

    it('leaves the action row of an inline panel in flow after the consequence and caps footer notices against the card, falling back to 40% of the view', () => {
        expect(rule('.chat-confirm-dismiss')).not.toMatch(/position:\s*sticky/);
        expect(popupCss).not.toMatch(/\.chat-panel-stack \.chat-confirm-actions\s*\{/);
        expect(rule('.chat-footer-notices')).toMatch(/max-height:\s*var\(--chat-notices-max,\s*40dvh\)/);
    });

    it('lets an open New / Delete confirmation cover the inert composer band, spaces the action row either side of Export first, and keeps a busy Export first readable (visual review round 1)', () => {
        expect(rule('.chat-panel-stack:has(> .chat-confirm-panel[role="group"])')).toMatch(/max-height:\s*var\(--chat-stack-cover-max,\s*var\(--chat-stack-max,\s*none\)\)/);
        expect(popupCss).toMatch(/\.chat-confirm-actions \+ \.chat-confirm-dismiss,\s*\.chat-confirm-dismiss \+ \.chat-confirm-actions\s*\{[^}]*margin-top:\s*\.5rem/);
        expect(rule('.chat-confirm-actions .btn[aria-disabled="true"]')).toMatch(/opacity:\s*1;[^}]*text-decoration:\s*none/);
        expect(rule('#job-search-chat .chat-footer[inert] .form-control')).toMatch(/background-color:\s*var\(--bs-secondary-bg\)/);
        expect(popupCss).toMatch(/@media \(max-height: 30rem\)\s*\{[\s\S]*?\.chat-confirm-panel \.chat-confirm-error\s*\{[^}]*font-size:\s*\.8125rem/);
    });

    it('beats the base failure-text rule in compact mode, aligns the export-error row, and gives the sign-in link a tap target (visual review round 2)', () => {
        // The compact rule must out-specify the base .chat-confirm-error rule that follows it.
        expect(popupCss).not.toMatch(/@media \(max-height: 30rem\)\s*\{[\s\S]*?\n    \.chat-confirm-error\s*\{/);
        expect(popupCss).toMatch(/@media \(min-width: 576px\)\s*\{[\s\S]*?\[data-testid="export-error"\] > \.chat-confirm-dismiss\s*\{\s*margin-top:\s*0/);
        expect(popupCss).toMatch(/@media \(max-width: 575\.98px\)\s*\{\s*\[data-testid="export-error"\]\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*1fr 1fr/);
        expect(popupCss).toMatch(/\[data-testid="export-error"\] > \.chat-confirm-error\s*\{\s*grid-column:\s*1 \/ -1/);
        expect(rule('.chat-confirm-signin')).toMatch(/white-space:\s*nowrap/);
        expect(popupCss).toMatch(/@media \(max-width: 575\.98px\), \(max-height: 30rem\)\s*\{\s*\.chat-confirm-signin\s*\{[^}]*display:\s*inline-block;[^}]*padding-block:\s*\.75rem;[^}]*margin-block:\s*-\.75rem/);
        expect(popupCss).toMatch(/@media \(max-height: 30rem\)\s*\{\s*\.chat-confirm-signin\s*\{[^}]*padding-block:\s*\.875rem;[^}]*margin-block:\s*-\.875rem/);
    });

    it('fills the gap between two stacked panels, dims the footer buttons under [inert], and leaves the sign-in link room above the retry on a short phone (visual review round 3)', () => {
        expect(rule('.chat-panel-stack:has(> .chat-confirm-panel + .chat-confirm-panel)')).toMatch(/background-color:\s*var\(--bs-body-bg\)/);
        expect(rule('#job-search-chat .chat-footer[inert] .btn')).toMatch(/opacity:\s*\.65;[^}]*cursor:\s*default/);
        expect(popupCss).toMatch(/@media \(max-width: 575\.98px\) and \(max-height: 30rem\)\s*\{\s*\.chat-confirm-panel \.chat-confirm-error:has\(\.chat-confirm-signin\)\s*\{[^}]*margin-bottom:\s*\.625rem/);
    });
});

describe('one transcript scroller in the assistant panel (issue #483)', () => {
    const popupCss = fs.readFileSync(path.join(__dirname, 'popup.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    // Every rule as (selector, declarations); a rule inside @media keeps its own selector.
    const rules = Array.from(popupCss.matchAll(/([^{}]+)\{([^{}]*)\}/g))
        .map(([, selector, declarations]) => ({selector: selector.trim().replace(/\s+/g, ' '), declarations}));
    const declared = (selector: string): string => {
        const found = rules.filter((r) => r.selector === selector);
        expect(found.length).toBeGreaterThan(0);
        return found.map((r) => r.declarations).join('\n');
    };

    it('gives the transcript a length flex-basis, so the card\'s minimum is its bars and not the whole conversation', () => {
        const transcript = declared('#job-search-chat .chat-transcript');
        expect(transcript).toMatch(/flex:\s*1 1 0px;/);
        expect(transcript).toMatch(/min-height:\s*0;/);
        expect(transcript).toMatch(/overflow-y:\s*auto;/);
        // `auto` makes the minimum the content; `0%` (what `flex: 1` expands to) is treated as content in an auto-height column.
        const flexes = rules.filter((r) => /\.chat-transcript$|\[role='log'\]$/.test(r.selector) && r.selector.includes('#job-search-chat'))
            .flatMap((r) => r.declarations.match(/flex(?:-basis)?:[^;]*;/g) ?? []);
        expect(flexes).toEqual(['flex: 1 1 0px;']);
    });

    it('lets the chat grow into the panel but never shrink below its own bars', () => {
        expect(declared('.assistant-panel-body #job-search-chat')).toMatch(/flex:\s*1 0 auto;/);
        expect(declared('.assistant-panel-body #job-search-chat')).not.toMatch(/min-height/);
        expect(declared('.assistant-panel-body #job-search-chat > section.card')).toMatch(/flex:\s*1 1 auto;/);
    });

    it('ends the card at the visual viewport with the measured keyboard inset', () => {
        expect(declared('.assistant-panel-body #job-search-chat > section.card'))
            .toMatch(/margin-bottom:\s*var\(--chat-keyboard-inset, 0px\);/);
    });

    it('makes the open priorities block the one that gives way, down to 11rem and never above 60%', () => {
        const row = declared('.priorities-sidebar');
        expect(row).toMatch(/flex:\s*0 0 auto;/);
        expect(row).toMatch(/max-height:\s*60%;/);
        expect(row.match(/max-height:/g)).toHaveLength(1);
        const open = declared('.priorities-sidebar:has(.priorities-scroll)');
        expect(open).toMatch(/flex-shrink:\s*1;/);
        expect(open).toMatch(/min-height:\s*min\(11rem, 100%\);/);
        expect(declared('.assistant-panel-body:has(> .priorities-sidebar .priorities-scroll) #job-search-chat .chat-transcript'))
            .toMatch(/min-height:\s*4\.5rem;/);
    });

    it('pins nothing in the chat: no rule that names the chat, the panel body or the priorities block is sticky, bar three known ones', () => {
        const sticky = rules.filter((r) => /#job-search-chat|\.chat-|\.assistant-panel-body|\.priorities-sidebar/.test(r.selector)
            && /position:\s*sticky/.test(r.declarations));
        // Only the priorities editor's own bars pin; no bar of the chat does, and the confirmation's action row follows its consequence in flow (issue #547).
        expect(sticky.map((r) => r.selector)).toEqual([
            '.priorities-sidebar .priorities-applied > .chat-actions, .priorities-sidebar .priorities-confirm > .chat-actions',
            '.priorities-review > .chat-actions',
            '.priorities-sidebar .priorities-review-compact > .pref-change-error',
        ]);
    });

    it('has no trace of the panel-scroll mode or the priorities pin', () => {
        ['data-scroll-owner', 'data-pinned', '--chat-band-top', '--chat-band-bottom', '--priorities-open-h',
            '--priorities-body-pad', '--priorities-room', '--priorities-chat-floor'].forEach((name) => {
            expect(popupCss).not.toContain(name);
        });
    });

    it('at 480px tall and less hides the disclaimer and the row\'s summary visually, keeping both for assistive technology', () => {
        const short = popupCss.split('@media (max-height: 480px)').slice(1).map((part) => part.slice(0, part.indexOf('\n}')));
        expect(short).toHaveLength(2);
        const clipped = /position:\s*absolute;[^}]*width:\s*1px;[^}]*height:\s*1px;[^}]*clip:\s*rect\(0, 0, 0, 0\);/;
        const all = short.join('\n');
        expect(all).toMatch(new RegExp(`#job-search-chat form \\.chat-disclaimer\\s*\\{[^}]*${clipped.source}`));
        expect(all).toMatch(new RegExp(`\\.priorities-summary-toggle\\[aria-expanded='false'\\] \\.priorities-summary\\s*\\{[^}]*${clipped.source}`));
        // The one-line row keeps its Edit button off the divider under it.
        expect(all).toMatch(/\.assistant-panel-body > \.priorities-sidebar\s*\{\s*padding-block:\s*0 \.25rem;/);
        // More opens beside its button, so a second press on the button closes it, and scrolls inside itself, so Delete is reachable with the body at rest.
        expect(all).toMatch(/\.chat-more-menu\s*\{\s*top:\s*0;\s*right:\s*calc\(100% \+ \.25rem\);[^}]*max-width:\s*calc\(100cqw - 7\.5rem\);[^}]*max-height:\s*calc\(100dvh - 11rem\);[^}]*overflow-y:\s*auto;[^}]*overscroll-behavior:\s*contain;/);
        // The 300px drawer has no room beside the button; its menu opens below it, clear of the button.
        expect(all).toMatch(/\.assistant-panel--drawer \.chat-more-menu\s*\{\s*top:\s*calc\(100% \+ \.25rem\);\s*right:\s*0;[^}]*max-height:\s*calc\(100dvh - 14rem\);/);
        // The unread pill sits on the footer's top edge, so its centre stays clear of the header above a short transcript.
        expect(all).toMatch(/#job-search-chat \.chat-footer > \.chat-jump-row\s*\{\s*bottom:\s*100%;\s*\}/);
        expect(declared('#job-search-chat .chat-footer > .chat-jump-row'))
            .toMatch(/bottom:\s*calc\(100% \+ 1\.5rem - min\(1\.5rem, var\(--chat-keyboard-inset, 0px\)\)\);/);
        expect(all).toMatch(/#job-search-chat \.empty-history-lead\s*\{[^}]*font-size:\s*\.875rem;[^}]*line-height:\s*1\.3;/);
        expect(all).not.toMatch(/display:\s*none|visibility:\s*hidden/);
        // Above 480px the disclaimer is laid out normally.
        expect(declared('#job-search-chat form .chat-disclaimer')).toMatch(/margin:\s*\.5rem 0 0;/);
    });

    it('pins the editor footer over the fields that scroll under it, inside the block\'s own stacking context', () => {
        expect(declared('.priorities-sidebar .priorities-scroll')).toMatch(/isolation:\s*isolate;/);
        expect(declared('.priorities-sidebar .priorities-footer')).toMatch(/z-index:\s*var\(--z-assistant\);/);
    });

    it('keeps the docked transcript box clear of the composer band, except on short panels', () => {
        expect(popupCss).toMatch(/@media \(min-width: 768px\) and \(min-height: 481px\) \{\s*\.assistant-panel #job-search-chat \.chat-transcript\s*\{\s*margin-bottom:\s*\.5rem;/);
    });
});

describe('notices in the transcript and collapsing footer notices (issue #483)', () => {
    const popupCss = fs.readFileSync(path.join(__dirname, 'popup.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const rules = Array.from(popupCss.matchAll(/([^{}]+)\{([^{}]*)\}/g))
        .map(([, selector, declarations]) => ({selector: selector.trim().replace(/\s+/g, ' '), declarations}));
    const declared = (selector: string): string => {
        const found = rules.filter((r) => r.selector === selector);
        expect(found.length).toBeGreaterThan(0);
        return found.map((r) => r.declarations).join('\n');
    };

    it('stacks the diff rows of a notice in the transcript, so a value never sits in a sliver beside its name', () => {
        const item = declared('#job-search-chat .chat-transcript-notice .pref-change-item');
        expect(item).toMatch(/display:\s*flex;/);
        expect(item).toMatch(/flex-direction:\s*column;/);
    });

    it('wraps the notice\'s actions and keeps each label whole', () => {
        expect(declared('#job-search-chat .chat-transcript-notice .chat-actions')).toMatch(/flex-wrap:\s*wrap;/);
        const button = declared('#job-search-chat .chat-transcript-notice .chat-btn');
        expect(button).toMatch(/flex:\s*0 0 auto;/);
        expect(button).toMatch(/white-space:\s*nowrap;/);
    });

    it('clamps a collapsed error to two lines, on the one element that holds its whole text', () => {
        const text = declared('#job-search-chat .chat-footer-notices.is-collapsed .chat-error-text');
        expect(text).toMatch(/-webkit-line-clamp:\s*2;/);
        expect(text).toMatch(/overflow:\s*hidden;/);
        expect(text).toMatch(/line-height:\s*1\.25;/);
        expect(text).not.toMatch(/nowrap/);
        // Nothing hides the error itself; a folded status notice keeps only its title in the row.
        expect(popupCss).not.toMatch(/\.chat-error-(?:text|alert|row)[^{]*\{[^}]*display:\s*none/);
        const folded = '#job-search-chat .chat-footer-notices.is-collapsed';
        expect(declared(`${folded} .assistant-status-icon, ${folded} .assistant-status-body, ${folded} .assistant-status-notice-actions`))
            .toMatch(/display:\s*none !important;/);
        expect(declared(`${folded} [data-testid='assistant-status-notice']`)).not.toMatch(/display:\s*none/);
    });

    it('sits a notice closer to the reply that produced it than to the next message', () => {
        expect(declared('#job-search-chat .chat-transcript-notice')).toMatch(/margin:\s*0 0 1rem;/);
    });

    it('takes the docked log\'s 16px turn gap back above a notice', () => {
        expect(declared('body.assistant-docked #job-search-chat [role=\'log\'] > .chat-transcript-notice')).toMatch(/margin:\s*-1rem 0 0;/);
    });

    it('keeps the toggle at the bottom right of the row whether collapsed or expanded', () => {
        expect(declared('#job-search-chat .chat-footer-notices.is-collapsed > .chat-notices-toggle')).toMatch(/align-self:\s*flex-end;/);
    });

    it('scrolls a control reached with Tab clear of the jump pill', () => {
        expect(declared('#job-search-chat .chat-transcript')).toMatch(/scroll-padding-bottom:\s*4\.5rem;/);
    });

    it('gives the plain banner a 44px close button like the other notices, and a wrapped value keeps its arrow', () => {
        expect(declared('#job-search-chat .chat-transcript-notice .alert.chat-pref-alert')).toMatch(/min-height:\s*44px;/);
        expect(declared('#job-search-chat .chat-transcript-notice .pref-change-arrow')).toMatch(/display:\s*none;/);
        expect(declared('#job-search-chat .chat-transcript-notice .pref-change-new::before')).toMatch(/content:/);
        // A list of chips carries the arrow on its first chip, so the arrow wraps with it.
        expect(declared('#job-search-chat .chat-transcript-notice .pref-change-new > .pref-change-token:first-child::before')).toMatch(/position:\s*absolute;/);
        expect(declared('#job-search-chat .chat-transcript-notice .pref-change-new:has(> .pref-change-token)::before')).toMatch(/display:\s*none;/);
    });

    it('keeps the toggle a 44px target, the last row of the area, right-aligned while the error is expanded', () => {
        expect(declared('#job-search-chat .chat-notices-toggle')).toMatch(/min-block-size:\s*44px;/);
        expect(declared('#job-search-chat .chat-footer-notices:not(.is-collapsed) > .chat-notices-toggle'))
            .toMatch(/align-self:\s*flex-end;/);
        // The details scroll above it; the toggle itself is never inside that scroll.
        expect(declared('.chat-footer-notices .chat-notices-body')).toMatch(/overflow-y:\s*auto;/);
        expect(declared('.chat-footer-notices')).toMatch(/flex-direction:\s*column;/);
    });

    it('leaves the folded status notice unpositioned so it is never painted over Retry (no z-index: the layer tokens stay the contract)', () => {
        const folded = declared('#job-search-chat .chat-footer-notices.is-collapsed [data-testid=\'assistant-status-notice\']');
        expect(folded).toMatch(/(?:^|[\s;])position:\s*static;/);
        expect(folded).not.toMatch(/z-index/);
    });

    it('keeps the expanded toggle inside the box Details had, so a second press cannot reach Retry', () => {
        const toggle = declared('#job-search-chat .chat-footer-notices:not(.is-collapsed) > .chat-notices-toggle');
        expect(toggle).toMatch(/inline-size:\s*min-content;/);
        expect(toggle).toMatch(/white-space:\s*normal;/);
    });

    it('lets the error take a third line in the 300-340px drawer only, and sets the disclaimer in 11px type on the narrowest phones', () => {
        expect(popupCss).toMatch(/@media \(min-width: 768px\) \{\s*@container assistant-panel \(max-width: 21\.5rem\) \{\s*#job-search-chat \.chat-footer-notices\.is-collapsed:not\(\.has-status\) \.chat-error-text \{\s*-webkit-line-clamp:\s*3;/);
        expect(popupCss).toMatch(/@media \(max-width: 340px\) \{\s*#job-search-chat form \.chat-disclaimer \{\s*font-size:\s*\.6875rem;/);
    });

    it('keeps the expanded notices under the existing cap with an inner scroll', () => {
        const notices = declared('.chat-footer-notices');
        expect(notices).toMatch(/max-height:\s*var\(--chat-notices-max, 40dvh\);/);
        expect(declared('.chat-footer-notices .chat-notices-body')).toMatch(/overflow-y:\s*auto;/);
    });
});

describe('job-match figures, notices and contained transcript (issue #473 visual round 2)', () => {
    const popupCss = fs.readFileSync(path.join(__dirname, 'popup.css'), 'utf8');
    const containerBlocks = (width: string) => Array.from(
        popupCss.matchAll(new RegExp(`@container job-match \\(max-width: ${width}\\) \\{([\\s\\S]*?)\\n\\}`, 'g')),
    ).map((match) => match[1]).join('\n');

    it('sizes the panel as a container, since it is narrower at 768px than on a 375px phone', () => {
        expect(popupCss).toMatch(/#job-match-panel\s*\{[^}]*container:\s*job-match \/ inline-size/);
    });

    // Compact rows (issue #619) replace the three-column figure grid on purpose.
    it('lays figures label beside value, and in equal columns under one heading on a wider panel', () => {
        expect(popupCss).toMatch(/#job-match-panel \.job-match-figure\s*\{\s*display:\s*flex;\s*align-items:\s*baseline/);
        expect(popupCss).toMatch(/#job-match-panel \.job-match-figure-label\s*\{[^}]*overflow-wrap:\s*anywhere/);
        const wide = popupCss.slice(popupCss.indexOf('@container job-match (min-width: 42rem)'));
        expect(wide).toMatch(/\.job-match-columns\s*\{\s*display:\s*grid/);
        expect(wide).toMatch(/\.job-match-figure\s*\{\s*width:\s*5rem/);
        // Each row keeps its labels for assistive technology: clipped, never display:none.
        expect(wide).toMatch(/\.job-match-card \.job-match-figure-label\s*\{\s*position:\s*absolute;[^}]*clip-path:\s*inset\(50%\)/);
    });

    it('states the figures\' base rules before the container queries that restack them', () => {
        const base = popupCss.indexOf('\n#job-match-panel .job-match-figures {');
        expect(base).toBeGreaterThan(-1);
        expect(base).toBeLessThan(popupCss.indexOf('@container job-match (min-width: 42rem)'));
    });

    it('keeps a wrapped chip a pill, and stacks the notice on a narrow panel', () => {
        const narrow = containerBlocks('26rem');
        // The separator travels with the label (JobMatchPanel.tsx), so it is never hidden or given its own line.
        expect(popupCss).not.toMatch(/\.job-match-chip-qualifier\s*\{\s*flex-basis:\s*100%/);
        expect(popupCss).not.toMatch(/\.job-match-chip-sep\s*\{\s*display:\s*none/);
        expect(narrow).toMatch(/\.job-match-stale-banner\s*\{[^}]*grid-template-columns:\s*auto minmax\(0, 1fr\);/);
        expect(narrow).toMatch(/\.job-match-stale-refresh\s*\{[^}]*grid-column:\s*2/);
        expect(popupCss).toMatch(/\.job-match-chip \.evidence-badge-profile \.evidence-badge-marker\s*\{\s*display:\s*none/);
    });

    it('makes the transcript the containing block of its visually-hidden text', () => {
        expect(popupCss).toMatch(/#job-search-chat \.chat-transcript\s*\{[^}]*position:\s*relative/);
    });

    it('keeps the focused panel heading clear of the sticky phone top bar, with a visible ring', () => {
        expect(popupCss).toMatch(/#job-match-panel \.job-match-panel-title\s*\{\s*scroll-margin-top:\s*4\.5rem/);
        expect(popupCss).toMatch(/#job-match-panel \.job-match-panel-title:focus-visible\s*\{[^}]*outline:\s*3px solid/);
    });

    it('labels the reply-time snapshot on assistant cards in the card’s muted ink', () => {
        expect(popupCss).toMatch(/\.org-card \.org-card-evidence-label\s*\{[^}]*color:\s*#cbd5e1/);
    });

    it('bolds the changed qualifier', () => {
        expect(popupCss).toMatch(/\.job-match-chip--changed \.job-match-chip-qualifier\s*\{\s*font-weight:\s*600/);
    });

    it('shows a busy re-check control as unavailable without removing it from the tab order', () => {
        expect(popupCss).toMatch(/#job-match-panel \[aria-disabled="true"\]\s*\{[^}]*opacity:\s*\.65;[^}]*cursor:\s*default/);
    });

    it('gives the legend the panel\u2019s sky focus ring and a denser type size on narrow panels', () => {
        expect(popupCss).toMatch(/#job-match-panel \.how-ranking-works-summary:focus-visible\s*\{\s*outline-color:\s*#93c5fd/);
        const narrow = containerBlocks('26rem');
        expect(narrow).toMatch(/\.job-match-legend \.how-ranking-works-content\s*\{\s*font-size:\s*\.875rem;\s*line-height:\s*1\.45/);
        expect(narrow).toMatch(/\.job-match-legend \.ranking-definitions dt\s*\{\s*margin-top:\s*\.5rem/);
    });

    it('lets a reply with cards use the whole row in the narrowest assistant panel, in one line', () => {
        const rule = popupCss.split('\n').filter((line) => line.includes('.chat-bubble-assistant:has(.org-card)'));
        expect(rule).toHaveLength(1);
        expect(rule[0]).toMatch(/^@container assistant-panel \(max-width: 20rem\) \{ #job-search-chat \.chat-bubble-assistant:has\(\.org-card\) \{ max-width: 100% !important; \} \}$/);
    });
});

describe('collapsed priorities row and review step (issue #480 adversarial review round 3)', () => {
    const popupCss = fs.readFileSync(path.join(__dirname, 'popup.css'), 'utf8');

    it('puts the counts on their own line on phones up to 374px and in the 768-999px drawer', () => {
        expect(popupCss).toMatch(
            /@media \(max-width: 374\.98px\), \(min-width: 768px\) and \(max-width: 999\.98px\) \{\s*\.priorities-summary \{ flex-direction: column; \}/,
        );
    });

    it('dims This search only while its request runs', () => {
        expect(popupCss).toMatch(/\.priorities-review-search\[aria-disabled='true'\] \{ opacity: 0\.65; \}/);
    });
});

describe('job-match panel result refresh styles (issue #485)', () => {
    const popupCss = fs.readFileSync(path.join(__dirname, 'popup.css'), 'utf8');

    it('keeps the new rules in their own section ahead of the result-card rules, never at the end of the file', () => {
        const start = popupCss.indexOf('/* issue #485 result refresh */');
        const next = popupCss.indexOf('/* Job-search result cards (issue #396) */');
        expect(start).toBeGreaterThan(0);
        expect(next).toBeGreaterThan(start);
        expect(popupCss.indexOf('/* issue #485 result refresh */', start + 1)).toBe(-1);
        expect(popupCss.slice(start, next)).toMatch(/#job-match-panel a\.btn \{\s*display: inline-flex;\s*align-items: center;\s*justify-content: center;\s*\}/);
    });

    it('needs no indent for the folded line: it sits inside the message column', () => {
        const start = popupCss.indexOf('/* issue #485 result refresh */');
        const next = popupCss.indexOf('/* Job-search result cards (issue #396) */');
        expect(popupCss.slice(start, next)).not.toContain('job-match-notice-folded');
    });

    it('keeps the icon of a box with no button on its first line, and leaves the stale banner with a button centred', () => {
        const start = popupCss.indexOf('/* issue #485 result refresh */');
        const next = popupCss.indexOf('/* Job-search result cards (issue #396) */');
        expect(popupCss.slice(start, next)).toMatch(
            /#job-match-panel \.job-match-stale-banner--plain \.job-match-stale-icon \{\s*align-self: start;\s*margin-top: 0\.125rem;\s*\}/,
        );
        // The wide-screen rule that centres the items is still there, for the box with a button.
        expect(popupCss).toMatch(/@media \(min-width: 576px\) \{\s*#job-match-panel \.job-match-stale-banner \{\s*grid-template-columns: auto minmax\(0, 1fr\) auto;\s*align-items: center;/);
    });

    it('keeps the icon of a notice with a folded reason on the sentence\u2019s line, button or not', () => {
        const start = popupCss.indexOf('/* issue #485 result refresh */');
        const next = popupCss.indexOf('/* Job-search result cards (issue #396) */');
        expect(popupCss.slice(start, next)).toMatch(
            /#job-match-panel \.job-match-stale-banner--folded \.job-match-stale-icon \{\s*align-self: start;\s*margin-top: 0\.125rem;\s*\}/,
        );
    });

    it('never wraps the label of the Refresh results button, and keeps it a 44px control', () => {
        const start = popupCss.indexOf('/* issue #485 result refresh */');
        const next = popupCss.indexOf('/* Job-search result cards (issue #396) */');
        expect(popupCss.slice(start, next)).toMatch(/#job-match-panel \.job-match-updated-refresh \{\s*white-space: nowrap;\s*\}/);
        // The 44px floor comes from the panel-wide button rule, which the notice button inherits.
        expect(popupCss).toMatch(/#job-match-panel \.btn \{\s*min-height: 44px;\s*min-width: 44px;\s*\}/);
    });

    it('lays out the rankings notice so its button keeps one line and a 44px target (485c)', () => {
        const start = popupCss.indexOf('/* issue #485 result refresh */');
        const next = popupCss.indexOf('/* Job-search result cards (issue #396) */');
        const section = popupCss.slice(start, next);
        expect(section).toMatch(/\.rankings-updated-notice \{\s*display: flex;\s*flex-wrap: wrap;/);
        expect(section).toMatch(/\.rankings-updated-notice \.rankings-updated-refresh \{\s*white-space: nowrap;\s*min-height: 44px;\s*min-width: 8\.5rem;[^\n]*\s*\}/);
        expect(section).toMatch(/\.rankings-updated-notice \.rankings-updated-error \{\s*color: var\(--bs-danger-text-emphasis\);/);
        expect(section).toMatch(/#rankings-heading:focus-visible \{\s*outline: 3px solid var\(--bs-warning\);\s*outline-offset: 2px;/);
        expect(section).toMatch(/\.rankings-updated-refresh\[aria-disabled="true"\] \{\s*cursor: progress;/);
    });

    it('keeps the heading ring around the title and the "Updated" mark in its reserved line (485c, 617)', () => {
        const start = popupCss.indexOf('/* issue #485 result refresh */');
        const next = popupCss.indexOf('/* Job-search result cards (issue #396) */');
        const section = popupCss.slice(start, next);
        expect(section).toMatch(/#rankings-heading \{\s*width: fit-content;\s*\}/);
        // The mark sits on the count's second reserved line with the coverage and the loading words,
        // its room reserved while invisible, so its arrival moves nothing (issue #617).
        expect(popupCss).toMatch(/\.organization-results-count \.badge \{ white-space: nowrap; \}/);
        // Up to 575px the count is two reserved lines, never a one-line ellipsis: the count words
        // are the first grid row, and the second holds whichever ONE of the coverage, the loading
        // words or the mark shows (so nothing can overlap, whatever the text size or spacing).
        expect(popupCss).toMatch(/\.rankings-toolbar-count-text \{\s*display: grid;\s*grid-template-columns: minmax\(0, 1fr\);\s*grid-auto-rows: auto;\s*align-items: start;/);
        expect(popupCss).toMatch(/\.organization-results-count \{\s*display: contents;\s*\}/);
        expect(popupCss).toMatch(/\.organization-results-count \.organization-common-coverage,\s*\.organization-results-count \.badge,\s*\.rankings-toolbar-count-text \.choices-status \{\s*grid-column: 1;\s*grid-row: 2;/);
        expect(popupCss).toMatch(/\.rankings-toolbar-count-text::after \{\s*content: "";\s*grid-column: 1;\s*grid-row: 2;\s*min-height: 1\.5em;/);
        // The empty slot is a live region: it is visually hidden, never display:none, so it
        // stays in the accessibility tree and an error that fills it is announced.
        const slotRule = popupCss.match(/\.choices-status-slot:empty\s*\{([^}]*)\}/)![1];
        expect(slotRule).not.toMatch(/display\s*:/);
        for (const decl of ['position: absolute', 'width: 1px', 'height: 1px', 'margin: -1px', 'overflow: hidden',
            'clip-path: inset(50%)', 'white-space: nowrap']) {
            expect(slotRule).toContain(decl);
        }
        // The display:block of the coverage comes BEFORE the rule that hides it (loading words,
        // the mark, a count of 100 or more), so the hiding wins at 360-575px.
        const block = popupCss.indexOf('.organization-results-count .organization-common-coverage {\n        display: block;');
        const hide = popupCss.indexOf('.organization-results-count--long .organization-common-coverage {\n        display: none;');
        expect(block).toBeGreaterThan(-1);
        expect(hide).toBeGreaterThan(block);
        expect(popupCss).not.toMatch(/text-overflow: ellipsis;\s*\}\s*\.organization-results-count \.organization-common-coverage-value/);
        // The status takes a full-width line of its own after the count and the pager, so the
        // top pager never moves between states; its words stay at every width.
        expect(popupCss).toMatch(/\.rankings-toolbar-count > \.choices-status-slot \{\s*flex: 1 1 100%;\s*order: 3;/);
        expect(popupCss).toMatch(/\.rankings-toolbar-pager \{\s*order: 2;/);
        expect(popupCss).not.toMatch(/\.choices-status:not\(\.choices-status-error\) \.choices-status-text/);
        expect(popupCss).toMatch(/\.organization-meta > span:not\(:last-child\)::after \{\s*content: "\\00b7"/);
    });

    it('scopes the heading scroll margin to the widths that show the sticky top bar', () => {
        expect(popupCss).toMatch(/@media \(max-width: 767\.98px\) \{\s*#job-match-panel \.job-match-panel-title \{ scroll-margin-top: 4\.5rem; \}\s*\}/);
        expect(popupCss).not.toMatch(/^#job-match-panel \.job-match-panel-title \{ scroll-margin-top/m);
    });
});

describe('auth action links keep the touch floor, the amber focus ring and balanced text (issue #538b visual round 1)', () => {
    const popupCss = fs.readFileSync(path.join(__dirname, 'popup.css'), 'utf8');

    it('makes an auth action a 44px-tall flex-centred control', () => {
        expect(popupCss).toMatch(
            /\.auth-container \.auth-action \{\s*display: inline-flex;\s*align-items: center;\s*justify-content: center;\s*min-height: 44px;\s*\}/,
        );
    });

    it('draws the site\u2019s 3px amber focus ring instead of Bootstrap\u2019s halo', () => {
        expect(popupCss).toMatch(
            /\.auth-container \.auth-action:focus-visible \{\s*outline: 3px solid var\(--bs-warning\);\s*outline-offset: 2px;\s*box-shadow: none;\s*\}/,
        );
    });

    it('balances the sentence so it never ends on one word', () => {
        expect(popupCss).toMatch(
            /\.auth-container \.auth-note \{\s*text-wrap: balance;\s*text-wrap: pretty;\s*\}/,
        );
    });
});

describe('rankings round 3: chips never cut, headings, touch targets (issue #617)', () => {
    const popupCss = fs.readFileSync(path.join(__dirname, 'popup.css'), 'utf8');

    it('folds the 3rd and later chips into a +N chip by container width instead of cutting a chip', () => {
        expect(popupCss).toMatch(/\.crank-chip--more \{\s*display: none;/);
        expect(popupCss).toMatch(/@container evidence \(width < 14rem\) \{\s*\.crank-chip:nth-child\(n\+2\):not\(\.crank-chip--more\) \{ display: none; \}\s*\.crank-chip--more-tiny \{ display: inline-block; \}/);
        expect(popupCss).toMatch(/@container evidence \(14rem <= width < 21rem\) \{\s*\.crank-chip:nth-child\(n\+3\):not\(\.crank-chip--more\) \{ display: none; \}\s*\.crank-chip--more-narrow/);
        expect(popupCss).toMatch(/@container evidence \(21rem <= width < 34rem\) \{\s*\.crank-chip:nth-child\(n\+4\):not\(\.crank-chip--more\) \{ display: none; \}\s*\.crank-chip--more-mid/);
    });

    it('keeps the page H1 the largest heading on the readable pages', () => {
        expect(popupCss).toMatch(/\.readable-page-container h2 \{\s*margin: 2rem 0 \.5rem;\s*font-size: 1\.375rem;\s*font-weight: 600;\s*line-height: 1\.3;/);
        expect(popupCss).toMatch(/\.readable-page-container h3 \{\s*font-size: 1\.125rem;\s*font-weight: 600;/);
    });

    it('puts the company view\'s Assistant entry in its header and hides the title strip', () => {
        expect(popupCss).toMatch(/\.company-view-header \{[^}]*align-items: flex-start;\s*gap: \.5rem;/);
        // The name's block grows, so Back and the Assistant entry sit at the end.
        expect(popupCss).toMatch(/\.company-view-identity \{[^}]*flex: 1 1 14rem;/);
        expect(popupCss).toMatch(/\.homepage-container:has\(\.company-view\) > \.rankings-title-row \{\s*position: absolute;/);
    });

    it('hides the subtitle on phones instead of cutting it and keeps a 44px "How ranking works"', () => {
        const phone = popupCss.slice(popupCss.indexOf('@media (max-width: 575.98px) {\n    /* First screen'));
        expect(phone).toMatch(/\.rankings-subtitle \{\s*display: none;/);
        expect(phone).toMatch(/\.how-ranking-works--inline > \.how-ranking-works-summary \{\s*min-height: 44px;/);
        expect(popupCss).not.toMatch(/min-height: 32px/);
        expect(phone).toMatch(/\.organization-filter-short \{\s*display: inline;/);
    });
});

describe('rankings round 2 palette, header and mobile first screen (issue #617)', () => {
    const popupCss = fs.readFileSync(path.join(__dirname, 'popup.css'), 'utf8');
    const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const block = (selector: string, from: string) => {
        const match = from.match(new RegExp(`${escape(selector)}\\s*\\{([^}]*)\\}`));
        return match ? match[1] : null;
    };
    const dark = popupCss.slice(popupCss.indexOf('Issue #617 round 2: one blue on navy surfaces'));

    it('declares one blue and navy surfaces under the dark theme and keeps stray blues out', () => {
        for (const decl of ['--bs-body-bg: #0c1620', '--bs-tertiary-bg: #132131', '--crank-row-border: #24364b', '--bs-secondary-bg: #142235',
            '--bs-border-color: #1f2d3d', '--bs-primary: #60a5fa', '--bs-primary-rgb: 96, 165, 250', '--bs-link-color: #93c5fd']) {
            expect(dark).toContain(decl);
        }
        expect(dark).toMatch(/\.btn-primary \{\s*--bs-btn-color: #0b1220;\s*--bs-btn-bg: #60a5fa;/);
        expect(dark).toMatch(/--bs-pagination-active-color: #0b1220;\s*--bs-pagination-active-bg: #60a5fa;/);
        expect(dark).toMatch(/\.text-bg-primary \{\s*color: #0b1220 !important;/);
        // Forced colors: the score bar and the chips keep a system-colour fill and border.
        const forced = popupCss.slice(popupCss.indexOf('@media (forced-colors: active)'));
        expect(forced).toMatch(/\.organization-score-bar > span \{\s*background: CanvasText;\s*forced-color-adjust: none;/);
        expect(forced).toMatch(/\.crank-chip \{\s*border: 1px solid CanvasText;/);
        expect(popupCss).not.toMatch(/#0d6efd/i);
        expect(popupCss).not.toMatch(/#38bdf8/i);
    });

    it('draws the score bar flat neutral, the chips as borderless tints and the CTA quiet until hover or focus', () => {
        expect(block('.organization-score-bar > span', popupCss)).toMatch(/background:\s*#94a3b8/);
        expect(block('.crank-chip', popupCss)).toMatch(/border:\s*0[\s\S]*color-mix\(in srgb, currentColor 16%, transparent\)/);
        expect(popupCss).not.toMatch(/\.crank-chip--[a-z]+ \{[^}]*dashed/);
        expect(block('.organization-cta', popupCss)).toMatch(/background:\s*transparent;\s*color:\s*#93c5fd/);
        expect(popupCss).toMatch(/\.organization-row:hover \.organization-cta,\s*\.organization-row:focus-visible \.organization-cta \{[^}]*background:\s*#60a5fa;[^}]*color:\s*#0b1220/);
    });

    it('lays the wide row on one grid with a header row on it from 34rem, and no row grows past its chips', () => {
        expect(block('.organization-row', popupCss)).toContain('grid-template-columns: 2rem 2.5rem minmax(14rem, 17.5rem) minmax(15rem, 1fr) 6.5rem auto;');
        expect(block('.organization-list-header', popupCss)).toContain('grid-template-columns: 2rem 2.5rem minmax(14rem, 17.5rem) minmax(15rem, 1fr) 6.5rem auto;');
        expect(block('.organization-list-header', popupCss)).toMatch(/font-size:\s*11px;[\s\S]*letter-spacing:\s*\.06em;[\s\S]*text-transform:\s*uppercase/);
        expect(popupCss).toMatch(/@container organization-results \(min-width: 34rem\) \{\s*\.organization-list-header \{ display: grid; \}/);
        expect(block('.crank-chips', popupCss)).toMatch(/container:\s*evidence \/ inline-size;[\s\S]*flex-wrap:\s*nowrap/);
        expect(block('.crank-chips', popupCss)).not.toMatch(/overflow/);
        expect(block('.crank-chip', popupCss)).not.toMatch(/text-overflow/);
        expect(block('.organization-evidence', popupCss)).toMatch(/display:\s*grid;\s*gap:\s*\.125rem/);
        expect(block('.organization-checked', popupCss)).toMatch(/font-size:\s*\.75rem;[\s\S]*white-space:\s*nowrap/);
    });

    it('gives the title its type, the controls .75rem corners and the bottom pager the top one\'s alignment', () => {
        expect(block('.rankings-title,\n.page-title-row > h1', popupCss)).toMatch(/font-size:\s*1\.75rem;\s*font-weight:\s*700;\s*letter-spacing:\s*-\.01em;\s*line-height:\s*1\.2/);
        expect(block('.organization-search .form-control', popupCss)).toMatch(/border-radius:\s*\.75rem/);
        expect(block('.rankings-toolbar .form-select', popupCss)).toMatch(/border-radius:\s*\.75rem/);
        expect(block('.rankings-suggest', popupCss)).toMatch(/border-radius:\s*\.75rem;\s*font-size:\s*\.875rem/);
        expect(block('.rankings-pager-bottom .pagination', popupCss)).toMatch(/justify-content:\s*flex-end/);
    });

    it('builds the phone first screen: 56px bar, one line for Sort by and the vesting toggle, no top pager', () => {
        const phone = dark.slice(dark.indexOf('@media (max-width: 575.98px)'));
        expect(dark).toMatch(/\.app-mobile-topbar \{\s*justify-content: space-between;\s*gap: \.5rem;\s*min-height: 56px/);
        expect(phone).toMatch(/\.rankings-toolbar \{\s*display: grid;\s*grid-template-columns: 1fr auto;/);
        expect(phone).toMatch(/\.rankings-toolbar-pager \{\s*display: none;/);
        expect(phone).toMatch(/\.visually-hidden-narrow \{\s*position: absolute;/);
    });

    it('drops the stray line above the menu divider and mutes Logout', () => {
        expect(block('[data-nav-drawer] .app-nav-brand', popupCss)).toMatch(/border-bottom:\s*0/);
        expect(block('.app-nav-link--logout', popupCss)).toMatch(/color:\s*var\(--bs-secondary-color\)/);
    });
});

describe('Job Search and the phone sheet (issue #619)', () => {
    const popupCss = fs.readFileSync(path.join(__dirname, 'popup.css'), 'utf8');
    const rule = (selector: string): string => {
        const start = popupCss.indexOf(`\n${selector} {`);
        expect(start).toBeGreaterThan(-1);
        return popupCss.slice(start, popupCss.indexOf('}', start));
    };

    it('fills the page column from the title\'s left edge, with no width cap (issue #619 compact rows)', () => {
        const panel = popupCss.match(/#job-match-panel\s*\{[^}]*container:\s*job-match[^}]*\}/);
        expect(panel).not.toBeNull();
        expect(panel![0]).not.toMatch(/max-width|margin-inline/);
    });

    it('gives each name link a hit layer of its own, so no padding or later text eats it', () => {
        const name = rule('#job-match-panel .job-match-name');
        expect(name).toMatch(/position:\s*relative;\s*line-height:\s*1\.5rem/);
        expect(name).not.toMatch(/padding/);
        expect(popupCss).toMatch(/\.job-match-name::after \{ content: ''; position: absolute; inset: -\.625rem 0; min-width: 44px; \}/);
        // On touch the company's area runs down from its line and the title's stops at its own.
        const coarse = popupCss.slice(popupCss.indexOf('@media (pointer: coarse) {\n    #job-match-panel [data-testid=\'ranked-job-matches\']'));
        expect(coarse).toMatch(/\.job-match-company \{ line-height: 1\.5rem; \}\s*#job-match-panel \.job-match-company::after \{ inset: 0 0 -1\.25rem; \}/);
    });

    it('lays a match out as one row, with three or more priorities on a line of their own', () => {
        expect(popupCss).toMatch(/@container job-match \(min-width: 42rem\)\s*\{\s*\.job-match-card, \.job-match-columns\s*\{[^}]*"main figures action" "extras extras extras"/);
        expect(popupCss).toMatch(/@container job-match \(min-width: 52rem\)\s*\{\s*\.job-match-card:not\(:has\(\.job-match-chip:nth-child\(3\)\)\),[^{]*\{[^}]*grid-template-columns:\s*42% [^}]*"main extras figures action"/);
        expect(popupCss).toMatch(/@container job-match \(max-width: 19rem\)\s*\{\s*\.job-match-card\s*\{[^}]*"extras action"/);
    });

    it('hides the header refresh only while a notice has its own, and never under focus', () => {
        expect(popupCss).toMatch(/section:has\(\.job-match-stale-refresh, \.job-match-error-retry\):not\(:has\(\[data-recheck='failed'\], \[data-recheck='limited'\]\)\) > \.card-header \[data-testid='job-match-refresh'\]:not\(:focus\)\s*\{\s*visibility:\s*hidden/);
    });

    it('leaves the docked or drawer chat\'s sign-in to the page, outranking the link-button centring rule', () => {
        expect(popupCss).toMatch(/\.assistant-panel:is\(\.assistant-panel--docked, \.assistant-panel--drawer\) #job-search-chat \[data-testid='signed-out-introduction'\] > :is\(p:first-child, a\) \{\s*display:\s*none/);
    });

    it('draws no box around the match panel on a phone', () => {
        expect(popupCss).toMatch(/#job-match-panel > \.card \{ border: 0; background: transparent !important; \}/);
    });

    it('uses one link blue in the match panel and assistant replies, with no cyan or sky blue', () => {
        expect(popupCss).not.toMatch(/#0dcaf0|#6edff6|#67e8f9|#a5f3fc/i);
        expect(rule('#job-match-panel .job-match-name')).toMatch(/color:\s*#93c5fd/);
        expect(rule('#job-match-panel .btn-outline-primary')).toMatch(/--bs-btn-color:\s*#93c5fd/);
        expect(rule('[data-testid="job-match-panel"] .correction-action.btn-link')).toMatch(/--bs-btn-color:\s*#93c5fd/);
        expect(rule('.chat-bubble-assistant a')).toMatch(/color:\s*#93c5fd/);
        expect(rule('.chat-bubble-assistant .btn-link')).toMatch(/color:\s*#93c5fd/);
        expect(rule('.chat-bubble-assistant .correction-action.btn-link')).toMatch(/--bs-btn-color:\s*#93c5fd/);
    });

    it('draws no box around the focused Conversation heading', () => {
        expect(popupCss).toMatch(/\.assistant-panel #job-search-chat-title:focus,\s*\.assistant-panel #job-search-chat-title:focus-visible\s*\{\s*outline:\s*none;/);
    });

    it('gives the sheet\'s Menu button its own width, and shows only the Menu icons below 360px', () => {
        expect(popupCss).toMatch(/@media \(max-width:\s*359\.98px\)\s*\{\s*\.assistant-panel--sheet \.assistant-panel-controls \.assistant-panel-menu\s*\{[^}]*width:\s*44px[^}]*\}\s*\.assistant-menu-label\s*\{\s*display:\s*none/);
        expect(popupCss).toMatch(/\.assistant-panel--sheet \.assistant-panel-controls \.assistant-panel-menu\s*\{[^}]*width:\s*auto/);
        expect(popupCss).toMatch(/\.app-nav-toggle\s*\{\s*justify-content:\s*center;\s*width:\s*44px[^}]*\}\s*\.app-nav-toggle-label\s*\{\s*display:\s*none/);
    });
});

describe('company view header and score card (issue #619a)', () => {
    const popupCss = fs.readFileSync(path.join(__dirname, 'popup.css'), 'utf8');
    const rule = (selector: string) => {
        const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return popupCss.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`))?.[1];
    };

    it('draws the company tile, on rankings rows and the company view, in the one tile palette', () => {
        // The edge is the stronger in-palette one, so the tile reads on a row and on the view.
        expect(rule('.organization-tile')).toMatch(
            /border: 1px solid color-mix\(in srgb, var\(--bs-primary\) 45%, transparent\);[\s\S]*background: #142235;\s*color: #93c5fd;/);
    });

    it('lets the company view\'s chips wrap, outside the rows\' folding container', () => {
        expect(rule('.crank-chips--wrap')).toMatch(/container: none;\s*flex-wrap: wrap;/);
    });

    it('gives Back to results the Assistant entry\'s style', () => {
        const pill = popupCss.match(/\n\.assistant-launcher,\n\.assistant-restore \{([^}]*)\}/)?.[1] ?? '';
        const back = rule('.company-view-back') ?? '';
        for (const declaration of ['min-height: 44px', 'padding: .5rem 1rem', 'border: 1px solid var(--bs-border-color)',
            'border-radius: .75rem', 'background: var(--bs-secondary-bg)', 'font-size: .9375rem', 'font-weight: 500']) {
            expect(pill).toContain(declaration);
            expect(back).toContain(declaration);
        }
    });
});

describe('company view visual review fixes (issue #619a)', () => {
    const popupCss = fs.readFileSync(path.join(__dirname, 'popup.css'), 'utf8');

    it('gives the header controls a 3:1 edge and one amber focus ring', () => {
        expect(popupCss).toMatch(/\.company-view \.company-view-back,\s*\.company-view \.company-view-header \.assistant-launcher \{\s*border-color: #64748b;/);
        expect(popupCss).toMatch(/\.company-view-back:focus-visible,\s*\.company-view \.company-view-details a:focus-visible,\s*\.company-view \.card-body \.btn:focus-visible \{\s*outline: 3px solid var\(--bs-warning\);/);
    });

    it('gives "Field evidence" a 44px target that adds no height to its line', () => {
        const rule = popupCss.match(/\.popup-details \.card-body \.company-view-note-link \{[^}]*\}/)![0];
        expect(rule).toContain('margin-block: calc(.75em - 22px);');
        expect(rule).not.toContain('min-height');
        expect(popupCss).toMatch(/\.company-view-note-link:focus-visible::after \{[^}]*inset: calc\(17px - \.75em\) -5px;[^}]*border: 3px solid var\(--bs-warning\);/);
        expect(popupCss).toMatch(/\.popup-details \.card-body button,\s*\.popup-details \.card-body \.btn \{\s*min-height: 44px;/);
    });

    it('reserves the loading score card a row for each rated dimension', () => {
        expect(popupCss).toMatch(/\.company-view-skeleton \.popup-details-scores \{[^}]*min-height: calc\(11\.725rem \+ \(var\(--company-dimensions, 1\) - 1\) \* 1\.3875rem\);/);
    });

    it('keeps the loading card of a company with no list row as short as an unranked one', () => {
        expect(popupCss).toMatch(/\.company-view-skeleton--unranked \.popup-details-scores \{\s*min-height: 4\.75rem;/);
    });

    it('puts the controls above the name between a phone and a wide view, and narrows the score column beside a docked assistant', () => {
        expect(popupCss).toMatch(/@container company-view \(max-width: 36rem\) \{\s*\.company-view:not\(\.company-view--compact\) \.company-view-identity \{\s*order: 1;\s*flex-basis: 100%;/);
        expect(popupCss).toMatch(/@container company-view \(min-width: 43rem\) and \(max-width: 45\.99rem\) \{[^}]*grid-template-columns: minmax\(0, 1fr\) 16rem;/);
    });

    it('lines the fact values up whatever their labels do, and leaves score rows unlit', () => {
        expect(popupCss).toMatch(/\.company-view-cells > div \{[^}]*grid-template-rows: subgrid;/);
        expect(popupCss).toMatch(/\.popup-details-scores \.table tbody tr:hover td \{\s*background-color: transparent !important;/);
    });
});

describe('company view lower half (issue #619b)', () => {
    const popupCss = fs.readFileSync(path.join(__dirname, 'popup.css'), 'utf8');
    const section = popupCss.slice(popupCss.indexOf('/* issue #486 company view */'), popupCss.indexOf('/* end issue #486 company view */'));
    const wide = section.slice(section.indexOf('@container company-view (min-width: 46rem) {\n    .company-view .evidence-record'));

    it('shares one set of columns between the fact rows, with a fallback without subgrid', () => {
        expect(wide).toMatch(/\.evidence-table \{\s*display: grid;\s*grid-template-columns: minmax\(13rem, 1fr\) fit-content/);
        expect(wide).toMatch(/\.evidence-fact-row \{\s*display: grid;\s*grid-template-columns: minmax\(13rem, 1fr\)[^;]*;\s*grid-template-columns: subgrid;/);
        expect(wide).toMatch(/\.evidence-record \{\s*grid-template-columns: none;\s*grid-auto-flow: column;/);
    });

    it('labels sit above their values in the style of the fact cells', () => {
        expect(popupCss).toMatch(/\.company-view-cells dt,\s*\.company-view \.evidence-record dt,\s*\.company-view \.evidence-fact dt \{/);
        expect(popupCss).toMatch(/\.evidence-record dt,\s*\.evidence-fact dt \{[^}]*font-size: \.75rem;\s*font-weight: 600;/);
    });

    it('keeps the source link a 44px target and opens the history under the whole row', () => {
        expect(popupCss).toMatch(/\.evidence-source a \{[^}]*min-height: 44px;/);
        expect(popupCss).toMatch(/\.evidence-history-toggle \{[^}]*min-height: 44px;/);
        expect(popupCss).toMatch(/\.evidence-history:not\(\[hidden\]\) \{[^}]*flex: 1 0 100%;/);
        expect(popupCss).toMatch(/\.evidence-history dd \{[^}]*white-space: nowrap;/);
    });

    it('rings the row\'s links and "Check history" in the same amber', () => {
        expect(popupCss).toMatch(
            /\.evidence-meta a:focus-visible,\s*\.evidence-history-toggle:focus-visible \{\s*outline: 3px solid var\(--bs-warning\);/);
    });

    it('places Fit beside the score card only where subgrid exists', () => {
        const guarded = section.slice(section.indexOf('@supports (grid-template-rows: subgrid)'));
        expect(guarded).toMatch(/grid-template-areas: "meta meta" "main score" "fit score" "rows rows" "jobs jobs";/);
        expect(section.slice(0, section.indexOf('@supports (grid-template-rows: subgrid)')))
            .not.toContain('"fit score"');
    });

    it('gives Fit and Open jobs the whole width under the score card', () => {
        expect(section).toMatch(/\.popup-details-sections \{\s*grid-column: 1 \/ -1;/);
    });

    it('keeps a long web address to one line and an outline button edged when hovered', () => {
        expect(section).toMatch(/\.company-view-detail--url a \{[^}]*text-overflow: ellipsis;/);
        expect(popupCss).toMatch(/\.company-view \.company-view-header \.assistant-launcher:hover \{\s*border-color: var\(--bs-primary\);/);
    });
});
