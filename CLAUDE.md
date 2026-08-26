# CLAUDE.md · Magtyne Idea Engine

This file gives future Claude sessions the context to work on this project without having to rediscover conventions.

## What this is

A single-file HTML application called the **Magtyne Idea Engine** — the operating system for Magtyne (a brand + marketing agency run by Jessica Magelssen and Addison Thein). It runs entirely in the browser with optional Supabase sync for team collaboration.

Primary file: `magtyne-idea-engine.html` (~1.3 MB, everything inline — HTML + CSS + JS).

Not a build system. No bundler, no framework. Vanilla JS in one giant `<script>` block. Ship it by dragging the folder to Netlify.

## File map

```
_magtyne-starter-kit/
├── magtyne-idea-engine.html    ← the whole engine
├── CLAUDE.md                    ← this file
├── SUPABASE-SETUP.md            ← team-onboarding docs for cloud sync
├── NETLIFY-DEPLOY.md            ← deploy guide
├── supabase-migration.sql       ← run once in Supabase SQL editor
└── netlify.toml                 ← redirects + security headers
```

The engine also has a scratchpad at `outputs/magtyne-idea-engine.html` used for iteration. Always copy the final version to the workspace folder so the user sees changes.

## Magtyne brand voice · non-negotiable rules

Every string that ships to a user must follow these:

- **Lowercase** headlines and buttons ("+ add color", not "+ Add Color")
- **No em-dashes anywhere in user-facing copy.** Use `·` (middot) as a separator instead
- **No en-dashes either.** Same rule.
- **No smart quotes** in copy — use straight `"` and `'`
- **No banned corporate jargon.** The engine has a live blacklist manager, but the seed list bans: synergy, leverage, circle back, low-hanging fruit, move the needle, best-in-class, world-class, cutting-edge, transformative, seamless, game-changer, thought leader, paradigm shift, boil the ocean, and more. When writing new copy, check yourself against these.
- Em-dashes and en-dashes are OK inside regex character classes, blacklist seed data, and the rewriter's substitution logic — those are functional code that has to contain the character to hunt for it. Never in user-facing text.

**Magtyne gradient** — always single-hue washes or the magenta-to-tangerine warmth. The multi-hue rainbow `--spectrum` gradient is RETIRED. Use `linear-gradient(135deg, var(--pop), var(--tangerine))` or `linear-gradient(135deg, var(--pop), var(--magenta))`.

