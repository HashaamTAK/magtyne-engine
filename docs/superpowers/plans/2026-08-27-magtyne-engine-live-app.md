# Magtyne Engine Live App Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship the existing Magtyne Idea Engine as a live multi-user app: Supabase database + auth + realtime, deployed on Magtyne's Vercel team, with the UI untouched.

**Architecture:** Keep `public/index.html` (the 29k-line engine) as the UI. Replace its broken cloud adapter and homegrown user login with two new scripts: `sync-diff.js` (pure, node-testable diff engine that turns "the whole state changed" into per-record upserts/soft-deletes) and `cloud.js` (browser glue: login gate, Supabase client, full pull on login, delta push after every `save()`, realtime per-record apply). One `records` table with text ids holds every array slice; `workspace_settings` holds singletons; an Edge Function creates invited users.

**Tech Stack:** Vanilla JS (browser), @supabase/supabase-js v2 (CDN), Supabase Postgres 17 + Auth + Realtime + Edge Functions (Deno), Vercel static hosting, Node 24 `node --test` for unit tests, Playwright (node script) for e2e.

**Spec:** `docs/superpowers/specs/2026-08-27-magtyne-engine-live-app-design.md`

## Global Constraints

- Visual design frozen: no CSS/layout/copy changes except the login/account/invite modals, which reuse existing classes (`.cloud-wizard`, `.cust-form-card`, `.btn-primary`, `.btn-ghost`, `.user-card`).
- Brand copy rules from CLAUDE.md: lowercase headlines/buttons, no em/en dashes in user-facing copy (use `·`), no smart quotes, no emoji in new copy.
- Supabase project: `magtyne-engine`, ref `xwgjmplamqymfrddhrrd`, org `kybfmtauqkgiqwlnfjuo`, region us-east-2.
- Vercel: team `team_F4CXoPLXZpuil07nt0yhg0aF` ("Jess' projects"), project name `magtyne-engine`, deploy via `deploy_to_vercel` MCP tool, `outputDirectory: public`, no build.
- Owner email: `magtyne@gmail.com`. Access invite-only.
- Never use `prompt()/confirm()/alert()` in code this plan touches.
- Record ids are strings (`id_...` from `gid()`), never uuid.
- `save()` keeps its contract: writes localStorage, `refreshAll()`, schedules cloud push.
- All commits in `magtyne-engine/` repo; commit after every task.

---

## File structure

| File | Responsibility |
|---|---|
| `supabase/migrations/0001_engine_schema.sql` | Tables, RLS, trigger, realtime publication, owner invite seed |
| `supabase/functions/team-invite/index.ts` | Edge Function: create invited user (service role), bootstrap owner |
| `public/js/config.js` | `window.MAGTYNE_CONFIG = { supabaseUrl, supabaseKey }` |
| `public/js/sync-diff.js` | Pure diff/apply engine (UMD: `MagtyneSyncDiff` global or `module.exports`) |
| `public/js/cloud.js` | Browser glue: `window.MagtyneCloud` (boot, login gate, pull, push, realtime, members, invites, pill) |
| `public/index.html` | Engine; edits: script tags, `MAGTYNE_NAME`, adapter shim, users view, header pill, boot |
| `tests/sync-diff.test.js` | Unit tests (`node --test`) |
| `tests/e2e.js` | Two-context Playwright script against the deployed URL |
| `vercel.json` | Headers, clean URLs |
| `README.md`, `DEPLOY.md`, `CLAUDE.md` | Docs replacing NETLIFY/SUPABASE setup guides |

---

### Task 1: Database schema

**Files:**
- Create: `supabase/migrations/0001_engine_schema.sql`

**Interfaces:**
- Produces tables `workspaces`, `workspace_members(name, email, role, permissions jsonb, must_reset bool)`, `workspace_invites(email, name, role, permissions, accepted_at)`, `records(workspace_id, slice text, id text, data jsonb, updated_at, updated_by, deleted_at)`, `workspace_settings(workspace_id, key text, value jsonb)`; function `my_workspace_ids()`; trigger `on_auth_user_created` → `handle_new_user()` (invite-only).

- [ ] **Step 1: Write the migration**

```sql
-- magtyne engine · schema v1
create table if not exists public.workspaces (
  id uuid primary key default gen_random_uuid(),
  name text not null default 'magtyne',
  owner_id uuid references auth.users(id) on delete set null,
  created_at timestamptz default now()
);

create table if not exists public.workspace_members (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null default '',
  email text not null default '',
  role text not null default 'member',            -- owner | admin | member
  permissions jsonb not null default '[]'::jsonb,
  must_reset boolean not null default false,
  invited_by uuid references auth.users(id),
  joined_at timestamptz default now(),
  primary key (workspace_id, user_id)
);
create index if not exists idx_members_user on public.workspace_members(user_id);

create table if not exists public.workspace_invites (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  email text not null,
  name text not null default '',
  role text not null default 'member',
  permissions jsonb not null default '[]'::jsonb,
  invited_by uuid references auth.users(id),
  user_id uuid references auth.users(id),
  created_at timestamptz default now(),
  accepted_at timestamptz
);
create index if not exists idx_invites_email on public.workspace_invites(lower(email));

create table if not exists public.records (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  slice text not null,
  id text not null,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id),
  deleted_at timestamptz,
  primary key (workspace_id, slice, id)
);
create index if not exists idx_records_ws_updated on public.records(workspace_id, updated_at desc);

create table if not exists public.workspace_settings (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  key text not null,
  value jsonb not null default 'null'::jsonb,
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id),
  primary key (workspace_id, key)
);

create or replace function public.my_workspace_ids()
  returns setof uuid language sql security definer set search_path = public stable as $$
  select workspace_id from public.workspace_members where user_id = auth.uid()
$$;

create or replace function public.i_manage_workspace(ws uuid)
  returns boolean language sql security definer set search_path = public stable as $$
  select exists (
    select 1 from public.workspace_members
     where workspace_id = ws and user_id = auth.uid()
       and (role in ('owner','admin') or permissions ? 'manage_users')
  )
$$;

alter table public.workspaces enable row level security;
alter table public.workspace_members enable row level security;
alter table public.workspace_invites enable row level security;
alter table public.records enable row level security;
alter table public.workspace_settings enable row level security;

drop policy if exists workspaces_select on public.workspaces;
create policy workspaces_select on public.workspaces for select
  using (id in (select public.my_workspace_ids()));
drop policy if exists workspaces_update on public.workspaces;
create policy workspaces_update on public.workspaces for update
  using (owner_id = auth.uid());

drop policy if exists members_select on public.workspace_members;
create policy members_select on public.workspace_members for select
  using (workspace_id in (select public.my_workspace_ids()));
drop policy if exists members_update on public.workspace_members;
create policy members_update on public.workspace_members for update
  using (user_id = auth.uid() or public.i_manage_workspace(workspace_id))
  with check (user_id = auth.uid() or public.i_manage_workspace(workspace_id));
drop policy if exists members_delete on public.workspace_members;
create policy members_delete on public.workspace_members for delete
  using (public.i_manage_workspace(workspace_id) and role <> 'owner');

drop policy if exists invites_select on public.workspace_invites;
create policy invites_select on public.workspace_invites for select
  using (workspace_id in (select public.my_workspace_ids()));
drop policy if exists invites_delete on public.workspace_invites;
create policy invites_delete on public.workspace_invites for delete
  using (public.i_manage_workspace(workspace_id) and accepted_at is null);

drop policy if exists records_all on public.records;
create policy records_all on public.records for all
  using (workspace_id in (select public.my_workspace_ids()))
  with check (workspace_id in (select public.my_workspace_ids()));

drop policy if exists settings_all on public.workspace_settings;
create policy settings_all on public.workspace_settings for all
  using (workspace_id in (select public.my_workspace_ids()))
  with check (workspace_id in (select public.my_workspace_ids()));

-- invite-only signup: a new auth user must match a pending invite
create or replace function public.handle_new_user()
  returns trigger language plpgsql security definer set search_path = public as $$
declare inv public.workspace_invites%rowtype;
begin
  select * into inv from public.workspace_invites
   where lower(email) = lower(new.email) and accepted_at is null
   order by created_at limit 1;
  if not found then
    raise exception 'magtyne engine is invite-only · ask your admin for an invite';
  end if;
  insert into public.workspace_members (workspace_id, user_id, name, email, role, permissions, invited_by, must_reset)
  values (inv.workspace_id, new.id,
          coalesce(nullif(new.raw_user_meta_data->>'name',''), nullif(inv.name,''), split_part(new.email,'@',1)),
          new.email, inv.role, inv.permissions, inv.invited_by, true);
  update public.workspace_invites set accepted_at = now(), user_id = new.id where id = inv.id;
  if inv.role = 'owner' then
    update public.workspaces set owner_id = new.id where id = inv.workspace_id and owner_id is null;
  end if;
  return new;
end $$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute procedure public.handle_new_user();

-- keep updated_at honest
create or replace function public.touch_updated_at() returns trigger language plpgsql as $$
begin new.updated_at = now(); new.updated_by = auth.uid(); return new; end $$;
drop trigger if exists records_touch on public.records;
create trigger records_touch before insert or update on public.records
  for each row execute procedure public.touch_updated_at();
drop trigger if exists settings_touch on public.workspace_settings;
create trigger settings_touch before insert or update on public.workspace_settings
  for each row execute procedure public.touch_updated_at();

-- realtime
do $$ begin
  begin alter publication supabase_realtime add table public.records; exception when others then null; end;
  begin alter publication supabase_realtime add table public.workspace_settings; exception when others then null; end;
  begin alter publication supabase_realtime add table public.workspace_members; exception when others then null; end;
  begin alter publication supabase_realtime add table public.workspace_invites; exception when others then null; end;
end $$;

-- seed: the magtyne workspace + owner invite
insert into public.workspaces (id, name)
  values ('11111111-1111-4111-8111-111111111111', 'magtyne')
  on conflict (id) do nothing;
insert into public.workspace_invites (workspace_id, email, name, role, permissions)
  select '11111111-1111-4111-8111-111111111111', 'magtyne@gmail.com', 'magtyne', 'owner', '["*"]'::jsonb
  where not exists (select 1 from public.workspace_invites where lower(email) = 'magtyne@gmail.com');
```

