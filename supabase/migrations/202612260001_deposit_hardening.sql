-- VORTEX STORE deposit hardening
-- Run once in Supabase SQL Editor after reviewing the project backup.
-- This migration intentionally does not modify profiles policies or purchase logic.

begin;

alter table public.deposits enable row level security;

drop policy if exists "Users can check deposits" on public.deposits;
drop policy if exists "Users can record own deposit" on public.deposits;
drop policy if exists "Users can read own deposits" on public.deposits;

create policy "Users can read own deposits"
on public.deposits
for select
to authenticated
using (auth.uid() = user_id);

revoke all on table public.deposits from public, anon, authenticated;
grant select on table public.deposits to authenticated;

create or replace function public.credit_verified_deposit(
  p_user_id uuid,
  p_network text,
  p_txid text,
  p_amount numeric
)
returns table (credited_amount numeric, new_balance numeric)
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_balance numeric;
begin
  if p_user_id is null
     or p_network not in ('TRC20', 'BEP20')
     or p_txid is null
     or length(p_txid) < 64
     or p_amount is null
     or p_amount < 1 then
    raise exception 'Invalid verified deposit payload';
  end if;

  insert into public.deposits (txid, user_id, network, amount)
  values (lower(p_txid), p_user_id, p_network, p_amount);

  update public.profiles
     set balance = coalesce(balance, 0) + p_amount
   where id = p_user_id
   returning balance into v_balance;

  if not found then
    raise exception 'User profile not found';
  end if;

  return query select p_amount, v_balance;
end;
$$;

revoke all on function public.credit_verified_deposit(uuid, text, text, numeric)
from public, anon, authenticated;
grant execute on function public.credit_verified_deposit(uuid, text, text, numeric)
to service_role;

commit;