Primary brand colors (defined as CSS vars): `--pop` (magenta #DB1374), `--tangerine` (#F79020), `--seafoam`, `--horizon`, `--aqua`, `--magenta`, `--ink`.

Font: `Amenti` (a serif display face) for headlines and stat numbers. Body uses the default system stack.

## Data model

Everything is one giant `state` object saved to `localStorage` under `magtyne-idea-engine-v2` and synced to Supabase when configured.

Key slices (all arrays unless noted):

```
state.ideas               — the core idea list (has categories, tags, assignees, status, priority, time, customerProject, subtasks, attachments, research, comments, placements)
state.goals               — top-level business goals
state.templates           — reusable idea templates (with usageCount, lastUsedAt, starred)
state.customers           — client roster (with contacts, contracts, invoices, proposals, brandColors, brandFonts, brandVoice, brandStyle, brandLogos, brandTaglines, brandUploads)
state.prospects           — sales pipeline
state.offerings           — services + pricing
state.systems             — internal tools + logins
state.library             — resource library (books, courses, podcasts) with recommendedBy + notes
state.testimonials        — customer quotes
state.credibility         — stat facts
state.caseStudies         — long-form wins (with customerId link, placements)
state.swipeFile           — inspiration copy with rich facet taxonomy (with placements)
state.workflows           — automation definitions
state.workflowLog         — automation run history
state.notifications       — bell menu
state.customCategories    — user-added categories
state.socialPosts         — social studio posts (with outline blocks, placements)
state.socialUI            — view mode + filters for social studio
state.captureEntity       — { kind, id, label } for scoping smart capture to magtyne / customer / prospect
state.customPlacements    — user-added "used on" placements
state.blacklist           — { words: [...], version, lastUpdated } for the voice checker
state.team                — { members, ooo, events, ui } for team calendar
state.bills               — recurring outgoing subscription costs
state.brand               — global brand settings (rarely used, most brand data is per-customer)
state.context             — free-text background note
state.currentUser         — display name for @mentions
state.currentUserId       — auth user ID when Supabase is on
```

## Boot sequence

The engine wraps init in a try/catch that shows a recovery panel with 3 rotating backup snapshots if anything crashes. Recent snapshots are always retrievable even if the current state is broken.

Order of operations at startup:
1. Load state from localStorage
2. Normalize (add missing fields to old records)
3. Seed sample data if collections are empty (all marked `_isSample: true` so users know what to delete)
4. `refreshAll()` renders the current view
5. `initRewriteFloat()` wires the floating on-brand rewrite button
6. Cloud sync boots when supabase-js loads
7. Auto-cleanup sweep runs once per day (silent)

## Views (navigation)

Left sidebar navigation. Each view is dispatched in `renderView()` based on `currentView`:

- dashboard · main magtyne command deck
- just-added · reverse-chron ideas
- suggestions · tag suggestion review
- inbox · capture inbox
- capture · smart capture (entity-scoped router)
- ideas / cards / list / kanban · idea views
- categories / tags / people · filters
- customers · CRM list + per-customer profile
- offerings · services + pricing
- prospects · sales pipeline
- systems · tool inventory
- library · resource library
- testimonials · credibility library (case studies + testimonials + facts)
- workflows · automations
- workload · team workload visualizer
- templates · idea templates
- billing-center · money in (invoices/contracts) + money out (bills)
- swipe · brand copy swipe file
- social · social studio (kanban + gallery + table + calendar)
- blacklist · banned word manager
- team · team calendar (world clock + roster + OOO + month cal)

## Key patterns

**Rendering.** Each view is a function `renderXView(c)` where `c` is the mount element. Uses template literals with inline `onclick=` handlers. All handler functions are defined at the top-level of the script so they're globally accessible from HTML attributes.

**No IIFE wrapper on main logic.** Only the emergency-recovery bootstrap at the top (line ~7635) is IIFE-wrapped. Everything else lives at script global scope so `onclick="myFunction()"` works.

**save() is called after every mutation.** It writes to localStorage and (if configured) pushes to Supabase. Do not debounce — the pattern is consistent throughout.

**Escape helper.** `escape(str)` HTML-escapes `& < > " '` for insertion into template literals. Always use it on user-supplied strings.

**Category pills are clickable.** Every category pill everywhere has `cursor: pointer` + `onclick="event.stopPropagation();switchView('cat-<id>')"` to jump to that category's filtered view.

**Modals.** Overlay pattern: create a div with class `modal-overlay`, append to body, click outside to close. See `openSocialEditor`, `showWelcomeModal`, `openRewriteFor`, `openBrandScanReview` for examples. Never use `alert()`, `confirm()`, or `prompt()` for anything user-facing after this point — always in-app modals. (There are still ~44 legacy `prompt()` calls that need replacing over time.)

**Sample data.** Every collection has a `seedSampleXIfEmpty()` helper that only fires when the collection is empty. Every seeded item has `_isSample: true` so the UI can show a "sample" badge and the user knows what to delete.

**Placements ("used on").** Reusable widget on swipe file, case studies, social posts. Uses `usedOnBadge(kind, id, placements)` to render the anchor + `toggleUsedOnPopover(btn)` to open the picker. Custom placements persist in `state.customPlacements`.

**On-brand rewrite.** Global floating button attaches to any focused textarea/input with >20 chars. Opens a preview modal with before/after diff + change log. Reads live from the blacklist manager. See `rewriteOnBrand(text, opts)`.

**Smart capture routing.** `analyzeCaptureRouting(text)` returns an array of destination hits with confidence scores. `commitRoutedCapture()` writes to the picked destinations. Entity picker at the top (`state.captureEntity`) scopes everything — cross-entity routes get filtered out and the picked entity's brand zones get boosted.

## Recent big-ticket features (for context)

- Social studio · kanban board + gallery + table + calendar for post pipeline
- Blacklist manager with upload/download/CRUD
- On-brand rewrite button (floating, universal)
- "Used on" placement tracker
- Team calendar with world clocks, OOO, contact cards
- Bill management center (money in + money out)
- SOW/MSA contract types with parent-child linking
- Smart capture entity scoping (magtyne / customer / prospect)
- Brand-guide auto-scan + review modal (colors, fonts, voice, style, taglines, logos)
- Case studies ↔ customer bridge
- Resource library cards with fill-meter + "have vs missing" split
- Template usage tracking + starring + list view
- Credibility library Magtyne brand pass

## Editing conventions

1. Read before you edit if the file has been modified. `Edit` tool will fail if `old_string` isn't unique.
2. Verify with `node --check /tmp/eng.js` after big changes (extract the main script from `<script>` tags first).
3. Grep for existing helpers before adding new ones (e.g. `timeAgo`, `escape`, `fmtMoney`, `gid`, `avatar`, `nameColor`, `initials`, `deriveColorCodes` all exist).
4. Copy the final version from `outputs/` to the workspace folder so the user sees it.
5. Present with `mcp__cowork__present_files` when you want the user to open it.
6. Never use browser `prompt()`, `alert()`, or `confirm()` for user-facing flows — always in-app modals.

## Common pitfalls

- **Escaping apostrophes inside template literals** breaks if you use `\'` inside `${...}`. Rewrite the copy without an apostrophe or use `&apos;`.
- **Template literal backticks** inside `renderX` functions must be balanced. IIFE-inside-template-literal patterns are common; watch for stray backticks after `})()`.
- **em-dashes in copy** will fail the brand check. Use `·`.
- **Duplicate function names** across the file will silently replace one another — grep before adding.
- **The `state` object is mutated in place.** Don't reassign it (except in a full restore flow).

## What NOT to change

- The auto-backup rotating slot system (line ~7635, IIFE)
- The Supabase adapter layer — it's carefully constructed to fall back gracefully
- The IIFE recovery bootstrap
- Existing `state.X` field names (backward compat matters)

## Task tracking

Long-running project. Task list is maintained via TaskCreate / TaskUpdate. See task descriptions for context on completed and pending work.

Pending as of last session: campaign board (#20), swipe file lock-in + auto-tag facets (#31), Outlook email sync per customer (#10).