- [ ] **Step 2: Apply with `apply_migration` (project `xwgjmplamqymfrddhrrd`, name `engine_schema_v1`)** once `get_project` reports `ACTIVE_HEALTHY`.

- [ ] **Step 3: Verify** — `execute_sql`: `select count(*) from public.workspace_invites where role='owner';` → 1. `get_advisors` type `security` → no ERROR-level findings on these tables (the `touch_updated_at` function should have `set search_path`; add it if flagged).

- [ ] **Step 4: Commit** `git add supabase && git commit -m "feat: engine schema v1 (records, members, invites, rls, invite-only trigger)"`

---

### Task 2: Edge Function `team-invite`

**Files:**
- Create: `supabase/functions/team-invite/index.ts`

**Interfaces:**
- POST body `{ email, name, role: 'member'|'admin', permissions: string[] }` with user JWT → `{ ok: true, tempPassword, email }`.
- POST body `{ bootstrap: true }` (no JWT) → allowed only while `auth.users` is empty; creates the owner from the seeded invite → `{ ok: true, tempPassword, email }`.
- Errors: `{ error: string }` with 400/401/403.

- [ ] **Step 1: Write the function**

```ts
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

function tempPassword(): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const s = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
  return `magtyne-${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}`;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json(405, { error: "post only" });
  const url = Deno.env.get("SUPABASE_URL")!;
  const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  let body: any;
  try { body = await req.json(); } catch { return json(400, { error: "invalid json" }); }

  // bootstrap: first user ever becomes the seeded owner
  if (body.bootstrap) {
    const { data, error } = await admin.auth.admin.listUsers({ perPage: 1 });
    if (error) return json(500, { error: error.message });
    if (data.users.length > 0) return json(403, { error: "already bootstrapped" });
    const { data: inv } = await admin.from("workspace_invites")
      .select("email,name").eq("role", "owner").is("accepted_at", null).limit(1).maybeSingle();
    if (!inv) return json(400, { error: "no owner invite seeded" });
    const pw = tempPassword();
    const { error: cErr } = await admin.auth.admin.createUser({
      email: inv.email, password: pw, email_confirm: true, user_metadata: { name: inv.name },
    });
    if (cErr) return json(400, { error: cErr.message });
    return json(200, { ok: true, email: inv.email, tempPassword: pw });
  }

  // normal invite: caller must manage the workspace
  const auth = req.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) return json(401, { error: "sign in first" });
  const caller = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: auth } } });
  const { data: { user } } = await caller.auth.getUser();
  if (!user) return json(401, { error: "sign in first" });
  const { data: me } = await admin.from("workspace_members")
    .select("workspace_id,role,permissions").eq("user_id", user.id).limit(1).maybeSingle();
  const canManage = me && (me.role === "owner" || me.role === "admin" || (me.permissions || []).includes("manage_users"));
  if (!canManage) return json(403, { error: "you cannot manage users" });

  const email = String(body.email || "").trim().toLowerCase();
  const name = String(body.name || "").trim();
  const role = body.role === "admin" ? "admin" : "member";
  const permissions = Array.isArray(body.permissions) ? body.permissions.filter((p: unknown) => typeof p === "string") : [];
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json(400, { error: "enter a valid email" });

  const { data: existing } = await admin.from("workspace_members").select("user_id").eq("workspace_id", me.workspace_id).ilike("email", email).maybeSingle();
  if (existing) return json(400, { error: "already a member" });

  await admin.from("workspace_invites").delete().eq("workspace_id", me.workspace_id).ilike("email", email).is("accepted_at", null);
  const { error: iErr } = await admin.from("workspace_invites").insert({ workspace_id: me.workspace_id, email, name, role, permissions, invited_by: user.id });
  if (iErr) return json(500, { error: iErr.message });

  const pw = tempPassword();
  const { error: cErr } = await admin.auth.admin.createUser({ email, password: pw, email_confirm: true, user_metadata: { name } });
  if (cErr) return json(400, { error: cErr.message });
  return json(200, { ok: true, email, tempPassword: pw });
});
```

- [ ] **Step 2: Deploy** with `deploy_edge_function` (name `team-invite`, `verify_jwt: false` because bootstrap is unauthenticated; the function verifies JWTs itself).

- [ ] **Step 3: Bootstrap the owner** — `curl -X POST https://xwgjmplamqymfrddhrrd.supabase.co/functions/v1/team-invite -H "apikey: <publishable key>" -H "Content-Type: application/json" -d '{"bootstrap":true}'` → 200 with `tempPassword`. Save the password ONLY in the scratchpad (`owner-temp.txt`) for the e2e test and the final hand-off; never commit it. Calling again must return 403.

- [ ] **Step 4: Verify** `execute_sql`: `select role, must_reset, email from workspace_members;` → one row, owner, must_reset true; `select owner_id is not null from workspaces;` → true.

- [ ] **Step 5: Commit** `git add supabase/functions && git commit -m "feat: team-invite edge function (invite-only user creation + owner bootstrap)"`

---

### Task 3: `sync-diff.js` (pure diff engine, TDD)

**Files:**
- Create: `public/js/sync-diff.js`
- Test: `tests/sync-diff.test.js`

**Interfaces (all on `MagtyneSyncDiff`):**
- `ARRAY_SLICES: { [sliceName]: statePath }` e.g. `ideas: 'ideas'`, `teamMembers: 'team.members'`.
- `SINGLETON_SLICES: { [key]: statePath }` e.g. `context: 'context'`, `teamUi: 'team.ui'`.
- `getPath(obj, path)`, `setPath(obj, path, value)`.
- `hashRecord(record) → string` (stable across key order; ignores keys starting with `_cloud`).
- `ensureIds(state, gen) → number` assigns `id` to records lacking one.
- `diffState(state, prevMaps) → { upserts: [{slice,id,data}], deletes: [{slice,id}], settings: [{key,value}], nextMaps }` where `prevMaps = { records: {slice:{id:hash}}, settings: {key:hash} }`.
- `commitMaps(prevMaps, nextMaps, applied) → maps` advances only the hashes for `applied` ids (`{ records: [{slice,id}], settings: [key] }`).
- `mapsFromServer(rows, settings) → maps` builds maps from pulled data.
- `applyRemoteRecord(state, maps, slice, id, data, deleted) → 'applied'|'skipped-dirty'|'noop'`.
- `applyRemoteSetting(state, maps, key, value) → same`.
- `replaceFromServer(state, rows, settings)` replaces every mapped slice from server rows.
- `collectAll(state) → { records: [{slice,id,data}], settings: [{key,value}] }`.

- [ ] **Step 1: Write failing tests**

