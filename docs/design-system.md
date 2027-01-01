<!-- Copyright (c) 2024 Isaac Adams -->
<!-- Licensed under the MIT License. See LICENSE file in the project root for full license information. -->

# CRank design system (UI gate reference)

This page is what UI pull requests are checked against. It was started in #617
(rankings and navigation) as part of the design-board work in #454.

## Design boards

The approved boards live in the #454 gallery:
<https://github.com/norcalipa/crank/issues/454#issuecomment-5658485685>

| Board | What it fixes |
| --- | --- |
| `desktop-workspace.png` | Page header, controls row, company cards, score with bar, type scale, spacing rhythm |
| `mobile-results-sheet.png` | Stacked cards at phone width, the assistant sheet |
| `evidence-comparison-jobs.png` | Chip and score styles, evidence and comparison surfaces, job rows |
| `preference-recovery-correction.png` | Priorities, recovery and correction surfaces |

The boards use fictional data and a top navigation. CRank keeps its left rail
and its data semantics; copy the boards' **visual language** (card surfaces,
logo tile, chip style, score with bar, type scale, spacing), not their fixture
content. The boards' card height is a style reference only: the density budgets
below win.

## Density budgets

Measured in the real app (Django dev server, `ENV=dev`, SQLite, seeded with 43
organizations), never in a fixture shell.

| Surface | Budget |
| --- | --- |
| Company row, 1280px and 1440px wide | **58–64px** target, at most **96px** hard, every row the same height |
| Companies fully visible above the fold, 1440x900, signed out | at least **7** |
| Company card, 375px wide | about **118px**, at most **180px** hard, no horizontal overflow |
| First card, 375x812, signed out | top at or above about y=280, at least **3** cards fully visible |
| Horizontal overflow, any page, any width | none |
| Touch targets | at least 44px tall (form controls, pager links, buttons) |

Folding rule: a fact that is identical on every row never gets a column. Fold
it into the meta line or into a chip.

## Company view budgets (issue #619a)

Measured in the same seeded app, on "Tern Analytics", signed out unless stated
(`e2e/django/company-view.spec.ts`).

