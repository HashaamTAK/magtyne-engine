-- magtyne engine · schema v1
-- one jsonb-backed records table for every array slice, key/value settings for singletons,
-- workspace membership with rls, invite-only signup trigger, realtime publication.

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
       and (role in ('owner','admin') or permissions ? 'manage_users' or permissions ? '*')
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

-- keep updated_at / updated_by honest
create or replace function public.touch_updated_at()
  returns trigger language plpgsql set search_path = public as $$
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