```js
// tests/sync-diff.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../public/js/sync-diff.js');

function freshState() {
  return { ideas: [{ id: 'a', title: 'one' }, { id: 'b', title: 'two' }], goals: [], context: 'hello',
    team: { members: [{ id: 'm1', name: 'jess' }], ooo: [], events: [], ui: { calMonth: null } },
    socialUI: { mode: 'status' }, currentUser: 'jess' };
}
const empty = () => ({ records: {}, settings: {} });

test('hashRecord is stable across key order and ignores _cloud keys', () => {
  assert.equal(D.hashRecord({ a: 1, b: [1, { c: 2 }] }), D.hashRecord({ b: [1, { c: 2 }], a: 1 }));
  assert.equal(D.hashRecord({ a: 1, _cloudId: 'x' }), D.hashRecord({ a: 1 }));
  assert.notEqual(D.hashRecord({ a: 1 }), D.hashRecord({ a: 2 }));
});

test('first diff upserts everything and every mapped singleton', () => {
  const d = D.diffState(freshState(), empty());
  const keys = d.upserts.map(u => u.slice + ':' + u.id).sort();
  assert.deepEqual(keys, ['ideas:a', 'ideas:b', 'teamMembers:m1']);
  assert.ok(d.settings.find(s => s.key === 'context' && s.value === 'hello'));
  assert.ok(d.settings.find(s => s.key === 'socialUI'));
  assert.equal(d.deletes.length, 0);
  assert.equal(d.upserts.find(u => u.id === 'a').data.title, 'one');
});

test('second diff after commit is a no-op; a change yields one upsert; removal yields one delete', () => {
  const s = freshState();
  const d1 = D.diffState(s, empty());
  const maps = D.commitMaps(empty(), d1.nextMaps, { records: d1.upserts, settings: d1.settings.map(x => x.key) });
  const d2 = D.diffState(s, maps);
  assert.equal(d2.upserts.length + d2.deletes.length + d2.settings.length, 0);
  s.ideas[0].title = 'changed';
  s.ideas = s.ideas.filter(i => i.id !== 'b');
  const d3 = D.diffState(s, maps);
  assert.deepEqual(d3.upserts.map(u => u.id), ['a']);
  assert.deepEqual(d3.deletes, [{ slice: 'ideas', id: 'b' }]);
});

test('commitMaps only advances applied ids so failed pushes retry', () => {
  const s = freshState();
  const d1 = D.diffState(s, empty());
  const maps = D.commitMaps(empty(), d1.nextMaps, { records: [{ slice: 'ideas', id: 'a' }], settings: [] });
  const d2 = D.diffState(s, maps);
  assert.deepEqual(d2.upserts.map(u => u.slice + ':' + u.id).sort(), ['ideas:b', 'teamMembers:m1']);
  assert.equal(d2.settings.length, 2);
});

test('ensureIds assigns ids to records that lack one', () => {
  const s = freshState(); s.goals.push({ name: 'no id' });
  let n = 0; const count = D.ensureIds(s, () => 'gen' + (++n));
  assert.equal(count, 1); assert.equal(s.goals[0].id, 'gen1');
});

test('applyRemoteRecord inserts, replaces, removes, and skips dirty local records', () => {
  const s = freshState();
  const d1 = D.diffState(s, empty());
  const maps = D.commitMaps(empty(), d1.nextMaps, { records: d1.upserts, settings: d1.settings.map(x => x.key) });
  assert.equal(D.applyRemoteRecord(s, maps, 'ideas', 'c', { id: 'c', title: 'new' }, false), 'applied');
  assert.equal(s.ideas.length, 3);
  assert.equal(D.applyRemoteRecord(s, maps, 'ideas', 'a', { id: 'a', title: 'server' }, false), 'applied');
  assert.equal(s.ideas.find(i => i.id === 'a').title, 'server');
  assert.equal(D.applyRemoteRecord(s, maps, 'ideas', 'a', { id: 'a', title: 'server' }, false), 'noop');
  s.ideas.find(i => i.id === 'a').title = 'local edit';
  assert.equal(D.applyRemoteRecord(s, maps, 'ideas', 'a', { id: 'a', title: 'server2' }, false), 'skipped-dirty');
  assert.equal(D.applyRemoteRecord(s, maps, 'ideas', 'b', null, true), 'applied');
  assert.ok(!s.ideas.find(i => i.id === 'b'));
  assert.equal(D.applyRemoteRecord(s, maps, 'teamMembers', 'm2', { id: 'm2', name: 'addison' }, false), 'applied');
  assert.equal(s.team.members.length, 2);
});

test('applyRemoteSetting and replaceFromServer', () => {
  const s = freshState();
  const maps = D.mapsFromServer([], []);
  assert.equal(D.applyRemoteSetting(s, maps, 'context', 'from server'), 'applied');
  assert.equal(s.context, 'from server');
  D.replaceFromServer(s, [{ slice: 'ideas', id: 'z', data: { id: 'z', title: 'only' } }, { slice: 'teamOoo', id: 'o1', data: { id: 'o1' } }],
    [{ key: 'teamUi', value: { calMonth: '2026-08' } }]);
  assert.deepEqual(s.ideas.map(i => i.id), ['z']);
  assert.equal(s.team.ooo.length, 1);
  assert.equal(s.team.ui.calMonth, '2026-08');
  assert.equal(s.currentUser, 'jess');
});

test('collectAll returns every record and singleton', () => {
  const all = D.collectAll(freshState());
  assert.equal(all.records.length, 3);
  assert.ok(all.settings.find(x => x.key === 'context'));
});
```

- [ ] **Step 2: Run** `node --test tests/` → FAIL (module not found).

- [ ] **Step 3: Implement `public/js/sync-diff.js`**

