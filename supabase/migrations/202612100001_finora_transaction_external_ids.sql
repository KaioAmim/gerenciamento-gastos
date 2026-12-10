create table if not exists public.finora_transaction_external_ids (
  user_id uuid not null references auth.users (id) on delete cascade,
  external_id text not null,
  transaction_id text not null,
  updated_at timestamptz not null default now(),
  constraint finora_transaction_external_ids_user_external_unique unique (user_id, external_id)
);

alter table public.finora_transaction_external_ids enable row level security;

revoke all on table public.finora_transaction_external_ids from anon, authenticated;
grant select, insert, update on table public.finora_transaction_external_ids to authenticated;

drop policy if exists "Users can manage their own Open Finance transaction IDs" on public.finora_transaction_external_ids;
create policy "Users can manage their own Open Finance transaction IDs"
  on public.finora_transaction_external_ids
  for all
  to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
