# deploy · magtyne engine

## where things live

| piece | location |
|---|---|
| database + auth + realtime + edge function | supabase project **magtyne-engine** · ref `xwgjmplamqymfrddhrrd` · org "magtyne-rgb's Org" · us-east-2 |
| hosting | vercel team **Jess' projects** (`team_F4CXoPLXZpuil07nt0yhg0aF`) · project **magtyne-engine** |
| owner account | magtyne@gmail.com |
| this repo | local git repo `magtyne-engine/` · branch `main` |

the wedding site project (`jessica-sam-wedding`) is a separate supabase project and is never touched by anything here.

## first-time deploy (or any redeploy) · path a · bundle pipeline

the site is static, so vercel just needs the files in `public/`. because this machine has no git remote on
magtyne's github, the pipeline stores the bundle in supabase and vercel's build fetches it:

```
# 1 · publish public/ into supabase site_files (owner or admin account)
ENGINE_EMAIL=magtyne@gmail.com ENGINE_PASSWORD=... node scripts/publish-bundle.js

# 2 · deploy the tiny build source to vercel (project magtyne-engine, team Jess' projects)
#     files: deploy/package.json → package.json, deploy/build.js → build.js, vercel.json → vercel.json
#     via the vercel mcp tool `deploy_to_vercel` (target production), or with the vercel cli when logged
#     into the team:  vercel deploy --prod --cwd deploy   (copy vercel.json into deploy/ first)
```

vercel runs `npm run build` → `build.js` downloads every row of `site_files`, verifies sha256, writes `public/`,
and serves it (`vercel.json` sets `outputDirectory: public`).

## path b · git-linked project (better long term)

push this repo to a github repo that magtyne's vercel team can see (the `magtyne-rgb` github account already
backs `magtyne-quiz`), then link it: vercel → add new project → import → root directory `/` → framework
"other" → output directory `public`. every push to `main` then deploys automatically; the bundle pipeline
is no longer needed.

## after the first deploy · 2 dashboard settings (30 seconds each)

1. **supabase → authentication → url configuration → site url** = the production url
   (e.g. `https://magtyne-engine.vercel.app`) and add it to **redirect urls**. this turns on password-reset
   and magic-link emails. until then, forgotten passwords are reset by an admin via **team access**.
2. **supabase → authentication → passwords → leaked password protection** = on (advisor recommendation).

## adding teammates

inside the engine: **team access → + add teammate**. the edge function `team-invite` creates the account with a
one-time temporary password (shown once); the teammate is forced to pick their own password on first sign in.
only owners/admins (or members holding `manage_users`) can invite.

## rotating the publishable key

supabase → project settings → api keys → create/rotate → paste into `public/js/config.js` and `deploy/build.js`
→ republish (path a) or push (path b).

## schema changes

add a file to `supabase/migrations/` and apply it (supabase mcp `apply_migration` or the sql editor).
data slices need no migration: a new array on `state` only needs a line in `ARRAY_SLICES` (`public/js/sync-diff.js`).
