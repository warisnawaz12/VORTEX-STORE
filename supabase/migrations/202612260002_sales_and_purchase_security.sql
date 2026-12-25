-- VORTEX STORE: secure purchases, immutable sales ledger, and protected catalog/profile writes.
-- Owner access is bound to Supabase Auth app_metadata.vortex_role = "owner".
begin;

create or replace function public.is_vortex_owner()
returns boolean
language sql stable security definer
set search_path = pg_catalog
as $$
  select coalesce(auth.jwt()->'app_metadata'->>'vortex_role', '') = 'owner';
$$;
revoke all on function public.is_vortex_owner() from public;
grant execute on function public.is_vortex_owner() to authenticated;

create table if not exists public.store_orders (
  id uuid primary key default gen_random_uuid(),
  client_request_id uuid not null,
  customer_user_id uuid not null references auth.users(id) on delete restrict,
  buyer_username text not null,
  buyer_email text not null,
  buyer_role text not null check (buyer_role in ('customer','reseller')),
  product_id integer not null,
  product_title text not null,
  product_meta text not null,
  platform text not null,
  panel_name text not null,
  duration text not null,
  delivered_key text not null,
  amount numeric(18,6) not null check (amount >= 0),
  status text not null default 'fulfilled' check (status in ('fulfilled','refunded','cancelled')),
  created_at timestamptz not null default now(),
  expires_at timestamptz
);
create index if not exists store_orders_created_at_idx on public.store_orders(created_at desc);
create index if not exists store_orders_customer_idx on public.store_orders(customer_user_id, created_at desc);
create unique index if not exists store_orders_request_unique on public.store_orders(customer_user_id, client_request_id);

alter table public.store_orders enable row level security;
drop policy if exists "Customers can read own orders" on public.store_orders;
drop policy if exists "Owner can read all orders" on public.store_orders;
create policy "Customers can read own orders" on public.store_orders
for select to authenticated using (auth.uid() = customer_user_id);
create policy "Owner can read all orders" on public.store_orders
for select to authenticated using (public.is_vortex_owner());
revoke all on public.store_orders from public, anon, authenticated;
grant select on public.store_orders to authenticated;

-- Keep profile data private and make wallet/role fields server-managed.
drop policy if exists "Read profiles" on public.profiles;
drop policy if exists "Update profiles" on public.profiles;
drop policy if exists "Insert profiles" on public.profiles;
create policy "Read own profile or owner" on public.profiles
for select to authenticated using (auth.uid() = id or public.is_vortex_owner());
create policy "Update own bio only" on public.profiles
for update to authenticated using (auth.uid() = id) with check (auth.uid() = id);
create policy "Insert own profile" on public.profiles
for insert to authenticated with check (auth.uid() = id);
revoke all on public.profiles from public, anon, authenticated;
grant select on public.profiles to authenticated;
grant insert (id, username, email, referral_code, bio, dealer_requested) on public.profiles to authenticated;
grant update (bio) on public.profiles to authenticated;

alter table public.profiles alter column role set default 'member';

alter table public.profiles add column if not exists telegram_username text;

create or replace function public.request_vortex_reseller(p_telegram text)
returns void language plpgsql security definer
set search_path = pg_catalog, public
as $$
begin
  if auth.uid() is null then raise exception 'Sign in required'; end if;
  update public.profiles
     set dealer_requested = true,
         telegram_username = case when coalesce(trim(p_telegram),'') = '' then telegram_username else left(trim(p_telegram), 100) end
   where id = auth.uid();
  if not found then raise exception 'Profile not found'; end if;
end;
$$;
revoke all on function public.request_vortex_reseller(text) from public, anon;
grant execute on function public.request_vortex_reseller(text) to authenticated;

create or replace function public.set_vortex_reseller_role(p_user_id uuid, p_role text)
returns void language plpgsql security definer
set search_path = pg_catalog, public
as $$
begin
  if not public.is_vortex_owner() then raise exception 'Owner authorization required'; end if;
  if p_role not in ('member','dealer') then raise exception 'Invalid role'; end if;
  update public.profiles set role = p_role, dealer_requested = false where id = p_user_id;
  if not found then raise exception 'User profile not found'; end if;
end;
$$;
revoke all on function public.set_vortex_reseller_role(uuid,text) from public, anon;
grant execute on function public.set_vortex_reseller_role(uuid,text) to authenticated;