```js
/* magtyne engine · sync diff engine · pure, no dom, no supabase */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MagtyneSyncDiff = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const ARRAY_SLICES = {
    ideas: 'ideas', goals: 'goals', customers: 'customers', prospects: 'prospects', offerings: 'offerings',
    systems: 'systems', library: 'library', testimonials: 'testimonials', credibility: 'credibility',
    caseStudies: 'caseStudies', swipeFile: 'swipeFile', workflows: 'workflows', workflowLog: 'workflowLog',
    notifications: 'notifications', templates: 'templates', customCategories: 'customCategories',
    socialPosts: 'socialPosts', bills: 'bills', customPlacements: 'customPlacements',
    teamMembers: 'team.members', teamOoo: 'team.ooo', teamEvents: 'team.events'
  };
  const SINGLETON_SLICES = {
    context: 'context', brand: 'brand', blacklist: 'blacklist', socialUI: 'socialUI',
    captureEntity: 'captureEntity', teamUi: 'team.ui'
  };

  function getPath(obj, path) {
    return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
  }
  function setPath(obj, path, value) {
    const parts = path.split('.');
    let o = obj;
    for (let i = 0; i < parts.length - 1; i++) { if (o[parts[i]] == null || typeof o[parts[i]] !== 'object') o[parts[i]] = {}; o = o[parts[i]]; }
    o[parts[parts.length - 1]] = value;
  }
  function stable(v) {
    if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
    if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
    return '{' + Object.keys(v).filter(k => !k.startsWith('_cloud') && v[k] !== undefined).sort()
      .map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
  }
  function fnv(str, seed) {
    let h = seed >>> 0;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    return h.toString(16).padStart(8, '0');
  }
  function hashString(s) { return fnv(s, 2166136261) + fnv(s, 84696351); }
  function hashRecord(rec) { return hashString(stable(rec)); }
  function clean(rec) {
    const c = {}; Object.keys(rec).forEach(k => { if (!k.startsWith('_cloud')) c[k] = rec[k]; }); return c;
  }
  function sliceArray(state, slice) {
    const arr = getPath(state, ARRAY_SLICES[slice]);
    return Array.isArray(arr) ? arr : [];
  }
  function ensureIds(state, gen) {
    let n = 0;
    Object.keys(ARRAY_SLICES).forEach(slice => sliceArray(state, slice).forEach(r => {
      if (r && typeof r === 'object' && (r.id === undefined || r.id === null || r.id === '')) { r.id = gen(); n++; }
    }));
    return n;
  }
  function diffState(state, prevMaps) {
    prevMaps = prevMaps || { records: {}, settings: {} };
    const upserts = [], deletes = [], settings = [];
    const nextMaps = { records: {}, settings: {} };
    Object.keys(ARRAY_SLICES).forEach(slice => {
      const prev = (prevMaps.records && prevMaps.records[slice]) || {};
      const next = {};
      sliceArray(state, slice).forEach(r => {
        if (!r || typeof r !== 'object' || r.id == null) return;
        const id = String(r.id); const h = hashRecord(r); next[id] = h;
        if (prev[id] !== h) upserts.push({ slice, id, data: clean(r) });
      });
      Object.keys(prev).forEach(id => { if (!(id in next)) deletes.push({ slice, id }); });
      nextMaps.records[slice] = next;
    });
    Object.keys(SINGLETON_SLICES).forEach(key => {
      const value = getPath(state, SINGLETON_SLICES[key]);
      if (value === undefined) return;
      const h = hashString(stable(value)); nextMaps.settings[key] = h;
      if ((prevMaps.settings || {})[key] !== h) settings.push({ key, value });
    });
    return { upserts, deletes, settings, nextMaps };
  }
  function cloneMaps(m) {
    const out = { records: {}, settings: Object.assign({}, (m && m.settings) || {}) };
    Object.keys((m && m.records) || {}).forEach(s => { out.records[s] = Object.assign({}, m.records[s]); });
    return out;
  }
  function commitMaps(prevMaps, nextMaps, applied) {
    const out = cloneMaps(prevMaps);
    (applied.records || []).forEach(({ slice, id }) => {
      if (!out.records[slice]) out.records[slice] = {};
      const h = nextMaps.records[slice] && nextMaps.records[slice][id];
      if (h === undefined) delete out.records[slice][id]; else out.records[slice][id] = h;
    });
    (applied.settings || []).forEach(key => { out.settings[key] = nextMaps.settings[key]; });
    return out;
  }
  function mapsFromServer(rows, settings) {
    const maps = { records: {}, settings: {} };
    (rows || []).forEach(r => { if (!maps.records[r.slice]) maps.records[r.slice] = {}; maps.records[r.slice][String(r.id)] = hashRecord(r.data); });
    (settings || []).forEach(s => { maps.settings[s.key] = hashString(stable(s.value)); });
    return maps;
  }
  function applyRemoteRecord(state, maps, slice, id, data, deleted) {
    if (!ARRAY_SLICES[slice]) return 'noop';
    id = String(id);
    let arr = getPath(state, ARRAY_SLICES[slice]);
    if (!Array.isArray(arr)) { arr = []; setPath(state, ARRAY_SLICES[slice], arr); }
    if (!maps.records[slice]) maps.records[slice] = {};
    const idx = arr.findIndex(r => r && String(r.id) === id);
    const localHash = idx >= 0 ? hashRecord(arr[idx]) : undefined;
    const synced = maps.records[slice][id];
    if (idx >= 0 && synced !== undefined && localHash !== synced) return 'skipped-dirty';
    if (deleted) {
      if (idx < 0) { delete maps.records[slice][id]; return 'noop'; }
      arr.splice(idx, 1); delete maps.records[slice][id]; return 'applied';
    }
    const h = hashRecord(data);
    if (idx >= 0 && localHash === h) { maps.records[slice][id] = h; return 'noop'; }
    const rec = Object.assign({}, data, { id: data.id == null ? id : data.id });
    if (idx >= 0) arr[idx] = rec; else arr.push(rec);
    maps.records[slice][id] = h;
    return 'applied';
  }
  function applyRemoteSetting(state, maps, key, value) {
    if (!SINGLETON_SLICES[key]) return 'noop';
    const h = hashString(stable(value));
    const local = getPath(state, SINGLETON_SLICES[key]);
    const localHash = local === undefined ? undefined : hashString(stable(local));
    const synced = maps.settings[key];
    if (localHash !== undefined && synced !== undefined && localHash !== synced) return 'skipped-dirty';
    if (localHash === h) { maps.settings[key] = h; return 'noop'; }
    setPath(state, SINGLETON_SLICES[key], value);
    maps.settings[key] = h;
    return 'applied';
  }
  function replaceFromServer(state, rows, settings) {
    const bySlice = {};
    (rows || []).forEach(r => { if (!ARRAY_SLICES[r.slice]) return; (bySlice[r.slice] = bySlice[r.slice] || []).push(Object.assign({}, r.data, { id: r.data && r.data.id != null ? r.data.id : r.id })); });
    Object.keys(ARRAY_SLICES).forEach(slice => setPath(state, ARRAY_SLICES[slice], bySlice[slice] || []));
    (settings || []).forEach(s => { if (SINGLETON_SLICES[s.key]) setPath(state, SINGLETON_SLICES[s.key], s.value); });
  }
  function collectAll(state) {
    const d = diffState(state, { records: {}, settings: {} });
    return { records: d.upserts, settings: d.settings };
  }
  return { ARRAY_SLICES, SINGLETON_SLICES, getPath, setPath, hashRecord, ensureIds, diffState, commitMaps,
    mapsFromServer, applyRemoteRecord, applyRemoteSetting, replaceFromServer, collectAll };
});
```

- [ ] **Step 4: Run** `node --test tests/` → all PASS.

- [ ] **Step 5: Commit** `git add public/js/sync-diff.js tests && git commit -m "feat: pure sync diff engine with tests"`

---

### Task 4: `cloud.js` (browser glue) + `config.js`

**Files:**
- Create: `public/js/config.js`, `public/js/cloud.js`

**Interfaces (`window.MagtyneCloud`):**
- `boot({ getState, setState, afterRemoteApply, gid })` → Promise. Shows login gate when signed out; on session: loads members, full pull (or bootstrap push when server empty), subscribes realtime.
- `scheduleSync()` — debounced 600 ms delta push; serialized; re-runs if dirty.
- `isReady()`, `status()` → `'local'|'syncing'|'online'|'offline'|'error'`, `lastError`.
- `me()` → `{ id, name, email, isOwner, role, permissions, must_reset }` or null.
- `members()` → array of member objects; `invites()` → pending invites.
- `invite({ name, email, role, permissions })` → `{ tempPassword, email }`.
- `updateMember(userId, patch)`, `removeMember(userId)`, `cancelInvite(id)`, `setPassword(pw)`, `signOut()`.
- `renderPill()` updates `#cloud-status-pill`.
- `onMembersChanged(cb)`.

- [ ] **Step 1: `config.js`** (values from `get_project_url` + `get_publishable_keys`, prefer `sb_publishable_…`):

```js
window.MAGTYNE_CONFIG = {
  supabaseUrl: 'https://xwgjmplamqymfrddhrrd.supabase.co',
  supabaseKey: 'REPLACE_WITH_PUBLISHABLE_KEY',
  workspaceName: 'magtyne'
};
```

- [ ] **Step 2: `cloud.js`** — full implementation (login gate uses `.cloud-wizard` markup already styled in index.html; check the class names `cloud-wizard`, `cloud-wizard-card`, `cloud-wizard-actions`, `btn-primary`, `btn-ghost` exist at lines ~6600-6700 before writing):

