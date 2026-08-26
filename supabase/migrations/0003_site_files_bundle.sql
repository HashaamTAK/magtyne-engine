-- site bundle store: the deploy pipeline uploads the static site here (owner/admin), vercel's build fetches it (public read).
-- everything in here is served publicly by vercel anyway, so public read leaks nothing new.
create table if not exists public.site_files (
  path text primary key,
  encoding text not null default 'utf8',      -- utf8 | base64
  content text not null,
  sha256 text not null,
  bytes integer not null default 0,
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id)
);
alter table public.site_files enable row level security;
drop policy if exists site_files_read on public.site_files;
create policy site_files_read on public.site_files for select using (true);
drop policy if exists site_files_write on public.site_files;
create policy site_files_write on public.site_files for all
  using (exists (select 1 from public.workspace_members m where m.user_id = auth.uid() and (m.role in ('owner','admin') or m.permissions ? '*')))
  with check (exists (select 1 from public.workspace_members m where m.user_id = auth.uid() and (m.role in ('owner','admin') or m.permissions ? '*')));
drop trigger if exists site_files_touch on public.site_files;
create trigger site_files_touch before insert or update on public.site_files
  for each row execute procedure public.touch_updated_at();
