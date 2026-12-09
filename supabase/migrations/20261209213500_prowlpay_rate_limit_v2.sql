-- Additive, local-review-only ProwlPay rate-limit redesign.
-- Uses separate keyed hashes for customer/session and source IP, and checks idempotency
-- and trusted product/delivery validation before consuming limits. No customer records
-- or existing rate-limit rows are changed by this migration itself.
begin;

create table if not exists public.prowlpay_checkout_rate_limits_v2 (
  scope text not null check (scope in ('customer_session', 'ip')),
  key_hash text not null check (key_hash ~ '^[0-9a-f]{64}$'),
  window_started_at timestamptz not null,
  request_count integer not null check (request_count between 1 and 101),
  updated_at timestamptz not null default now(),
  primary key (scope, key_hash)
);
create index if not exists prowlpay_checkout_rate_limits_v2_updated_idx
  on public.prowlpay_checkout_rate_limits_v2 (updated_at);
alter table public.prowlpay_checkout_rate_limits_v2 enable row level security;
revoke all on table public.prowlpay_checkout_rate_limits_v2 from public, anon, authenticated;
grant all on table public.prowlpay_checkout_rate_limits_v2 to service_role;

-- Returns 'allowed', 'customer_session', or 'ip'. An RPC/SQL error remains an error
-- so the Edge Function can return 503 rather than misreporting an infrastructure failure as 429.
create or replace function public.consume_prowlpay_checkout_limits_v2(
  p_customer_session_hash text,
  p_client_ip_hash text
) returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_session_count integer;
  v_ip_count integer;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception using errcode = '42501', message = 'Service role required';
  end if;
  if p_customer_session_hash !~ '^[0-9a-f]{64}$' or p_client_ip_hash !~ '^[0-9a-f]{64}$' then
    raise exception using errcode = '22023', message = 'Invalid rate-limit key';
  end if;

  -- Keep the shared-IP ceiling much higher than the per-customer/session limit.
  insert into public.prowlpay_checkout_rate_limits_v2(scope, key_hash, window_started_at, request_count, updated_at)
  values ('ip', p_client_ip_hash, v_now, 1, v_now)
  on conflict (scope, key_hash) do update set
    window_started_at = case
      when public.prowlpay_checkout_rate_limits_v2.window_started_at < v_now - interval '1 hour' then v_now
      else public.prowlpay_checkout_rate_limits_v2.window_started_at end,
    request_count = case
      when public.prowlpay_checkout_rate_limits_v2.window_started_at < v_now - interval '1 hour' then 1
      else least(public.prowlpay_checkout_rate_limits_v2.request_count + 1, 101) end,
    updated_at = v_now
  returning request_count into v_ip_count;

  -- Stop creating per-session rows once the shared IP ceiling has been reached.
  if v_ip_count > 100 then
    return 'ip';
  end if;

  insert into public.prowlpay_checkout_rate_limits_v2(scope, key_hash, window_started_at, request_count, updated_at)
  values ('customer_session', p_customer_session_hash, v_now, 1, v_now)
  on conflict (scope, key_hash) do update set
    window_started_at = case
      when public.prowlpay_checkout_rate_limits_v2.window_started_at < v_now - interval '1 hour' then v_now
      else public.prowlpay_checkout_rate_limits_v2.window_started_at end,
    request_count = case
      when public.prowlpay_checkout_rate_limits_v2.window_started_at < v_now - interval '1 hour' then 1
      else least(public.prowlpay_checkout_rate_limits_v2.request_count + 1, 6) end,
    updated_at = v_now
  returning request_count into v_session_count;

  if pg_catalog.random() < 0.01 then
    delete from public.prowlpay_checkout_rate_limits_v2
    where updated_at < v_now - interval '2 days';
  end if;

  if v_session_count > 5 then
    return 'customer_session';
  end if;
  return 'allowed';
end;
$$;
revoke all on function public.consume_prowlpay_checkout_limits_v2(text, text) from public, anon, authenticated;
grant execute on function public.consume_prowlpay_checkout_limits_v2(text, text) to service_role;