```js
/* magtyne engine · cloud glue · auth gate, pull, delta push, realtime, team */
(function () {
  const D = window.MagtyneSyncDiff;
  const CFG = window.MAGTYNE_CONFIG || {};
  const MAP_KEY = 'magtyne-sync-maps-v1';
  const LAST_KEY = 'magtyne-sync-last-v1';
  let sb = null, session = null, member = null, workspaceId = null;
  let maps = { records: {}, settings: {} };
  let membersCache = [], invitesCache = [];
  let hooks = { getState: () => window.state, setState: null, afterRemoteApply: null, gid: () => 'id_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36) };
  let status = 'local', lastError = null, lastSyncAt = null;
  let timer = null, inFlight = false, dirty = false, channel = null;
  const memberListeners = [];

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function loadMaps() { try { const r = localStorage.getItem(MAP_KEY); if (r) maps = JSON.parse(r); lastSyncAt = localStorage.getItem(LAST_KEY) || null; } catch (e) { maps = { records: {}, settings: {} }; } }
  function saveMaps() { try { localStorage.setItem(MAP_KEY, JSON.stringify(maps)); if (lastSyncAt) localStorage.setItem(LAST_KEY, lastSyncAt); } catch (e) {} }
  function setStatus(s, err) { status = s; lastError = err || null; renderPill(); }
  function memberFromRow(r) { return r ? { id: r.user_id, name: r.name || r.email, email: r.email, role: r.role, isOwner: r.role === 'owner', permissions: r.permissions || [], must_reset: !!r.must_reset } : null; }

  function renderPill() {
    const el = document.getElementById('cloud-status-pill'); if (!el) return;
    const map = { local: ['', 'local only', 'not signed in'], syncing: ['online', 'syncing', 'pushing changes'], online: ['online', 'synced', 'live · ' + (member ? member.email : '')], offline: ['offline', 'offline', 'changes queue until you are back online'], error: ['offline', 'sync error', lastError || 'retrying'] };
    const [cls, label, title] = map[status] || map.local;
    el.className = 'cloud-status-pill ' + cls; el.innerHTML = '<span class="dot"></span>' + esc(label); el.title = title;
  }

  /* ---------- login gate ---------- */
  function showGate(kind, msg) {
    let el = document.getElementById('mt-login');
    if (!el) { el = document.createElement('div'); el.id = 'mt-login'; el.className = 'cloud-wizard'; document.body.appendChild(el); }
    document.body.classList.add('mt-locked');
    const body = kind === 'reset' ? `
      <h2>set your password</h2>
      <p class="subtitle">you signed in with a temporary password · pick a real one to keep going.</p>
      <label>new password</label><input type="password" id="mt-pw1" placeholder="8+ characters"/>
      <label>again</label><input type="password" id="mt-pw2" placeholder="same password"/>
      <div id="mt-msg" class="helper">${esc(msg || '')}</div>
      <div class="cloud-wizard-actions"><button class="btn-primary" id="mt-reset-go">save password</button><button class="btn-ghost" id="mt-signout">sign out</button></div>`
    : kind === 'noworkspace' ? `
      <h2>no workspace yet</h2>
      <p class="subtitle">${esc(msg || 'your account is not part of a magtyne workspace · ask your admin for an invite.')}</p>
      <div class="cloud-wizard-actions"><button class="btn-ghost" id="mt-signout">sign out</button></div>`
    : `
      <h2>magtyne idea engine</h2>
      <p class="subtitle">sign in with your team account · invite-only.</p>
      <label>email</label><input type="email" id="mt-email" autocomplete="username" placeholder="you@magtyne.com"/>
      <label>password</label><input type="password" id="mt-pass" autocomplete="current-password" placeholder="your password"/>
      <div id="mt-msg" class="helper">${esc(msg || '')}</div>
      <div class="cloud-wizard-actions"><button class="btn-primary" id="mt-login-go">sign in</button></div>`;
    el.innerHTML = `<div class="cloud-wizard-card">${body}</div>`;
    const go = document.getElementById('mt-login-go'); if (go) go.onclick = doLogin;
    const rs = document.getElementById('mt-reset-go'); if (rs) rs.onclick = doReset;
    const so = document.getElementById('mt-signout'); if (so) so.onclick = signOut;
    el.querySelectorAll('input').forEach(i => i.addEventListener('keydown', e => { if (e.key === 'Enter') (go || rs) && (go || rs).click(); }));
    const first = el.querySelector('input'); if (first) first.focus();
  }
  function hideGate() { const el = document.getElementById('mt-login'); if (el) el.remove(); document.body.classList.remove('mt-locked'); }
  function gateMsg(t) { const m = document.getElementById('mt-msg'); if (m) m.textContent = t; }
  async function doLogin() {
    const email = (document.getElementById('mt-email').value || '').trim(); const password = document.getElementById('mt-pass').value || '';
    if (!email || !password) return gateMsg('email + password required');
    gateMsg('signing in...');
    const { data, error } = await sb.auth.signInWithPassword({ email, password });
    if (error) return gateMsg(error.message.toLowerCase());
    session = data.session; await afterSignIn();
  }
  async function doReset() {
    const a = document.getElementById('mt-pw1').value, b = document.getElementById('mt-pw2').value;
    if (a.length < 8) return gateMsg('8+ characters please'); if (a !== b) return gateMsg('passwords do not match');
    const { error } = await sb.auth.updateUser({ password: a }); if (error) return gateMsg(error.message.toLowerCase());
    await sb.from('workspace_members').update({ must_reset: false }).eq('user_id', session.user.id);
    member.must_reset = false; hideGate(); await enterWorkspace();
  }
  async function signOut() {
    try { await sb.auth.signOut(); } catch (e) {}
    try { localStorage.removeItem('magtyne-idea-engine-v2'); localStorage.removeItem(MAP_KEY); localStorage.removeItem(LAST_KEY); } catch (e) {}
    location.reload();
  }

  /* ---------- session → workspace ---------- */
  async function loadMe() {
    const { data, error } = await sb.from('workspace_members').select('*').eq('user_id', session.user.id).limit(1).maybeSingle();
    if (error) throw error;
    member = memberFromRow(data); workspaceId = data ? data.workspace_id : null;
  }
  async function afterSignIn() {
    try { await loadMe(); } catch (e) { return showGate('login', 'could not load your workspace · ' + e.message.toLowerCase()); }
    if (!member) return showGate('noworkspace');
    if (member.must_reset) return showGate('reset');
    hideGate(); await enterWorkspace();
  }
  async function enterWorkspace() {
    const state = hooks.getState();
    if (!state.currentUser && member) { state.currentUser = member.name; }
    await refreshMembers();
    await fullPull();
    subscribe();
    window.addEventListener('online', () => { setStatus('online'); catchUp().then(scheduleSync); });
    window.addEventListener('offline', () => setStatus('offline'));
    setStatus(navigator.onLine ? 'online' : 'offline');
    if (hooks.afterRemoteApply) hooks.afterRemoteApply();
  }

  /* ---------- pull ---------- */
  async function pageAll(build) {
    const out = []; const size = 1000;
    for (let from = 0; ; from += size) {
      const { data, error } = await build().range(from, from + size - 1);
      if (error) throw error; out.push(...(data || [])); if (!data || data.length < size) break;
    }
    return out;
  }
  async function fullPull() {
    const state = hooks.getState();
    const rows = await pageAll(() => sb.from('records').select('slice,id,data,updated_at').eq('workspace_id', workspaceId).is('deleted_at', null).order('updated_at', { ascending: true }));
    const settings = await pageAll(() => sb.from('workspace_settings').select('key,value,updated_at').eq('workspace_id', workspaceId).order('key'));
    if (rows.length === 0 && settings.length === 0) {
      // empty workspace: this browser's snapshot becomes the initial cloud state
      D.ensureIds(state, hooks.gid);
      maps = { records: {}, settings: {} }; saveMaps();
      await pushNow(); return;
    }
    D.replaceFromServer(state, rows, settings);
    maps = D.mapsFromServer(rows, settings);
    lastSyncAt = new Date().toISOString(); saveMaps();
    try { localStorage.setItem('magtyne-idea-engine-v2', JSON.stringify(state)); } catch (e) {}
    if (hooks.afterRemoteApply) hooks.afterRemoteApply();
  }
  async function catchUp() {
    if (!lastSyncAt) return fullPull();
    const state = hooks.getState();
    const rows = await pageAll(() => sb.from('records').select('slice,id,data,deleted_at,updated_at').eq('workspace_id', workspaceId).gt('updated_at', lastSyncAt).order('updated_at', { ascending: true }));
    const settings = await pageAll(() => sb.from('workspace_settings').select('key,value,updated_at').eq('workspace_id', workspaceId).gt('updated_at', lastSyncAt));
    let changed = 0;
    rows.forEach(r => { if (D.applyRemoteRecord(state, maps, r.slice, r.id, r.data, !!r.deleted_at) === 'applied') changed++; });
    settings.forEach(s => { if (D.applyRemoteSetting(state, maps, s.key, s.value) === 'applied') changed++; });
    if (rows.length || settings.length) { lastSyncAt = new Date().toISOString(); saveMaps(); }
    if (changed) { try { localStorage.setItem('magtyne-idea-engine-v2', JSON.stringify(state)); } catch (e) {} if (hooks.afterRemoteApply) hooks.afterRemoteApply(); }
  }

  /* ---------- push ---------- */
  function scheduleSync() {
    if (!isReady()) return;
    clearTimeout(timer); timer = setTimeout(pushNow, 600);
  }
  async function pushNow() {
    if (!isReady()) return;
    if (inFlight) { dirty = true; return; }
    inFlight = true; dirty = false;
    const state = hooks.getState();
    try {
      D.ensureIds(state, hooks.gid);
      const d = D.diffState(state, maps);
      if (d.upserts.length || d.deletes.length || d.settings.length) {
        setStatus('syncing');
        const applied = { records: [], settings: [] };
        const now = new Date().toISOString();
        const rows = d.upserts.map(u => ({ workspace_id: workspaceId, slice: u.slice, id: u.id, data: u.data, deleted_at: null }))
          .concat(d.deletes.map(x => ({ workspace_id: workspaceId, slice: x.slice, id: x.id, data: {}, deleted_at: now })));
        for (let i = 0; i < rows.length; i += 200) {
          const chunk = rows.slice(i, i + 200);
          const { error } = await sb.from('records').upsert(chunk, { onConflict: 'workspace_id,slice,id' });
          if (error) throw error;
          chunk.forEach(r => applied.records.push({ slice: r.slice, id: r.id }));
        }
        if (d.settings.length) {
          const { error } = await sb.from('workspace_settings').upsert(d.settings.map(s => ({ workspace_id: workspaceId, key: s.key, value: s.value })), { onConflict: 'workspace_id,key' });
          if (error) throw error;
          d.settings.forEach(s => applied.settings.push(s.key));
        }
        maps = D.commitMaps(maps, d.nextMaps, applied);
        lastSyncAt = new Date().toISOString(); saveMaps();
      }
      setStatus(navigator.onLine ? 'online' : 'offline');
    } catch (e) {
      console.error('[cloud] push failed', e);
      setStatus(navigator.onLine ? 'error' : 'offline', String(e.message || e));
      setTimeout(() => { if (isReady()) scheduleSync(); }, 15000);
    }
    inFlight = false;
    if (dirty) scheduleSync();
  }

  /* ---------- realtime ---------- */
  function subscribe() {
    if (channel) { try { sb.removeChannel(channel); } catch (e) {} }
    const state = hooks.getState();
    let flushTimer = null, touched = false;
    const flush = () => { if (!touched) return; touched = false; try { localStorage.setItem('magtyne-idea-engine-v2', JSON.stringify(state)); } catch (e) {} if (hooks.afterRemoteApply) hooks.afterRemoteApply(); };
    channel = sb.channel('ws-' + workspaceId)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'records', filter: 'workspace_id=eq.' + workspaceId }, p => {
        const r = p.new; if (!r || !r.slice) return;
        if (D.applyRemoteRecord(state, maps, r.slice, r.id, r.data, !!r.deleted_at) === 'applied') { touched = true; clearTimeout(flushTimer); flushTimer = setTimeout(flush, 150); }
        lastSyncAt = r.updated_at || lastSyncAt; saveMaps();
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'workspace_settings', filter: 'workspace_id=eq.' + workspaceId }, p => {
        const r = p.new; if (!r || !r.key) return;
        if (D.applyRemoteSetting(state, maps, r.key, r.value) === 'applied') { touched = true; clearTimeout(flushTimer); flushTimer = setTimeout(flush, 150); }
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'workspace_members', filter: 'workspace_id=eq.' + workspaceId }, () => refreshMembers())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'workspace_invites', filter: 'workspace_id=eq.' + workspaceId }, () => refreshMembers())
      .subscribe(s => { if (s === 'SUBSCRIBED') catchUp().catch(() => {}); });
  }

  /* ---------- team ---------- */
  async function refreshMembers() {
    const { data: m } = await sb.from('workspace_members').select('*').eq('workspace_id', workspaceId).order('joined_at');
    const { data: inv } = await sb.from('workspace_invites').select('id,email,name,role,created_at').eq('workspace_id', workspaceId).is('accepted_at', null).order('created_at');
    membersCache = (m || []).map(memberFromRow); invitesCache = inv || [];
    const mine = (m || []).find(r => r.user_id === session.user.id); if (mine) member = memberFromRow(mine);
    memberListeners.forEach(cb => { try { cb(); } catch (e) {} });
  }
  async function invite(p) {
    const { data, error } = await sb.functions.invoke('team-invite', { body: { email: p.email, name: p.name, role: p.role, permissions: p.permissions || [] } });
    if (error) { let msg = error.message; try { const j = await error.context.json(); if (j && j.error) msg = j.error; } catch (e) {} throw new Error(msg); }
    if (data && data.error) throw new Error(data.error);
    await refreshMembers(); return data;
  }
  async function updateMember(userId, patch) { const { error } = await sb.from('workspace_members').update(patch).eq('workspace_id', workspaceId).eq('user_id', userId); if (error) throw error; await refreshMembers(); }
  async function removeMember(userId) { const { error } = await sb.from('workspace_members').delete().eq('workspace_id', workspaceId).eq('user_id', userId); if (error) throw error; await refreshMembers(); }
  async function cancelInvite(id) { const { error } = await sb.from('workspace_invites').delete().eq('id', id); if (error) throw error; await refreshMembers(); }
  async function setPassword(pw) { const { error } = await sb.auth.updateUser({ password: pw }); if (error) throw error; }

  /* ---------- boot ---------- */
  function isReady() { return !!(sb && session && workspaceId && member && !member.must_reset); }
  async function boot(h) {
    Object.assign(hooks, h || {});
    if (!CFG.supabaseUrl || !CFG.supabaseKey || !window.supabase) { setStatus('local'); return; }
    sb = window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseKey, { auth: { persistSession: true, autoRefreshToken: true } });
    loadMaps();
    sb.auth.onAuthStateChange((evt, s) => { if (evt === 'SIGNED_OUT') { session = null; showGate('login'); } else if (s) session = s; });
    const { data: { session: s } } = await sb.auth.getSession();
    if (!s) { showGate('login'); return; }
    session = s; await afterSignIn();
  }

  window.MagtyneCloud = { boot, scheduleSync, isReady, status: () => status, lastError: () => lastError, me: () => member,
    members: () => membersCache, invites: () => invitesCache, invite, updateMember, removeMember, cancelInvite, setPassword, signOut,
    renderPill, onMembersChanged: cb => memberListeners.push(cb), fullPull, catchUp };
})();
```

