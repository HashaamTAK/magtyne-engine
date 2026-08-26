# Magtyne Engine · live app design

Date: 2026-08-27
Status: approved in chat (owner: magtyne@gmail.com)

## Goal

Turn the single-file Magtyne Idea Engine into a live, multi-user web app:
real database, real login, realtime sync between teammates, deployed on
Magtyne's Vercel team. **The visual design is frozen.** Every change in this
spec is plumbing: data layer, auth, deployment, bug fixes. No layout, color,
copy, or component changes beyond what the auth screen strictly needs (and
that screen reuses existing engine classes).

## Decisions already made

| Decision | Choice |
|---|---|
| Database | New Supabase project `magtyne-engine` in "magtyne-rgb's Org" (Pro), us-east-2, $10/month |
| Hosting | New Vercel project `magtyne-engine` on team "Jess' projects" (`team_F4CXoPLXZpuil07nt0yhg0aF`), deployed directly (no GitHub link) |
| First owner | magtyne@gmail.com, invited by Supabase email (no password handled here) |
| Access | Invite-only: sign-in only for emails present in `workspace_invites` or already members |
| UI | Unchanged. Existing engine HTML/CSS/JS kept; only the cloud/auth layer and specific bugs are touched |

## What is wrong today (drives the design)

1. Engine ids are strings (`id_xxx`), cloud tables use `uuid` ids → every upsert fails.
2. Deletes never reach the cloud; realtime pulls resurrect deleted rows.
3. Only 16 of 25 state slices sync; social studio, bills, team, blacklist, placements, brand are browser-local.
4. Whole-state push on every save + whole-state pull on any realtime event → concurrent edits clobber each other.
5. Homegrown `state.users` login (client-side SHA hash, `prompt()` dialogs) sits beside Supabase Auth.
6. `MAGTYNE_NAME` is referenced 15× but never declared → init crash on first run and on idea creation without a customer.

## Architecture

```
browser (public/index.html · existing engine UI, unchanged)
  ├─ public/js/config.js        supabase url + publishable key (public by design)
  ├─ public/js/cloud.js         NEW data layer: auth gate · diff sync · realtime · offline queue
  └─ existing engine script     save() unchanged in contract; cloud wizard + state.users removed
          │
          ▼
Supabase project magtyne-engine
  ├─ auth.users (email+password, magic link)
  ├─ workspaces, workspace_members, workspace_invites
  ├─ records  (one table: workspace_id, slice, id text, data jsonb, updated_at, updated_by, deleted_at)
  ├─ workspace_settings (singleton slices: context, brand, socialUI, captureEntity, blacklist, team.ui …)
  └─ realtime on records + workspace_settings + workspace_members
          │
          ▼
Vercel project magtyne-engine (static, vercel.json: headers, clean urls, / → engine)
```

### Why one `records` table instead of 16+

The engine's slices all have the same shape (array of objects with `id`).
A single table keyed by `(workspace_id, slice, id)` with a `text` id removes
the uuid mismatch, makes adding a slice a one-line change in the client map,
and lets one realtime channel cover everything. RLS is identical for every
slice (workspace membership), so there is no policy reason to split.

### Data layer (`cloud.js`)

- **Slice map.** `ARRAY_SLICES` = ideas, goals, customers, prospects,
  offerings, systems, library, testimonials, credibility, caseStudies,
  swipeFile, workflows, workflowLog, notifications, templates,
  customCategories, socialPosts, bills, customPlacements, team.members,
  team.ooo, team.events. `SINGLETON_SLICES` = context, brand, blacklist,
  socialUI, captureEntity, team.ui. `LOCAL_ONLY` = currentUser,
  currentUserId, users (removed), anything prefixed `_`.