-- New RPC preserves the existing create_prowlpay_checkout function for rollback compatibility.
-- Existing idempotency replay is returned before rate-limit consumption. Basic request,
-- delivery and inventory validations also complete before counters are consumed.
create or replace function public.create_prowlpay_checkout_v2(
  p_idempotency_key text,
  p_user_id uuid,
  p_customer_name text,
  p_customer_email text,
  p_customer_telephone text,
  p_shipping_address jsonb,
  p_items jsonb,
  p_guest_access_token_hash text,
  p_customer_session_hash text,
  p_client_ip_hash text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_existing record;
  v_item jsonb;
  v_product record;
  v_normalized jsonb := '[]'::jsonb;
  v_seen uuid[] := array[]::uuid[];
  v_product_id uuid;
  v_quantity integer;
  v_subtotal bigint := 0;
  v_delivery_fee bigint;
  v_order public.orders%rowtype;
  v_payment public.payment_transactions%rowtype;
  v_merchant_reference text;
  v_photo text;
  v_rate_limit_scope text;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception using errcode = '42501', message = 'Service role required';
  end if;
  if p_idempotency_key !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' then
    raise exception using errcode = '22023', message = 'Invalid checkout request key';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_idempotency_key, 0));
  select t.id, t.order_id, t.status, t.provider_reference, t.merchant_reference, o.order_reference,
         t.amount_kes, o.user_id, o.guest_access_token_hash
    into v_existing
    from public.payment_transactions t
    join public.orders o on o.id = t.order_id
    where t.checkout_idempotency_key = p_idempotency_key
    limit 1;
  if found then
    if v_existing.user_id is distinct from p_user_id
       or (p_user_id is null and v_existing.guest_access_token_hash is distinct from p_guest_access_token_hash) then
      raise exception using errcode = '42501', message = 'Checkout request is not authorized';
    end if;
    return pg_catalog.jsonb_build_object(
      'created', false, 'order_id', v_existing.order_id, 'order_reference', v_existing.order_reference,
      'transaction_id', v_existing.id, 'merchant_reference', v_existing.merchant_reference,
      'amount_kes', v_existing.amount_kes, 'payment_status', v_existing.status,
      'provider_reference', v_existing.provider_reference
    );
  end if;

  if p_customer_name is null or char_length(pg_catalog.btrim(p_customer_name)) not between 1 and 160
     or p_customer_email is null or char_length(pg_catalog.btrim(p_customer_email)) not between 3 and 320
     or p_customer_telephone is null or char_length(pg_catalog.btrim(p_customer_telephone)) not between 10 and 20
     or jsonb_typeof(p_shipping_address) <> 'object'
     or jsonb_typeof(p_items) <> 'array'
     or jsonb_array_length(p_items) < 1 or jsonb_array_length(p_items) > 50 then
    raise exception using errcode = '22023', message = 'Checkout details are incomplete or invalid';
  end if;
  if p_user_id is null and (p_guest_access_token_hash is null or p_guest_access_token_hash !~ '^[0-9a-f]{64}$') then
    raise exception using errcode = '22023', message = 'Guest order access token is required';
  end if;
  if p_customer_session_hash is null or p_customer_session_hash !~ '^[0-9a-f]{64}$'
     or p_client_ip_hash is null or p_client_ip_hash !~ '^[0-9a-f]{64}$' then
    raise exception using errcode = '22023', message = 'Checkout rate-limit identity is unavailable';
  end if;

  select case
    when jsonb_typeof(setting_value) = 'number' and (setting_value #>> '{}') ~ '^[0-9]+$'
      then (setting_value #>> '{}')::bigint
    else null
  end into v_delivery_fee
  from public.business_settings
  where setting_key = 'checkout.delivery_fee_kes'
  limit 1;
  if v_delivery_fee is null then
    raise exception using errcode = 'P0001', message = 'Delivery fee is not configured';
  end if;

  -- Lock and validate current published prices, availability and stock before counting an attempt.
  for v_item in select value from jsonb_array_elements(p_items) order by value->>'product_id'
  loop
    if coalesce(v_item->>'product_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
       or coalesce(v_item->>'quantity', '') !~ '^[0-9]{1,2}$' then
      raise exception using errcode = '22023', message = 'Cart contains an invalid product or quantity';
    end if;
    v_product_id := (v_item->>'product_id')::uuid;
    v_quantity := (v_item->>'quantity')::integer;
    if v_quantity < 1 or v_quantity > 99 or v_product_id = any(v_seen) then
      raise exception using errcode = '22023', message = 'Cart contains a duplicate item or invalid quantity';
    end if;
    v_seen := pg_catalog.array_append(v_seen, v_product_id);
    select p.id, p.name, p.slug, p.status, p.base_price_kes, p.stock_quantity,
           p.availability_status, p.ordering_modes, p.requires_quote
      into v_product
      from public.products p
      where p.id = v_product_id
      for update;
    if not found or v_product.status <> 'published' or v_product.base_price_kes is null
       or v_product.base_price_kes < 1 or v_product.base_price_kes > 100000000 or v_product.requires_quote
       or not ('ready_made' = any(v_product.ordering_modes))
       or v_product.availability_status not in ('available', 'limited_stock')
       or (v_product.stock_quantity is not null and v_product.stock_quantity < v_quantity) then
      raise exception using errcode = 'P0001', message = 'A cart item is no longer available at the requested quantity';
    end if;
    v_subtotal := v_subtotal + (v_product.base_price_kes * v_quantity);
    select image_url into v_photo
      from public.product_images
      where product_id = v_product_id
      order by is_main desc, sort_order asc
      limit 1;
    v_normalized := v_normalized || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'product_id', v_product.id, 'product_name', v_product.name, 'product_slug', v_product.slug,
      'photo_url', v_photo, 'quantity', v_quantity, 'unit_price_kes', v_product.base_price_kes,
      'line_total_kes', v_product.base_price_kes * v_quantity,
      'reserved_stock_quantity', case when v_product.stock_quantity is null then 0 else v_quantity end,
      'reserved_availability_status', case when v_product.stock_quantity is null then null else v_product.availability_status end
    ));
  end loop;

  -- Counter failures raise an RPC error (mapped to 503); only actual limit hits return 429.
  v_rate_limit_scope := public.consume_prowlpay_checkout_limits_v2(p_customer_session_hash, p_client_ip_hash);
  if v_rate_limit_scope is distinct from 'allowed' then
    return pg_catalog.jsonb_build_object('rate_limited', true, 'rate_limit_scope', v_rate_limit_scope);
  end if;

  v_merchant_reference := 'K' || pg_catalog.upper(pg_catalog.substr(pg_catalog.replace(gen_random_uuid()::text, '-', ''), 1, 11));
  insert into public.orders (
    user_id, payment_status, currency_code, subtotal_kes, delivery_fee_kes, total_kes,
    customer_name, customer_email, customer_telephone, shipping_address,
    guest_access_token_hash, inventory_reserved
  ) values (
    p_user_id, 'pending', 'KES', v_subtotal, v_delivery_fee, v_subtotal + v_delivery_fee,
    pg_catalog.btrim(p_customer_name), pg_catalog.lower(pg_catalog.btrim(p_customer_email)),
    p_customer_telephone, p_shipping_address,
    case when p_user_id is null then p_guest_access_token_hash else null end, true
  ) returning * into v_order;

  for v_item in select value from jsonb_array_elements(v_normalized)
  loop
    insert into public.order_items (
      order_id, product_id, product_name, product_slug, photo_url, quantity, unit_price_kes,
      line_total_kes, reserved_stock_quantity, reserved_availability_status
    ) values (
      v_order.id, (v_item->>'product_id')::uuid, v_item->>'product_name', v_item->>'product_slug',
      v_item->>'photo_url', (v_item->>'quantity')::integer, (v_item->>'unit_price_kes')::bigint,
      (v_item->>'line_total_kes')::bigint, (v_item->>'reserved_stock_quantity')::integer,
      v_item->>'reserved_availability_status'
    );
    if (v_item->>'reserved_stock_quantity')::integer > 0 then
      update public.products
      set stock_quantity = stock_quantity - (v_item->>'quantity')::integer,
          availability_status = case
            when stock_quantity - (v_item->>'quantity')::integer = 0 then 'out_of_stock'
            else availability_status end
      where id = (v_item->>'product_id')::uuid;
    end if;
  end loop;

  insert into public.payment_transactions (
    order_id, provider, status, amount_kes, currency_code, checkout_idempotency_key, merchant_reference
  ) values (
    v_order.id, 'ProwlPay M-Pesa STK', 'pending', v_order.total_kes, 'KES', p_idempotency_key, v_merchant_reference
  ) returning * into v_payment;
  return pg_catalog.jsonb_build_object(
    'created', true, 'order_id', v_order.id, 'order_reference', v_order.order_reference,
    'transaction_id', v_payment.id, 'merchant_reference', v_merchant_reference,
    'amount_kes', v_order.total_kes, 'payment_status', v_payment.status,
    'delivery_fee_kes', v_delivery_fee
  );
end;
$$;
revoke all on function public.create_prowlpay_checkout_v2(text, uuid, text, text, text, jsonb, jsonb, text, text, text) from public, anon, authenticated;
grant execute on function public.create_prowlpay_checkout_v2(text, uuid, text, text, text, jsonb, jsonb, text, text, text) to service_role;

commit;