- [ ] **Step 3: Add the lock style** to index.html `<style>` (near `.cloud-wizard` rules, ~line 6600): `body.mt-locked > *:not(#mt-login) { visibility: hidden; }` and `#mt-login { visibility: visible; }`. (Only rule added; it hides the engine behind the gate.)

- [ ] **Step 4: Syntax check** `node --check public/js/cloud.js` → OK.

- [ ] **Step 5: Commit** `git add public/js && git commit -m "feat: cloud glue (auth gate, pull, delta push, realtime, team api)"`

---

### Task 5: Wire the engine (`public/index.html`)

**Files:**
- Modify: `public/index.html` at the anchors below (line numbers from the unmodified file; re-grep before each edit).

**Interfaces:**
- Consumes `window.MagtyneCloud` (Task 4), `MagtyneSyncDiff` (Task 3).
- Keeps globals used by the rest of the engine: `currentUser()`, `hasPermission()`, `isOwnerlessMode()`, `renderUsersView(c)`, `renderHeaderUserPill()`, `isCloudReady()`, `pushCloudState()`, `updateCloudStatusPill()`, `openCloudWizard()`.

- [ ] **Step 1: Script tags** — replace line 8918 `<script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.js" defer></script>` with:

```html
<script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.js"></script>
<script src="js/config.js"></script>
<script src="js/sync-diff.js"></script>
<script src="js/cloud.js"></script>
```

- [ ] **Step 2: `MAGTYNE_NAME`** — insert before line 9667 `const CATEGORIES = [`:

```js
  const MAGTYNE_NAME = 'magtyne'; // default customer/project for internal work
```

- [ ] **Step 3: Replace the adapter** — delete from the comment block starting `// The engine works fully offline.` (line 9834) through `window.closeCloudWizard = closeCloudWizard;` (line 10273) and insert:

```js
  /* =================== CLOUD SHIM · delegates to js/cloud.js =================== */
  function isCloudReady() { return !!(window.MagtyneCloud && MagtyneCloud.isReady()); }
  function pushCloudState() { if (window.MagtyneCloud) MagtyneCloud.scheduleSync(); }
  function updateCloudStatusPill() { if (window.MagtyneCloud) MagtyneCloud.renderPill(); }
  function openCloudWizard() { switchView('users'); }
  window.openCloudWizard = openCloudWizard;
```

- [ ] **Step 4: Replace the users/auth block** — delete from `function currentUser() {` (line 20747) through the end of `bulkPermission` (ends at `}` after `toast(\`${section} permissions ...\`)` ~line 20999) and the header pill renderer (the function containing `document.getElementById('header-user-pill')`, ~21004-21019; read it first to get its exact name and keep the name). Insert:

```js
  function currentUser() { return (window.MagtyneCloud && MagtyneCloud.me()) || null; }
  function isOwnerlessMode() { return !currentUser(); }
  function hasPermission(perm) {
    const u = currentUser(); if (!u) return false;
    if (u.isOwner || u.role === 'admin' || (u.permissions || []).includes('*')) return true;
    return (u.permissions || []).includes(perm);
  }
  function signOutUser() { if (window.MagtyneCloud) MagtyneCloud.signOut(); }

  function mtModal(inner) {
    const wrap = document.createElement('div'); wrap.className = 'modal-overlay';
    wrap.innerHTML = `<div class="cust-form-card" style="max-width:520px; margin:8vh auto;" onclick="event.stopPropagation()">${inner}</div>`;
    wrap.onclick = () => wrap.remove(); document.body.appendChild(wrap); return wrap;
  }
  function openInviteModal() {
    const wrap = mtModal(`
      <h3 class="cust-form-title">+ add teammate</h3>
      <label>name</label><input type="text" id="inv-name" placeholder="first last"/>
      <label>email</label><input type="email" id="inv-email" placeholder="them@magtyne.com"/>
      <label>role</label>
      <select id="inv-role"><option value="member">member · limited by permissions</option><option value="admin">admin · everything</option></select>
      <div id="inv-msg" style="color:var(--text-soft); font-size:12px; margin-top:8px;"></div>
      <div style="display:flex; gap:8px; margin-top:14px;">
        <button class="btn-primary" id="inv-go">create account</button>
        <button class="btn-ghost" onclick="this.closest('.modal-overlay').remove()">cancel</button>
      </div>`);
    wrap.querySelector('#inv-go').onclick = async () => {
      const name = wrap.querySelector('#inv-name').value.trim(), email = wrap.querySelector('#inv-email').value.trim(), role = wrap.querySelector('#inv-role').value;
      const msg = wrap.querySelector('#inv-msg'); if (!email) { msg.textContent = 'email required'; return; }
      msg.textContent = 'creating account...';
      try {
        const r = await MagtyneCloud.invite({ name, email, role, permissions: role === 'admin' ? ['*'] : ['edit_customers', 'view_invoices', 'view_proposals', 'view_contracts'] });
        wrap.querySelector('.cust-form-card').innerHTML = `
          <h3 class="cust-form-title">account ready</h3>
          <p style="font-size:13px; color:var(--text-soft);">share these once · they will be asked to set their own password on first sign in.</p>
          <label>email</label><input type="text" readonly value="${escape(r.email)}"/>
          <label>temporary password</label><input type="text" readonly id="inv-temp" value="${escape(r.tempPassword)}"/>
          <div style="display:flex; gap:8px; margin-top:14px;">
            <button class="btn-primary" onclick="navigator.clipboard.writeText(document.getElementById('inv-temp').value); toast('copied')">copy password</button>
            <button class="btn-ghost" onclick="this.closest('.modal-overlay').remove(); renderView();">done</button>
          </div>`;
      } catch (e) { msg.textContent = String(e.message || e).toLowerCase(); }
    };
  }
  function openConfirmModal(text, onYes) {
    const wrap = mtModal(`<h3 class="cust-form-title">${escape(text)}</h3>
      <div style="display:flex; gap:8px; margin-top:14px;"><button class="btn-danger" id="cf-yes">yes · do it</button><button class="btn-ghost" onclick="this.closest('.modal-overlay').remove()">cancel</button></div>`);
    wrap.querySelector('#cf-yes').onclick = () => { wrap.remove(); onYes(); };
  }
  function openPasswordModal() {
    const wrap = mtModal(`<h3 class="cust-form-title">change password</h3>
      <label>new password</label><input type="password" id="pw-1" placeholder="8+ characters"/>
      <label>again</label><input type="password" id="pw-2"/>
      <div id="pw-msg" style="color:var(--text-soft); font-size:12px; margin-top:8px;"></div>
      <div style="display:flex; gap:8px; margin-top:14px;"><button class="btn-primary" id="pw-go">save</button><button class="btn-ghost" onclick="this.closest('.modal-overlay').remove()">cancel</button></div>`);
    wrap.querySelector('#pw-go').onclick = async () => {
      const a = wrap.querySelector('#pw-1').value, b = wrap.querySelector('#pw-2').value, msg = wrap.querySelector('#pw-msg');
      if (a.length < 8) { msg.textContent = '8+ characters please'; return; } if (a !== b) { msg.textContent = 'passwords do not match'; return; }
      try { await MagtyneCloud.setPassword(a); wrap.remove(); toast('password updated'); } catch (e) { msg.textContent = String(e.message || e).toLowerCase(); }
    };
  }
  async function togglePermission(userId, perm) {
    const u = MagtyneCloud.members().find(x => x.id === userId); if (!u) return;
    if (u.isOwner) { toast('owner has all permissions'); return; }
    const set = new Set(u.permissions || []); set.has(perm) ? set.delete(perm) : set.add(perm);
    try { await MagtyneCloud.updateMember(userId, { permissions: [...set] }); renderView(); } catch (e) { toast('could not update · ' + String(e.message || e).toLowerCase()); }
  }
  async function bulkPermission(userId, section, turnOn) {
    const u = MagtyneCloud.members().find(x => x.id === userId); if (!u) return;
    const inSec = PERMISSION_LIST.filter(p => p.section === section).map(p => p.id);
    const set = new Set(u.permissions || []); inSec.forEach(p => turnOn ? set.add(p) : set.delete(p));
    try { await MagtyneCloud.updateMember(userId, { permissions: [...set] }); renderView(); toast(`${section} permissions ${turnOn ? 'granted' : 'revoked'} for ${u.name}`); } catch (e) { toast('could not update'); }
  }
  function deleteUser(userId) {
    const u = MagtyneCloud.members().find(x => x.id === userId); if (!u || u.isOwner) return;
    openConfirmModal('remove ' + u.name + ' from the workspace? they lose access immediately.', async () => {
      try { await MagtyneCloud.removeMember(userId); renderView(); toast('removed'); } catch (e) { toast('could not remove'); }
    });
  }
  function cancelInvite(id) { MagtyneCloud.cancelInvite(id).then(() => { renderView(); toast('invite cancelled'); }).catch(() => toast('could not cancel')); }

  function renderUsersView(c) {
    const cur = currentUser();
    if (!cur) { c.innerHTML = `<div class="toolbar"><h1>team <span class="grad-text">access</span></h1></div><div class="cust-empty">sign in to manage the team.</div>`; return; }
    const canManage = hasPermission('manage_users');
    const members = MagtyneCloud.members(), invites = MagtyneCloud.invites();
    c.innerHTML = `
      <div class="toolbar">
        <h1>team <span class="grad-text">access</span></h1>
        <div class="spacer"></div>
        ${canManage ? '<button class="btn-primary" onclick="openInviteModal()">+ add teammate</button>' : ''}
        <button class="btn-ghost" onclick="openPasswordModal()">change password</button>
        <button class="btn-ghost" onclick="signOutUser()">sign out · ${escape(cur.name)}</button>
      </div>
      ${!canManage ? '<div class="cust-empty">you do not have permission to manage users. ask an owner.</div>' : `
        ${invites.length ? `<div class="cust-form-card" style="margin-bottom:14px;"><h3 class="cust-form-title">pending · ${invites.length}</h3>
          ${invites.map(i => `<div style="display:flex; align-items:center; gap:10px; font-size:13px; padding:6px 0;"><span>${escape(i.name || i.email)}</span><span style="color:var(--text-soft);">${escape(i.email)} · ${escape(i.role)}</span><span class="spacer"></span><button class="btn-sm btn-ghost" onclick="cancelInvite('${i.id}')">cancel</button></div>`).join('')}
        </div>` : ''}
        <div class="user-grid">${members.map(u => renderUserCard(u, cur)).join('')}</div>
      `}`;
  }
```

Then keep the existing `renderUserCard` body but change two things inside it: replace the `changeUserPassword('${u.id}')` button with nothing when `!isMe` and with `onclick="openPasswordModal()"` when `isMe`; remove the `makeOwner` button. Keep the permission checkboxes exactly as they are (they call `togglePermission`/`bulkPermission`, now cloud-backed).

Header pill renderer: keep the function name found at ~21004; body becomes:

```js
    const wrap = document.getElementById('header-user-pill'); if (!wrap) return;
    const cur = currentUser();
    if (!cur) { wrap.innerHTML = ''; return; }
    wrap.innerHTML = `<button class="theme-toggle" onclick="switchView('users')" title="signed in as ${escape(cur.name)}">${avatar(cur.name)}<span style="font-size:12px;">${escape(cur.name.split(/\s+/)[0])}</span></button>`;
```