-- One transaction: lock inventory and wallet, debit once, consume one key, and write the audit ledger.
drop function if exists public.purchase_store_key(integer,text,text,text);
create or replace function public.purchase_store_key(
  p_request_id uuid,
  p_product_id integer,
  p_platform text,
  p_panel_name text,
  p_duration text
)
returns jsonb language plpgsql security definer
set search_path = pg_catalog, public
as $$
declare
  v_uid uuid := auth.uid();
  v_profile public.profiles%rowtype;
  v_catalog public.store_catalog%rowtype;
  v_items jsonb;
  v_slot jsonb;
  v_updated_slot jsonb;
  v_pool jsonb;
  v_pool_key text;
  v_price_text text;
  v_price numeric(18,6);
  v_key text;
  v_title text;
  v_category text;
  v_meta text;
  v_role text;
  v_buyer_role text;
  v_days integer;
  v_now_ms bigint;
  v_exp_ms bigint;
  v_order_id uuid;
  v_purchases jsonb;
  v_existing_order public.store_orders%rowtype;
begin
  if v_uid is null then raise exception 'Please sign in to purchase'; end if;
  if p_request_id is null then raise exception 'Missing purchase request ID'; end if;
  if p_platform not in ('iOS','Android') or p_duration not in ('1 Day','7 Days','30 Days','30 Days Warranty') then
    raise exception 'Invalid purchase selection';
  end if;
  select * into v_profile from public.profiles where id = v_uid for update;
  if not found then raise exception 'Account profile not found'; end if;
  v_role := coalesce(v_profile.role, 'member');
  if v_role not in ('member','dealer','reseller') then raise exception 'This account cannot purchase keys'; end if;
  v_buyer_role := case when v_role in ('dealer','reseller') then 'reseller' else 'customer' end;

  select * into v_existing_order from public.store_orders
   where customer_user_id = v_uid and client_request_id = p_request_id;
  if found then
    select items into v_items from public.store_catalog where id = 1;
    return jsonb_build_object(
      'success',true,'orderId',v_existing_order.id,'title',v_existing_order.product_title,
      'meta',v_existing_order.product_meta,'key',v_existing_order.delivered_key,
      'duration',v_existing_order.duration,'purchasedAt',floor(extract(epoch from v_existing_order.created_at)*1000)::bigint,
      'expiresAt',case when v_existing_order.expires_at is null then null else floor(extract(epoch from v_existing_order.expires_at)*1000)::bigint end,
      'amount',v_existing_order.amount,'newBalance',coalesce(v_profile.balance,0),
      'purchases',coalesce(v_profile.purchases,'[]'::jsonb),'catalogItems',v_items,
      'buyerRole',v_existing_order.buyer_role
    );
  end if;

  select * into v_catalog from public.store_catalog where id = 1 for update;
  if not found or jsonb_typeof(v_catalog.items) <> 'array' then raise exception 'Store inventory is unavailable'; end if;
  v_items := v_catalog.items;
  select x.item into v_slot from jsonb_array_elements(v_items) as x(item)
   where x.item->>'id' = p_product_id::text limit 1;
  if v_slot is null then raise exception 'Product is unavailable'; end if;
  v_title := v_slot->>'title';
  v_category := coalesce(v_slot->>'category','games');
  if v_category = 'certs' then
    if p_platform <> 'iOS' or p_duration <> '30 Days Warranty' then raise exception 'Invalid certificate selection'; end if;
    v_pool_key := 'iOS::Certificate';
    v_meta := v_title || ' • iOS • 30 Days Warranty';
  else
    if (coalesce(v_slot->'platforms','[]'::jsonb) ? p_platform) is false then raise exception 'Platform unavailable'; end if;
    if not exists (
      select 1 from jsonb_array_elements(coalesce(v_slot->'panels','[]'::jsonb)) as p(panel)
      where (
        (jsonb_typeof(p.panel) = 'string' and p.panel #>> '{}' = p_panel_name and p_platform = 'iOS')
        or
        (jsonb_typeof(p.panel) = 'object' and coalesce(p.panel->>'platform','iOS') = p_platform and p.panel->>'name' = p_panel_name)
      )
    ) then raise exception 'Panel unavailable'; end if;
    v_pool_key := p_platform || '::' || p_panel_name;
    v_meta := v_title || ' • ' || p_platform || ' • ' || p_panel_name || ' • ' || p_duration;
  end if;

  if v_buyer_role = 'reseller' then
    v_price_text := coalesce(v_slot->'resellerPrices'->>p_duration, v_slot->'resellerPrices'->>'1 Day');
  end if;
  v_price_text := coalesce(v_price_text, v_slot->'prices'->>p_duration);
  if v_buyer_role = 'reseller' then
    v_price_text := coalesce(v_price_text, v_slot->>'resellerPrice');
  end if;
  v_price_text := coalesce(v_price_text, v_slot->>'price');
  if v_price_text is null or v_price_text like '%--%' then raise exception 'This product is not priced yet'; end if;
  v_price_text := regexp_replace(v_price_text, '[^0-9.]', '', 'g');
  if v_price_text = '' then raise exception 'Invalid product price'; end if;
  v_price := v_price_text::numeric;
  if v_price <= 0 then raise exception 'Invalid product price'; end if;
  if coalesce(v_profile.balance,0) < v_price then raise exception 'Insufficient balance'; end if;

  v_pool := v_slot #> array['keyPool',v_pool_key,p_duration];
  if jsonb_typeof(v_pool) <> 'array' or jsonb_array_length(v_pool) = 0 then raise exception 'Out of stock'; end if;
  v_key := v_pool->>0;
  if coalesce(v_key,'') = '' then raise exception 'Invalid inventory key'; end if;

  v_days := case when p_duration like '30%' then 30 when p_duration like '7%' then 7 else 1 end;
  v_now_ms := floor(extract(epoch from clock_timestamp()) * 1000)::bigint;
  v_exp_ms := v_now_ms + (v_days::bigint * 86400000);
  v_order_id := gen_random_uuid();

  v_updated_slot := jsonb_set(v_slot, array['keyPool',v_pool_key,p_duration], v_pool - 0, false);
  select jsonb_agg(case when item->>'id' = p_product_id::text then v_updated_slot else item end order by ord)
    into v_items
    from jsonb_array_elements(v_items) with ordinality as x(item,ord);
  update public.store_catalog set items = v_items, updated_at = now() where id = 1;

  update public.profiles
     set balance = coalesce(balance,0) - v_price,
         purchases = coalesce(purchases,'[]'::jsonb) || jsonb_build_array(jsonb_build_object(
           'orderId',v_order_id,'title',v_title,'meta',v_meta,'key',v_key,
           'duration',p_duration,'purchasedAt',v_now_ms,'expiresAt',v_exp_ms
         ))
   where id = v_uid
   returning purchases into v_purchases;

  insert into public.store_orders (
    id, client_request_id, customer_user_id, buyer_username, buyer_email, buyer_role,
    product_id, product_title, product_meta, platform, panel_name,
    duration, delivered_key, amount, status, expires_at
  ) values (
    v_order_id, p_request_id, v_uid, coalesce(v_profile.username,v_profile.email), v_profile.email, v_buyer_role,
    p_product_id, v_title, v_meta, p_platform, coalesce(p_panel_name,'Certificate'),
    p_duration, v_key, v_price, 'fulfilled', to_timestamp(v_exp_ms::numeric / 1000)
  );

  return jsonb_build_object(
    'success',true,'orderId',v_order_id,'title',v_title,'meta',v_meta,'key',v_key,
    'duration',p_duration,'purchasedAt',v_now_ms,'expiresAt',v_exp_ms,
    'amount',v_price,'newBalance',coalesce(v_profile.balance,0)-v_price,
    'purchases',v_purchases,'catalogItems',v_items,'buyerRole',v_buyer_role
  );
end;
$$;
revoke all on function public.purchase_store_key(uuid,integer,text,text,text) from public, anon;
grant execute on function public.purchase_store_key(uuid,integer,text,text,text) to authenticated;

-- Only authenticated owners may replace the public catalog through the Edge Function.
revoke all on public.store_catalog from public, anon, authenticated;
grant select on public.store_catalog to anon, authenticated;

-- Privileged Edge Functions use the service role only after server-side authorization.
-- Grant the minimum table rights required for Owner profile/catalog upserts.
grant select, insert, update on public.profiles to service_role;
grant select, insert, update on public.store_catalog to service_role;

commit;
