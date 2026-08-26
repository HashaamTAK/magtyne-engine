# CLAUDE.md · Magtyne Idea Engine (live app)

Context for future sessions working on this project.

## What this is

The **Magtyne Idea Engine** · the operating system for Magtyne (a brand + marketing agency run by Jessica
Magelssen and Addison Thein). A single-file vanilla-JS app (`public/index.html`, ~1.3 MB, HTML + CSS + JS
inline) that is now a live multi-user app: Supabase (Postgres + Auth + Realtime + one Edge Function) behind
it, hosted on Magtyne's Vercel team. **The visual design is frozen · never change layout, colors, copy or
components unless the user asks.**

No bundler, no framework. `public/` is the site.

## File map

```
public/index.html            ← the engine (views, state, save(), all handlers at global scope)
public/js/config.js          ← supabase url + publishable key
public/js/sync-diff.js       ← pure diff/apply engine (node-testable, UMD)
public/js/cloud.js           ← window.MagtyneCloud · auth gate, pull, delta push, realtime, team api
public/growth-tracker.html   ← /growth-tracker (standalone, no auth)
public/style-guide.html      ← /style-guide (standalone)
supabase/migrations/*.sql    ← schema · applied via the supabase mcp `apply_migration`
supabase/functions/team-invite/index.ts ← edge function (service role) · invites + owner bootstrap
scripts/publish-bundle.js    ← uploads public/ into supabase `site_files` (deploy path a)
deploy/                      ← tiny vercel build source that assembles the bundle
tests/sync-diff.test.js      ← `node --test tests/sync-diff.test.js`
tests/e2e.js                 ← two-browser playwright realtime test against a url
docs/superpowers/specs, plans ← design spec + implementation plan
DEPLOY.md, README.md
```

Infra: Supabase project `magtyne-engine` (ref `xwgjmplamqymfrddhrrd`, org "magtyne-rgb's Org"), Vercel team
"Jess' projects" (`team_F4CXoPLXZpuil07nt0yhg0aF`). Owner: magtyne@gmail.com. The org's other project
`jessica-sam-wedding` is unrelated · never touch it.

## Magtyne brand voice · non-negotiable rules

Every string that ships to a user must follow these:

- **Lowercase** headlines and buttons ("+ add color", not "+ Add Color")
- **No em-dashes or en-dashes in user-facing copy.** Use `·` (middot) as a separator instead
- **No smart quotes** · straight `"` and `'`
- **No banned corporate jargon** (synergy, leverage, circle back, low-hanging fruit, move the needle,
  best-in-class, world-class, cutting-edge, transformative, seamless, game-changer, thought leader, paradigm
  shift, boil the ocean …). The engine has a live blacklist manager.
- Dashes are OK inside regex character classes, blacklist seed data and the rewriter's substitution logic.

**Magtyne gradient** · single-hue washes or magenta-to-tangerine warmth. The multi-hue `--spectrum` gradient
is RETIRED. Use `linear-gradient(135deg, var(--pop), var(--tangerine))` or `(var(--pop), var(--magenta))`.
Brand CSS vars: `--pop` (magenta #DB1374), `--tangerine` (#F79020), `--seafoam`, `--horizon`, `--aqua`,
`--magenta`, `--ink`. Font: `Amenti` for headlines and stat numbers; body uses the system stack.

## Data model

One `state` object, cached in `localStorage['magtyne-idea-engine-v2']`, synced to Supabase.

Array slices (each record has a string `id` from `gid()`): ideas, goals, customers, prospects, offerings,
systems, library, testimonials, credibility, caseStudies, swipeFile, workflows, workflowLog, notifications,
templates, customCategories, socialPosts, bills, customPlacements, team.members, team.ooo, team.events.
Singletons: context, brand, blacklist, socialUI, captureEntity, team.ui.
Local-only: currentUser (display name for @mentions), currentUserId.
`state.users` no longer exists · team/auth comes from Supabase (`MagtyneCloud.members()`, `currentUser()`).

Server side: `records(workspace_id, slice, id text, data jsonb, updated_at, updated_by, deleted_at)`,
`workspace_settings(workspace_id, key, value)`, `workspaces`, `workspace_members(role, permissions,
must_reset)`, `workspace_invites`, `site_files`. RLS by workspace membership everywhere.

To sync a new array slice: add one line to `ARRAY_SLICES` in `sync-diff.js`. No migration needed.

## Sync + auth (how it works · do not "simplify" away)

- `save()` writes localStorage, calls `refreshAll()`, then `pushCloudState()` → `MagtyneCloud.scheduleSync()`
  (600 ms debounce, serialized, re-runs if dirty).
- The push diffs `state` against a persisted hash map (`localStorage['magtyne-sync-maps-v1']`): changed →
  upsert, missing → soft delete. Only ids that reached the server advance in the map, so failures retry.
- Realtime applies rows per record; a record with unsynced local edits is never overwritten
  (`applyRemoteRecord` → `'skipped-dirty'`). Reconnect runs `catchUp()` (`updated_at > lastSyncAt`).
- Sign in: Supabase Auth email + password. Signed out → `body.mt-locked` + `#mt-login` gate (built from the
  engine's own `.cloud-wizard` styles). `must_reset` forces a password change on first sign in.
- Invite-only is enforced in the DB trigger `handle_new_user` (no invite → signup rejected).
- Invites: `MagtyneCloud.invite()` → Edge Function `team-invite` (service role) → one-time temp password.

## Boot sequence

1. Recovery bootstrap IIFE (unchanged) 2. `loadState()` + normalize 3. `seedSampleIfEmpty()` (needs
`MAGTYNE_NAME`, now declared before `CATEGORIES`) 4. `refreshAll()` 5. `MagtyneCloud.boot({getState, gid,
afterRemoteApply})` at the end of the init try-block: no session → gate; session → members, full pull (or
bootstrap push if the workspace is empty), realtime subscribe 6. daily cleanup sweep.

## Key patterns

- Views: `renderXView(c)` with template literals and inline `onclick=` handlers; all handlers global.
- `save()` after every mutation. `escape()` every user string. `toast()` for feedback.
- Modals: `modal-overlay` > `modal-body` (see `mtModal`, `showWelcomeModal`, `openInviteModal`). Never use
  `prompt()/confirm()/alert()` in new code (~91 legacy calls remain outside the auth/team paths).
- Permission helpers: `currentUser()`, `hasPermission(perm)`, `isOwnerlessMode()` (true only when signed out).

## Editing conventions

1. Grep before adding helpers (`timeAgo`, `escape`, `fmtMoney`, `gid`, `avatar`, `nameColor`, `initials` exist).
2. After edits to index.html: extract the main script and `node --check` it; run `node --test tests/sync-diff.test.js`.
3. Verify in a browser against the real backend (see tests/e2e.js) before claiming done.
4. Commit after every task. Deploy per DEPLOY.md.

## What NOT to change

- The auto-backup rotating slot system and the recovery bootstrap IIFE.
- The `records` table shape and existing `state.X` names (backward compat).
- The design.