- [ ] **Step 5: `state.users` leftovers** — line ~24966 (`if (state.team.members.length === 0 && (state.users || []).length > 0)`): change the source to `MagtyneCloud.members()`:

```js
    if (state.team.members.length === 0 && window.MagtyneCloud && MagtyneCloud.members().length > 0) {
      state.team.members = MagtyneCloud.members().map(u => ({
```
(keep the rest of that mapping unchanged). Grep `state.users` afterwards → 0 hits; grep `hashPassword|addNewUser|changeUserPassword|makeOwner|signInUser` → 0 hits (delete any remaining callers such as the `makeOwner` function body if still present).

- [ ] **Step 6: Boot** — replace lines 29234-29242 (`const bootCloudWhenReady = ...` through `updateCloudStatusPill();`) with:

```js
  if (window.MagtyneCloud) {
    MagtyneCloud.boot({
      getState: () => state,
      gid: gid,
      afterRemoteApply: () => { try { refreshAll(); } catch (e) { console.error(e); } }
    }).catch(e => console.error('[cloud] boot', e));
    MagtyneCloud.onMembersChanged(() => { try { if (typeof renderHeaderUserPill === 'function') renderHeaderUserPill(); if (currentView === 'users') renderView(); } catch (e) {} });
  }
```
(`renderHeaderUserPill` = the real name of the header pill function from Step 4.)

- [ ] **Step 7: Welcome modal** — in the init block (~29210) change `if (!state.currentUser) { setTimeout(() => showWelcomeModal() ...` to only fire when cloud is not configured: `if (!state.currentUser && !(window.MAGTYNE_CONFIG && MAGTYNE_CONFIG.supabaseKey)) {` — signed-in users get their name from the member row.

- [ ] **Step 8: Syntax check** — extract the main script and run `node --check`:
`sed -n '/^<script>$/,/^<\/script>$/p' public/index.html | sed '1d;$d' > "$SCRATCH/eng.js" && node --check "$SCRATCH/eng.js"` → OK. Then `grep -nE "\b(prompt|confirm|alert)\(" public/index.html | wc -l` must be lower than 98 and none inside the replaced blocks.

- [ ] **Step 9: Local smoke** — `python -m http.server 8765 --directory public`, Playwright: load `/` → login gate visible, engine hidden (`body.mt-locked`), no page errors. Sign in with owner temp password → reset gate → set password (use the same temp password again is NOT allowed by our 8+ rule? it is 21 chars, allowed; use a new one `Magtyne-2026-engine!` stored in scratchpad) → dashboard renders with sample data → pill says `synced`. `execute_sql`: `select slice, count(*) from records group by slice` shows rows.

- [ ] **Step 10: Commit** `git add public/index.html && git commit -m "feat: wire engine to cloud (login gate, cloud-backed team access, MAGTYNE_NAME fix)"`

---

### Task 6: Vercel deploy + e2e

**Files:**
- Create: `vercel.json`, `tests/e2e.js`

- [ ] **Step 1: `vercel.json`**

```json
{
  "cleanUrls": true,
  "trailingSlash": false,
  "headers": [
    { "source": "/(.*)", "headers": [
      { "key": "X-Frame-Options", "value": "SAMEORIGIN" },
      { "key": "X-Content-Type-Options", "value": "nosniff" },
      { "key": "Referrer-Policy", "value": "strict-origin-when-cross-origin" } ] },
    { "source": "/", "headers": [ { "key": "Cache-Control", "value": "public, max-age=60, must-revalidate" } ] },
    { "source": "/index.html", "headers": [ { "key": "Cache-Control", "value": "public, max-age=60, must-revalidate" } ] },
    { "source": "/js/(.*)", "headers": [ { "key": "Cache-Control", "value": "public, max-age=60, must-revalidate" } ] }
  ]
}
```

- [ ] **Step 2: Deploy** — `deploy_to_vercel` with `name: magtyne-engine`, `teamId: team_F4CXoPLXZpuil07nt0yhg0aF`, `target: production`, `projectSettings: { framework: null, buildCommand: null, installCommand: null, outputDirectory: "public" }`, files = `vercel.json` + everything under `public/` (fonts/pngs base64). Record the production URL.

- [ ] **Step 3: `tests/e2e.js`** (plain node + playwright; env `ENGINE_URL`, `ENGINE_EMAIL`, `ENGINE_PASSWORD`):

```js
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const URL = process.env.ENGINE_URL, EMAIL = process.env.ENGINE_EMAIL, PASS = process.env.ENGINE_PASSWORD;
async function login(page) {
  await page.goto(URL, { waitUntil: 'load' });
  await page.waitForSelector('#mt-email', { timeout: 15000 });
  await page.fill('#mt-email', EMAIL); await page.fill('#mt-pass', PASS); await page.click('#mt-login-go');
  await page.waitForFunction(() => !document.body.classList.contains('mt-locked'), null, { timeout: 20000 });
  await page.waitForFunction(() => document.querySelector('#cloud-status-pill')?.textContent.includes('synced'), null, { timeout: 20000 });
}
(async () => {
  const browser = await chromium.launch();
  const A = await (await browser.newContext()).newPage(), B = await (await browser.newContext()).newPage();
  const errs = []; [A, B].forEach(p => p.on('pageerror', e => errs.push(e.message)));
  await login(A); await login(B);
  const title = 'e2e idea ' + Date.now();
  await A.evaluate(t => { state.ideas.push(normalizeIdea({ id: gid(), title: t, summary: '', status: 'queued', priority: 3, time: 3, categories: [], tags: [], assignees: [], createdAt: Date.now() })); save(); }, title);
  await B.waitForFunction(t => state.ideas.some(i => i.title === t), title, { timeout: 10000 });
  await A.evaluate(t => { state.ideas = state.ideas.filter(i => i.title !== t); save(); }, title);
  await B.waitForFunction(t => !state.ideas.some(i => i.title === t), title, { timeout: 10000 });
  await A.context().setOffline(true);
  await A.evaluate(t => { state.context = t; save(); }, 'offline note ' + title);
  await A.waitForTimeout(1500);
  await A.context().setOffline(false);
  await B.waitForFunction(t => state.context === t, 'offline note ' + title, { timeout: 20000 });
  const C = await (await browser.newContext()).newPage();
  await C.goto(URL); await C.waitForSelector('#mt-email'); await C.fill('#mt-email', 'nobody@example.com'); await C.fill('#mt-pass', 'wrongwrong'); await C.click('#mt-login-go');
  await C.waitForFunction(() => document.querySelector('#mt-msg')?.textContent.includes('invalid'), null, { timeout: 10000 });
  assert.deepEqual(errs, []);
  console.log('E2E PASS'); await browser.close();
})().catch(e => { console.error('E2E FAIL', e); process.exit(1); });
```

- [ ] **Step 4: Run** `ENGINE_URL=<prod url> ENGINE_EMAIL=magtyne@gmail.com ENGINE_PASSWORD=<current pw> node tests/e2e.js` → `E2E PASS`. Screenshot the signed-in dashboard for the report.

- [ ] **Step 5: Security advisors** `get_advisors` security + performance → resolve anything ERROR level introduced by this schema.

- [ ] **Step 6: Commit** `git add vercel.json tests/e2e.js && git commit -m "feat: vercel config + two-browser realtime e2e"`

---

### Task 7: Docs

**Files:**
- Create: `README.md`, `DEPLOY.md`; Modify: `CLAUDE.md`; Delete: nothing (NETLIFY/SUPABASE guides were not copied).

- [ ] **Step 1: README.md** — what the app is, the three pages (`/`, `/growth-tracker`, `/style-guide`), local dev (`python -m http.server 8765 --directory public`), tests (`node --test tests/`, `node tests/e2e.js`), repo layout.
- [ ] **Step 2: DEPLOY.md** — Supabase project ref, Vercel project, how to redeploy (`deploy_to_vercel` or `vercel deploy --prod` after `vercel link`), how to add a teammate (team access → + add teammate), the one manual step: Supabase dashboard → Authentication → URL configuration → Site URL = production URL (enables password-reset emails), and how to rotate the publishable key (`config.js`).
- [ ] **Step 3: CLAUDE.md** — update "File map", "Boot sequence" (auth gate + pull), replace "Supabase adapter layer" notes with `cloud.js` + `sync-diff.js` description, note `state.users` is gone and `currentUser()` comes from `MagtyneCloud.me()`.
- [ ] **Step 4: Commit** `git add README.md DEPLOY.md CLAUDE.md && git commit -m "docs: readme, deploy guide, claude.md for the live app"`
