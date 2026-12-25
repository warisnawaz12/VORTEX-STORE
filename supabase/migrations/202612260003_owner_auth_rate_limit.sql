-- VORTEX STORE: persistent, atomic throttling for the public Owner Studio token endpoint.
-- Apply only after a recoverable production backup has been created.

begin;

create table if not exists public.vortex_owner_auth_rate_limits (
  scope text not null check (scope in ('ip', 'token')),
  fingerprint text not null check (length(fingerprint) = 64),
  window_start timestamptz not null,
  attempts integer not null check (attempts > 0),
  primary key (scope, fingerprint, window_start)
);

alter table public.vortex_owner_auth_rate_limits enable row level security;
revoke all on public.vortex_owner_auth_rate_limits from public, anon, authenticated;

create or replace function public.consume_vortex_owner_auth_attempt(
  p_ip_hash text,
  p_token_hash text
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_window timestamptz;
  v_ip_attempts integer;
  v_token_attempts integer;
begin
  if p_ip_hash is null or length(p_ip_hash) <> 64
     or p_token_hash is null or length(p_token_hash) <> 64 then
    return false;
  end if;

  v_window := to_timestamp(floor(extract(epoch from clock_timestamp()) / 900) * 900);

  insert into public.vortex_owner_auth_rate_limits(scope, fingerprint, window_start, attempts)
  values ('ip', p_ip_hash, v_window, 1)
  on conflict (scope, fingerprint, window_start)
  do update set attempts = public.vortex_owner_auth_rate_limits.attempts + 1
  returning attempts into v_ip_attempts;

  insert into public.vortex_owner_auth_rate_limits(scope, fingerprint, window_start, attempts)
  values ('token', p_token_hash, v_window, 1)
  on conflict (scope, fingerprint, window_start)
  do update set attempts = public.vortex_owner_auth_rate_limits.attempts + 1
  returning attempts into v_token_attempts;

  delete from public.vortex_owner_auth_rate_limits
   where window_start < clock_timestamp() - interval '2 days';

  return v_ip_attempts <= 8 and v_token_attempts <= 20;
end;
$$;

revoke all on function public.consume_vortex_owner_auth_attempt(text, text)
from public, anon, authenticated;
grant execute on function public.consume_vortex_owner_auth_attempt(text, text)
to service_role;

commit;