| Surface | Budget |
| --- | --- |
| View top, 375px and 320px | **72–80px**, clear of the phone top bar (at 1440 and 1280: at most 56px) |
| Company name (the view's heading) | 28px/700 at 1440, 1280 and 375; 24px/700 at 320; wraps, never cut |
| Initial tile | 56px from 46rem of view width, 48px below |
| Bottom of rank and score, 1440x900 and 1280x800 | at most **300px** |
| Bottom of rank, score and bar, 375x812 | at most **500px** |
| Bottom of rank, score and bar, 320x640 | at most **600px** |
| Bordered boxes around the score on phones | **1** (the view itself has no card at 767px and below) |
| Controls named "Sign in…" inside the view, signed out | exactly **1** |

## Company view components (issue #619a)

`static/js/company/CompanyView.tsx` and `CompanyDetails.tsx`. DOM order is
header, details and chips, score card, main column, evidence; from 43rem of
*view* width the score card takes a 16rem column on the right (20rem from
46rem), so it stays at the side beside a docked assistant. Up to 36rem the
header controls come first and the name has its own row; from there to 43rem
they move above the name only when the name does not fit beside them.

| Piece | Class | Notes |
| --- | --- | --- |
| Header | `.company-view-header` | Tile (`.organization-tile.company-view-tile`, decorative), heading, then `.company-view-controls` (Back to results, or Back to job matches, and the Assistant slot, one item that wraps as one). Up to 36rem of view width, and on phones, the controls are first by CSS `order`; the heading stays first in the DOM because it takes focus. On phones Back is only as wide as its text. A name longer than `ACTION_NAME_MAX` is a 1.25rem heading below 46rem of view width; a long joined name may break before an inner capital |
| Back to results | `.company-view-back` | The same style as the Assistant entry. Every outline button in the view has the same `#64748b` edge |
| Details row | `.company-view-details` | Funding round, office policy, website: a decorative icon, a hidden label, the value and, for the first two, an evidence badge as tall as a chip. An item without a value is not rendered. With a mouse the website is one line: a long address is cut with an ellipsis, its title holds the whole of it, and keyboard focus on a cut link, whatever its length, shows it whole under the details row, over what follows (`.company-view-url-full`). Beside the facts an address of up to 32 characters takes a line of its own rather than be cut. On touch screens and below a 768px window it is whole: an address over 32 characters is set at 12px on 14px lines, so two lines are as tall as one and nothing under them moves; a third line does move it. Stacks up to 31rem of view width; from there to 43rem it is a two-column grid with the website on its own row, so a badge arriving does not change how many items share a line |
| Chips | `.company-view-chips` > `.crank-chips--wrap` | `EvidenceChips wrap`: all chips, wrapping, never "+N"; then "Checked <date>". No vesting chip (vesting has its own cell). While the record loads, the list row's own chips are shown |
| Score card | `.popup-details-scores` | "Company score", "Rank N", `4.85 / 5`, the rankings bar, the preset, "Rated on N of M dimensions", per-dimension averages. Unranked: "Not ranked in this list", no figure and no bar |
| Fact cells | `.company-view-cells` | A `dl`: 12px/600 label above the value. Accelerated vesting, gives ratings and, for a non-profit only, type |
| Source notes | `.company-view-source-notes` | Under the fact cells, so they move neither the score card nor the actions: "RTO Policy: source says “…”" where the sourced value differs from the shown one, or "Source covers US only" where the words match but the source is partial. "Field evidence" in "(see Field evidence)" is a link-style button that scrolls to and focuses the evidence heading; its target is 44px tall without making the note taller |
| Signed out | `company-sign-in-cta` | One button, "Sign in to see your fit and open jobs". Fit, open jobs, their jump buttons and "suggest a value" are not rendered, and neither private endpoint is requested |
| Loading | `CompanyDetailsSkeleton`, `.company-view-bone` | Shaped like details, chips and score card, with the list row's chips and one bar per rated dimension, so the card and the main button stay put (within 4px for the tested companies at 1440 and 1280). At narrower widths they can still move when an unranked company is opened by a link (up to 52px), and when a company has no website, funding round or office policy (up to 60px). `.company-view-badge-placeholder` reserves 5.9rem while evidence loads, so a shorter badge lets what follows it move left |

A fact has one badge. A conflicting observation takes the place of "Verified",
"Stale" or "Profile data" there, as the short word "Conflicting" (screen readers
get the field's name and "Conflicting observation"), so it
stays visible when the capped pending list leaves it out. Above "Data Freshness &
Sources" a pending suggestion is not badged on its fact: the "Pending review"
chip says it once.
A source note may repeat a shown value only when the source says the same words
but does not certify the profile value.

## Company view lower half (issue #619b)

Below the header and actions come Fit, Open jobs (`.popup-details-sections`)
and "Data Freshness & Sources". From 43rem of view width the head of Fit
(`.company-fit-head`: heading, figures, legend) stands beside the score card;
its groups (`.company-fit-groups`, two columns from 46rem) and Open jobs take
the whole width under both. This needs CSS subgrid: before Chrome 117 and
Safari 16, Fit and Open jobs take the whole width under the score card.

Every label in the evidence section is a 12px/600 `dt` above its value, in the
secondary colour; nothing is right-aligned.

| Piece | Class | Notes |
| --- | --- | --- |
| Record facts | `dl.evidence-record` | Fact coverage (a zero count is left out), record last edited, added to catalog, observed source (with "Last observed" and whether it was accepted as evidence). From 46rem of view width one row of cells; below, as many 9.5rem columns as fit, the observed source on its own line. The crawler's extraction version and status words are not shown |
| Verified or stale fact | `.evidence-fact-row` | Label and value with badge, and a scope only when it limits the fact; the source link; "Verified <date>"; "Check history"; "Suggest a correction" when signed in. From 46rem of view width signed out, and from 53rem signed in, one row, the rows of `.evidence-table` sharing its columns (without subgrid each row sizes its own). From 25rem up to there the correction link ends the value's line and what backs the value is the line below; Tab reaches that link after "Check history". Below 25rem, stacked |
| Check history | `button.evidence-history-toggle` and `dl.evidence-history` | A disclosure (`aria-expanded`, `aria-controls`). Its panel holds observed, covers (company-wide facts), re-check window, last checked, last successful fetch, last changed and last verified, and opens under the whole row, so nothing beside the button moves |
| Facts without evidence | `.evidence-unknown-row` | One row, "Not yet verified", naming each fact. When signed in, one "Suggest a value" button stands beside it (under it below 25rem), outside the row. The names are 14px and none is split. Beside the row the button narrows it, so in views under 56rem signed in the names can take one line more than signed out. No badge: the label says it |
| Pending review | `.evidence-pending-item` | The observed words first, then date, source and "Not yet reviewed". Text only, so no 44px lines |
| Your pending suggestions | `.evidence-row` | The same label-above-value rows |
| Loading | `.evidence-skeleton` | From 46rem of view width each row is one line, like a loaded row |

A web address breaks after a dot before it breaks inside a word
(`BreakableHost`), an observed source of up to 24 characters is not broken at
all, and one with a part over 40 characters may break inside it rather than run
past the view. No date is broken. The source link's accessible name is the whole
address. The row's source link,
"Check history" and the correction link all take the 3px amber focus ring.

Density budgets (`e2e/company-view-evidence.spec.ts`, in this host's font and a
wider fallback one, with every fact unknown,
verified, stale, conflicting, pending, country-scoped and with a long source
address):

| Surface, at 1440 and 1280 unless stated | Budget |
| --- | --- |
| A verified fact | one row, at most **84px** (60px for a one-word value and one badge), also with a conflict on "Series G or Later" at 1280 |
| All the unknown facts together | one row, at most **84px**, as tall signed in as out (assistant closed; docked beside the view, the signed-in row can reach about 108px) |
| A pending row with a sentence, at 1440 | at most **72px** |
| The section, seven verified facts | at most **770px** (about 1560px before) |
| The section, two verified facts and five unknown | at most **620px** |
| The section, no evidence | at most **400px** |
| A verified fact at 375px | at most **190px** |
| Links and buttons in the section | at least **44px** when hit-tested, at every width |

A long value, a long source address or a limit on what the fact covers adds
lines, so such a row can be taller than these; nothing is cut and nothing runs
sideways.

## Shared row and chip components

Rankings rows are `ol.organization-list > li > article.organization-row`
(`static/js/OrganizationList.tsx`, `static/css/popup.css`). One layout serves
every width; the grid restacks on the width of `.organization-results` (a
container query), not on the viewport, so a docked assistant narrows it
correctly.

| Piece | Class | Notes |
| --- | --- | --- |
| Row | `.organization-row` | `role="button"`, `tabindex="0"`, `aria-label="View company: <name>"`, `aria-describedby` points at a visually hidden summary that begins "Rank N." |
| Rank | `.organization-rank` | Decorative; the rank is spoken through the summary and the ordered list |
| Logo tile | `.organization-tile` | The company's first letter (no logo is stored): `#142235` fill, a 45% `--bs-primary` border, `#93c5fd` letter; the company view reuses it |
| Name | `.organization-name` | One line on wide rows (a fixed row height), clamped to 2 lines on a phone card; full name in `title` |
| Meta line | `.organization-meta` | Funding round, office policy; "Rated on N of M" only when that row differs from the coverage most rows share, which is said once on the count line ("· most rated on N of M") |
| Evidence cell | `.organization-evidence` | Chips, then `.organization-checked` ("Checked Nov 20, 2026"; a never-checked company has no caption, its chip says "? Never checked") |
| Evidence chips | `.crank-chips` > `.crank-chip--verified \| stale \| unknown \| pending \| vesting \| more` | From `static/js/evidence/EvidenceChips.tsx`; never wrap and are never cut: a container query folds the 3rd and later chips into a `+N` chip (title names them). The vesting chip reads `◷ Vests < 1 yr`, with the full sentence in `title` |
| List header | `.organization-list-header` | "Company · Evidence · Score", 11px uppercase, on the row grid from 34rem of container width |
| Score | `.organization-score` | `4.30 / 5` with `.organization-score-bar` |
| Action | `.organization-cta` | "View company", quiet (transparent, `#93c5fd`) until the row is hovered or focused, then filled `#60a5fa`; the whole row opens the company |

Chip rules: every chip is a marker plus a word (`✓ 2 verified`, `! 1 stale`,
`? 5 unknown`), so status is never colour alone. When nothing is verified or
stale the row shows one muted chip instead of zero counts: `? Never checked` if the
company was never re-checked (and then no "Checked" caption), otherwise
`? Not yet verified`. Chips are filled tint pills with no border (`color-mix(currentColor 16%)`).
`✓` only ever means verified: the first-vesting chip is neutral with a `◷`
marker. Chip colours reuse the evidence palette (`EvidenceBadge`) and meet 4.5:1
on the row surface.

Palette: dark theme is one blue on navy. `--bs-body-bg #0c1620`, `--bs-tertiary-bg
#132131` (cards, rows, with a `#24364b` row border via `--crank-row-border`), `--bs-secondary-bg #142235`, `--bs-border-color #1f2d3d`,
`--bs-primary #60a5fa` (dark `#0b1220` text on it), links `#93c5fd`. The score bar
is flat `#94a3b8`. Do not add other blues.
Contrast on the `#132131` row surface, measured on the rendered rankings (round 3,
every text style, 58 at 1440px): lowest 6.23:1 (pending-review chip `#c4b5fd`),
then 7.36:1 and up for the other chips, captions and the rank; all above 4.5:1.

Headings: every page H1 is 1.75rem/700 (Rankings, Help, Privacy, company, Job Search);
`.readable-page-container` h2 is 1.375rem/600 and h3 1.125rem/600, so the H1 is always the
largest. On a company page the H1 is visually hidden, the company name takes its place
(28px/700) and the Assistant pill sits in `.company-view-header` (no empty strip); Job Search uses `.page-title-row` (h1 + slot).
The panel title reads "Assistant"; the phone sheet hides its x while "Back to results" shows (see Job Search and the phone assistant sheet).

The Assistant entry never floats over content: wide screens put it in the page's
title row (`[data-assistant-slot="title"]`), phones in the top bar beside Menu
(`[data-assistant-slot="topbar"]`). A page with neither slot gets a 44px
icon-only circle named "Assistant" and reserves matching bottom padding.

Toolbar: one control row (search, "Sort by" preset select, the vesting filter as
a toggle chip), then one line holding the result count and the compact pager
(both pagers right-aligned); a label-loading or error message takes its own full-width line after
them, so the pager never moves. "Page N of M" is not shown whenever a pager is visible (the pager names the page). Below 576px the top pager is
hidden, the subtitle is hidden, the count is two reserved lines and never overflows the toolbar or overlaps itself: the count words are the first line (they wrap if the text is large, and the reserved line follows them), and the second line is always there and holds whichever ONE of "most rated on N of M" (`.organization-common-coverage`), the loading words or the "Updated" mark is showing, so the labels' arrival or the mark's moves nothing and the lines stack instead of colliding at any text size or text spacing. The loading words or the "Updated" mark take the place of "most rated on" while they show, and a count of 100 or more drops it altogether (`.organization-results-count--long`); "N of M" (`.organization-common-coverage-value`) is never split or cut. The cost is one 1.5em line before the first card, and three whole cards still sit above the fold at 375x812 and 360x740 (`e2e/rankings-toolbar.spec.ts`, which measures text extents with Range rects in Chromium and Firefox at 320 to 575px, at default text, 125% root text and WCAG 1.4.12 spacing, with 43 and 120 companies, loading and loaded); the vesting toggle reads "Vests < 1 yr" (the full words are hidden below 576px, so the accessible name is always the visible text), the preset select shows a short label ("Culture-focused", not "... Algorithm"), "Sort by" is visually hidden (still the select's name) and shares a line
with the vesting toggle, and "Suggest a company" moves under the list. "How ranking works" is a small inline
disclosure link beside the subtitle (`.how-ranking-works--inline`), never a
full-width bar.

Every changed dynamic component implements and tests four states: populated
default, shape-matched loading skeleton (`.choices-skeleton` inside the meta
line while labels load), an explanatory empty state with one action
("Clear search and filters"), and inline error feedback (the label error with
"Retry labels").

## Navigation

Signed out, the rail and the mobile menu each show exactly one entry in the
footer: **Sign in** (`/accounts/login/`). Google sign-in is offered on the login
page itself. Signed-in behaviour (Admin, account label, Logout) is unchanged.

## Job Search and the phone assistant sheet (issue #619)

Measured like the budgets above, signed in with job and company matches.

| Surface | Budget |
| --- | --- |
| Job Search title | "Job Search", one line, 28px/700 at 1440, 1280, 375 and 320 |
| First job title's text, 375x812, sheet closed | top at or above y=580 |
| Match rows and matches in view, 1440x900 | With four saved priorities, stale facts included: rows at most **88px** and at least **5** matches visible at 1440x900 with the assistant closed, and at least **3** visible as the page loads. A title or company name long enough to wrap adds its own lines; nothing is cut (`e2e/django/job-search.spec.ts`) |
| Match panel's left edge | the title's left edge, within 1px (assistant closed) |
| "Remote" on a remote job or company card, requirement chips aside | printed once |
| Top of the conversation, sheet open at 375px | at or above y=185 without "Back to results", y=229 with it (over the rankings) |
| Room right of the Assistant pill at 320px | at least 12px |

| Component | Rule |
| --- | --- |
| Match row (`.job-match-card`) | One compact bordered row per job or company (`#132131`, `#24364b` border): the title or company name, a details line (a job's leads with its company), requirement chips, figures, then a 44px icon button for "Suggest a correction" (named and with a tooltip). It restacks on the panel's width (container `job-match`): one or two chips sit in an aligned column from 52rem, three or more take their own line, and from 42rem the figure labels are printed once above each list (each row keeps them for screen readers). A job title that opens a new tab carries a ↗. The match panel fills the page's column, with no width cap |
| Requirement chips | The decided value where it speaks for itself ("Salary $185,000+", "Remote", "Series D"; a salary carries only the currency its listing states, and no symbol when it states none; a place is spelled as the listing writes it), with the priority's name in the accessible name. A row with chips prints no reason badges. A company row leaves out an unanswered priority it is never checked for (the line above the list names them) |
| Priority chips on Job Search | The value alone where it speaks for itself, the name kept for screen readers and in the tooltip. From 768px title, chips and buttons wrap as one flow; below 576px the chips are one line that scrolls sideways, and wrap while "+N more" is open or there are no matches. A long value wraps inside its chip |
| Figures with nothing saved | No "Requirement coverage" and no "Priorities met" |
| Row link targets | The hit area is a layer over the link, not padding. On touch every row link has 44px; with a mouse a job row's title and company areas meet between the two lines (32px and more) |
| Shared figures | A figure that is identical on every row of a list of two or more is said once beside that list's heading (`Every listing: …`, `Every company: …`), compared on the stored value, not the rounded text. A figure that differs on any row stays on all of them |
| "Remote" | Said once outside the chips (`placeLine`); a match reason that repeats a word on the place or details line is left out (`unrepeatedReasons`) |
| Company names | Open CRank's company page (`/?company=<id>`), as on the rankings, on job and company rows. The company's own site is a separate "Website" link (`safeHttpUrl`). Job titles open the posting |
| Header | Wide: priorities title, chips and buttons share a line, and so do the timestamp and "What these labels mean". Below 576px the subtitle is hidden (Help says messages are saved to the account and private), Reset priorities moves into the editor, and the match panel draws no box of its own |
| One action | Signed out, the page's own sign-in button is the only one (the match panel and the docked assistant add none). With no matches, "Edit your priorities" is the button and the assistant is a link |
| Refresh | While a notice has its own refresh button, the header's is hidden unless it holds focus. After a failed or refused re-check it shows, as it is then the only control that reads the lists again |
| "What these labels mean" open | The definitions lie over the list. Escape closes them and puts focus on the link; focus or a press elsewhere closes them, except focus landing in the assistant (the chat takes it after a reply). With the drawer open, one Escape closes the definitions and the next the assistant |
| Reset from the editor (phones) | "Keep priorities", or a failed reset, returns to the editor with its draft |
| Link colour | Links, link buttons and secondary outline buttons in the match panel and assistant replies are `#93c5fd` (hover `#bfdbfe`). No cyan or sky blue |
| Sheet exit | "Back to results" (or "Back to <Company>") only when the rankings are behind the sheet, on one row with Menu; on Job Search the sheet's close button reads "Job matches"; on Help and Privacy it is Close |
| Back from a company | A company page loaded from `/chat/` says "Back to job matches" and returns there, also after a reload or a move to another company; in a new tab it opens `/chat/#job-matches`. Opened any other way it says "Back to results". On a phone, that address and a back/forward load of a tab that had closed the assistant leave it closed |
| Sheet Menu (`.assistant-panel-menu`) | Every phone sheet has a 44px Menu button. It closes the sheet, then opens the navigation drawer with focus inside it; closing the drawer returns focus to the Assistant pill and nothing stays inert |
| Below 360px | Menu, in the top bar and in the sheet, shows its icon alone and keeps its accessible name |
| "Conversation" heading | Takes focus, draws no box |
| Naming | The page is "Job Search", the panel is "Assistant". No reader-visible "Job Search Assistant" or "CRank assistant" |

## Pages every UI PR must screenshot

Render the real app from the PR head and from `origin/main` (a temporary second
worktree), signed out and signed in where the page differs, and compare:

1. Company Rankings at 1440x900, 1280x800 and 375x812, signed out and signed in
2. Rankings states: loading (stall the label APIs), empty search, error (fail
   the label APIs), at 1440 and 375
3. Company view (open a row) at 1440 and 375
4. Job Search (`/chat/`) at 1440 and 375
5. Help (`/help/`) at 1440 and 375
6. The mobile navigation menu, signed out and signed in

Save the images, the harness script and a `measurements.json` (every company row
height, count of rows fully above the fold, horizontal overflow, nav entries
signed out) with the PR evidence.

## Accessibility floor

Keyboard operation with a visible focus ring (`3px solid var(--bs-warning)`),
programmatic labels, a semantic ordered list with rank announced, text contrast
of at least 4.5:1, `prefers-reduced-motion` honoured for every transition and
animation, and non-colour status cues.
