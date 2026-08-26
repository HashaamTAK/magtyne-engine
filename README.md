# magtyne engine · live app

the magtyne idea engine as a real multi-user web app: supabase database + auth + realtime underneath the
exact same interface, hosted on magtyne's vercel team. sign in is invite-only.

## what is in here

```
public/                      ← the site (deploy this folder as-is)
├── index.html               · the engine · every view, unchanged design
├── growth-tracker.html      · /growth-tracker · 90-day credibility + inbound tracker
├── style-guide.html         · /style-guide · living brand style guide
├── magtyne.css              · brand stylesheet
├── js/config.js             · supabase url + publishable key (public by design)
├── js/sync-diff.js          · pure diff engine · turns state changes into per-record upserts + soft deletes
├── js/cloud.js              · login gate · full pull on sign in · delta push after every save() · realtime
├── assets/ fonts/           · logos + self-hosted brand fonts
supabase/
├── migrations/              · schema (records, members, invites, settings, site_files) + rls + triggers
└── functions/team-invite/   · edge function · creates invited users (service role stays server-side)
scripts/publish-bundle.js    · uploads public/ into supabase `site_files` for the vercel build
deploy/                      · tiny vercel build source (fetches the bundle at build time)
tests/                       · node unit tests (diff engine) + two-browser playwright e2e
docs/superpowers/            · design spec + implementation plan
```

## how it works

- the engine keeps its `state` object and `save()` exactly as before · localStorage stays the cache.
- after every `save()`, `cloud.js` diffs the state against the last synced hash map and pushes only the
  records that changed (upsert) or vanished (soft delete `deleted_at`). one `records` table holds every
  slice (`ideas`, `customers`, `socialPosts`, `bills`, `team.members` …) keyed by `(workspace, slice, id)`.
- realtime: every teammate subscribes to the workspace · incoming rows are applied per record and never
  clobber a record with unsynced local edits. reconnecting runs a "changes since last sync" catch-up.
- auth: supabase auth · invite-only enforced in the database (a signup without a pending invite is rejected
  by the `handle_new_user` trigger). new accounts get a one-time temporary password and must set their own on
  first sign in. permissions (`manage_users`, `view_invoices` …) live on `workspace_members` and gate the ui.

## run locally

```
python -m http.server 8765 --directory public      # then open http://127.0.0.1:8765/
node --test tests/sync-diff.test.js                 # unit tests
ENGINE_URL=http://127.0.0.1:8765/ ENGINE_EMAIL=owner@x ENGINE_PASSWORD=... node tests/e2e.js
```

## deploy

see [DEPLOY.md](DEPLOY.md).

## team

- add a teammate: sidebar → **team access** → **+ add teammate** → share the one-time password.
- remove / change permissions: same view. owners cannot be removed.
- everyone's password: **team access** → **change password**.