- **Diff on save.** `save()` still writes localStorage and calls
  `refreshAll()`. It then calls `cloud.scheduleSync()`. The sync computes,
  per array slice, a map `id → hash(JSON)` and compares to the last synced
  map: changed/new → upsert, missing → soft delete (`deleted_at = now()`).
  Singletons compare whole-value hashes. Only deltas cross the wire.
- **Debounce 600 ms, serialized.** One in-flight sync at a time; a save
  during flight marks dirty and re-runs after.
- **Conflict rule.** Server row wins if its `updated_at` is newer than the
  local record's `_syncedAt`; otherwise local wins. Realtime applies
  incoming rows per-record (replace by id, or remove if `deleted_at`),
  then `refreshAll()`. No whole-state pull except on login.
- **Offline queue.** Failed deltas stay in `localStorage['magtyne-sync-queue']`
  and retry on `online` event / next save. Status pill shows synced ·
  syncing · offline · error (existing pill, existing classes).
- **Local cache.** localStorage stays the cache so reload is instant; cloud
  is source of truth on login (full pull, then merge local-only records
  that were created offline).
- **Sample data.** Seeding runs only when the workspace is empty on the
  server (not merely empty locally), so a new teammate does not re-seed.

### Auth (`cloud.js` + minimal markup)

- On load: if no Supabase session → render the login screen (engine hidden).
  Login screen uses existing `.cloud-wizard` styles: email + password,
  "email me a link" (magic link), no sign-up form.
- Invite-only enforced server-side: `handle_new_user` trigger refuses
  (raises) unless the email exists in `workspace_invites` or it is the owner
  bootstrap; accepted invites become `workspace_members`.
- Team access view (existing "team access" sidebar item) now lists
  `workspace_members` + pending invites; "+ add teammate" inserts into
  `workspace_invites` and calls Supabase `inviteUserByEmail` via an Edge
  Function (service role stays server-side). Permissions jsonb kept as-is.
- `state.users`, `hashPassword`, `signInUser`, `signOutUser`, the cloud
  wizard, and the "connect to cloud" pill click are removed. Sign-out in the
  header menu calls `supabase.auth.signOut()`.
- `currentUser()` returns the member row for `auth.uid()`; display name from
  member profile; `@mentions` unchanged.

### Bug fixes in scope

- Declare `const MAGTYNE_NAME = 'magtyne'` next to the other constants.
- Replace `prompt()/confirm()/alert()` on the auth, team-access, and cloud
  paths with the existing in-app modal pattern. The remaining ~80 legacy
  prompts elsewhere are out of scope (documented in CLAUDE.md as ongoing).

### Deployment

- `vercel.json`: `cleanUrls`, headers ported from `netlify.toml`, rewrite
  `/` → `/index.html`, `/growth-tracker`, `/style-guide`.
- `public/js/config.js` committed with the project URL + publishable key
  (Supabase documents these as safe client-side values; RLS is the guard).
- Deployed via the connected Vercel account (`deploy_to_vercel`), target
  production. Custom domain can be attached afterwards from the Vercel UI.

## Error handling

- Supabase unreachable at boot with a cached session → engine opens in
  offline mode from localStorage, pill = offline, queue flushes later.
- Sync error on a delta → logged, kept in queue, pill = error with tooltip;
  never blocks the UI.
- Realtime disconnect → supabase-js reconnects; on reconnect a lightweight
  "changes since `lastSyncAt`" pull (`updated_at > ts`) catches up.
- Init crash → existing recovery panel unchanged.

## Testing

- Unit (node): diff engine — add/change/delete/no-op, nested team slices,
  singleton hashing, queue replay.
- Integration (Playwright, two browser contexts against the deployed URL):
  login → create idea in A → appears in B within 2 s → delete in A →
  gone in B → offline A edits → reconnect → converges. Login refusal for a
  non-invited email.
- Schema: `get_advisors` security + performance clean after migration.

## Out of scope

Design changes; replacing every legacy `prompt()`; Outlook sync, campaign
board and other pending features from CLAUDE.md; custom domain.
