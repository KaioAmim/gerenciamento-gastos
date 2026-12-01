create table if not exists public.finora_user_data (
  user_id uuid primary key references auth.users (id) on delete cascade,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.finora_user_data enable row level security;

revoke all on table public.finora_user_data from anon, authenticated;
grant select, insert, update, delete on table public.finora_user_data to authenticated;

drop policy if exists "Users can manage their own Finora data" on public.finora_user_data;
create policy "Users can manage their own Finora data"
  on public.finora_user_data
  for all
  to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

do $$
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    execute 'create publication supabase_realtime';
  end if;
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'finora_user_data'
  ) then
    execute 'alter publication supabase_realtime add table public.finora_user_data';
  end if;
end
$$;
