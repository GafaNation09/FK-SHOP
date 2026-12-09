-- Additive ProwlPay checkout foundation. Does not delete or rewrite existing customer/order data.
-- Payment initiation remains disabled until PROWLPAY_LIVE_CHECKOUT_ENABLED=true is explicitly set.

begin;

alter table public.payment_transactions
  add column if not exists checkout_idempotency_key text,
  add column if not exists merchant_reference text,
  add column if not exists provider_transaction_id text,
  add column if not exists mpesa_receipt text;

create unique index if not exists payment_transactions_checkout_idempotency_key_uidx
  on public.payment_transactions (checkout_idempotency_key)
  where checkout_idempotency_key is not null;
create unique index if not exists payment_transactions_merchant_reference_uidx
  on public.payment_transactions (merchant_reference)
  where merchant_reference is not null;

alter table public.orders
  add column if not exists guest_access_token_hash text,
  add column if not exists inventory_reserved boolean not null default false;

alter table public.order_items
  add column if not exists reserved_stock_quantity integer not null default 0,
  add column if not exists reserved_availability_status text;

create table if not exists public.prowlpay_webhook_events (
  event_id text primary key check (char_length(event_id) between 1 and 200),
  event_type text not null check (event_type in ('payment.success', 'payment.failed', 'payment.pending')),
  merchant_reference text,
  processing_result text not null default 'received' check (processing_result in ('received', 'processed', 'duplicate', 'unmatched', 'mismatch', 'ignored')),
  created_at timestamptz not null default now(),
  processed_at timestamptz
);
create index if not exists prowlpay_webhook_events_created_idx
  on public.prowlpay_webhook_events (created_at desc);
alter table public.prowlpay_webhook_events enable row level security;
revoke all on table public.prowlpay_webhook_events from public, anon, authenticated;
grant all on table public.prowlpay_webhook_events to service_role;

-- All RPCs below are service-role-only; customer writes remain impossible from a browser session.
create or replace function public.create_prowlpay_checkout(
  p_idempotency_key text,
  p_user_id uuid,
  p_customer_name text,
  p_customer_email text,
  p_customer_telephone text,
  p_shipping_address jsonb,
  p_items jsonb,
  p_guest_access_token_hash text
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
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception using errcode = '42501', message = 'Service role required';
  end if;
  if p_idempotency_key !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' then
    raise exception using errcode = '22023', message = 'Invalid checkout request key';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_idempotency_key, 0));
  select t.id, t.order_id, t.status, t.provider_reference, t.merchant_reference, o.order_reference, t.amount_kes, o.user_id, o.guest_access_token_hash
    into v_existing
    from public.payment_transactions t join public.orders o on o.id = t.order_id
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

  -- Lock all requested product rows while validating trusted price/availability/stock.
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
      from public.products p where p.id = v_product_id for update;
    if not found or v_product.status <> 'published' or v_product.base_price_kes is null
       or v_product.base_price_kes < 1 or v_product.base_price_kes > 100000000 or v_product.requires_quote
       or not ('ready_made' = any(v_product.ordering_modes))
       or v_product.availability_status not in ('available', 'limited_stock')
       or (v_product.stock_quantity is not null and v_product.stock_quantity < v_quantity) then
      raise exception using errcode = 'P0001', message = 'A cart item is no longer available at the requested quantity';
    end if;
    v_subtotal := v_subtotal + (v_product.base_price_kes * v_quantity);
    select image_url into v_photo from public.product_images
      where product_id = v_product_id order by is_main desc, sort_order asc limit 1;
    v_normalized := v_normalized || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'product_id', v_product.id, 'product_name', v_product.name, 'product_slug', v_product.slug,
      'photo_url', v_photo, 'quantity', v_quantity, 'unit_price_kes', v_product.base_price_kes,
      'line_total_kes', v_product.base_price_kes * v_quantity,
      'reserved_stock_quantity', case when v_product.stock_quantity is null then 0 else v_quantity end,
      'reserved_availability_status', case when v_product.stock_quantity is null then null else v_product.availability_status end
    ));
  end loop;

  v_merchant_reference := 'K' || pg_catalog.upper(pg_catalog.substr(pg_catalog.replace(gen_random_uuid()::text, '-', ''), 1, 11));
  insert into public.orders (
    user_id, payment_status, currency_code, subtotal_kes, delivery_fee_kes, total_kes,
    customer_name, customer_email, customer_telephone, shipping_address,
    guest_access_token_hash, inventory_reserved
  ) values (
    p_user_id, 'pending', 'KES', v_subtotal, v_delivery_fee, v_subtotal + v_delivery_fee,
    pg_catalog.btrim(p_customer_name), pg_catalog.lower(pg_catalog.btrim(p_customer_email)),
    p_customer_telephone, p_shipping_address, case when p_user_id is null then p_guest_access_token_hash else null end, true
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
      update public.products set stock_quantity = stock_quantity - (v_item->>'quantity')::integer,
        availability_status = case when stock_quantity - (v_item->>'quantity')::integer = 0 then 'out_of_stock' else availability_status end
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
revoke all on function public.create_prowlpay_checkout(text, uuid, text, text, text, jsonb, jsonb, text) from public, anon, authenticated;
grant execute on function public.create_prowlpay_checkout(text, uuid, text, text, text, jsonb, jsonb, text) to service_role;

create or replace function public.claim_prowlpay_initiation(p_transaction_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare v_count integer;
begin
  if coalesce(auth.role(), '') <> 'service_role' then raise exception using errcode = '42501', message = 'Service role required'; end if;
  update public.payment_transactions set status = 'processing'
   where id = p_transaction_id and provider = 'ProwlPay M-Pesa STK' and status = 'pending'
     and provider_reference is null;
  get diagnostics v_count = row_count;
  return v_count = 1;
end;
$$;
revoke all on function public.claim_prowlpay_initiation(uuid) from public, anon, authenticated;
grant execute on function public.claim_prowlpay_initiation(uuid) to service_role;

create or replace function public.record_prowlpay_initiation(
  p_transaction_id uuid, p_provider_reference text, p_result text
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare v_payment public.payment_transactions%rowtype;
begin
  if coalesce(auth.role(), '') <> 'service_role' then raise exception using errcode = '42501', message = 'Service role required'; end if;
  select * into v_payment from public.payment_transactions where id = p_transaction_id for update;
  if not found then raise exception using errcode = 'P0002', message = 'Payment transaction not found'; end if;
  if v_payment.status in ('paid', 'failed', 'cancelled', 'refunded', 'partially_refunded', 'revoked') then return; end if;
  if p_result = 'accepted' and p_provider_reference is not null and char_length(p_provider_reference) between 1 and 200 then
    update public.payment_transactions set status = 'requires_action', provider_reference = p_provider_reference where id = p_transaction_id;
  elsif p_result = 'rejected' then
    update public.payment_transactions set status = 'failed' where id = p_transaction_id and status <> 'paid';
    update public.orders set payment_status = 'failed' where id = v_payment.order_id and payment_status <> 'paid';
    update public.products p set stock_quantity = p.stock_quantity + i.reserved_stock_quantity,
      availability_status = case when p.availability_status = 'out_of_stock' then coalesce(i.reserved_availability_status, 'available') else p.availability_status end
      from public.order_items i where i.order_id = v_payment.order_id and i.product_id = p.id and i.reserved_stock_quantity > 0;
    update public.order_items set reserved_stock_quantity = 0, reserved_availability_status = null where order_id = v_payment.order_id;
    update public.orders set inventory_reserved = false where id = v_payment.order_id;
  end if;
end;
$$;
revoke all on function public.record_prowlpay_initiation(uuid, text, text) from public, anon, authenticated;
grant execute on function public.record_prowlpay_initiation(uuid, text, text) to service_role;

create or replace function public.record_prowlpay_event(
  p_event_id text, p_event_type text, p_merchant_reference text, p_provider_transaction_id text,
  p_amount bigint, p_currency text, p_mpesa_receipt text
) returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_payment public.payment_transactions%rowtype;
  v_inserted integer;
begin
  if coalesce(auth.role(), '') <> 'service_role' then raise exception using errcode = '42501', message = 'Service role required'; end if;
  if p_event_id is null or char_length(p_event_id) not between 1 and 200
     or p_event_type not in ('payment.success', 'payment.failed', 'payment.pending') then
    raise exception using errcode = '22023', message = 'Invalid provider event';
  end if;
  insert into public.prowlpay_webhook_events(event_id, event_type, merchant_reference)
  values (p_event_id, p_event_type, p_merchant_reference)
  on conflict (event_id) do nothing;
  get diagnostics v_inserted = row_count;
  if v_inserted = 0 then return 'duplicate'; end if;

  select * into v_payment from public.payment_transactions
    where merchant_reference = p_merchant_reference and provider = 'ProwlPay M-Pesa STK' for update;
  if not found then
    update public.prowlpay_webhook_events set processing_result = 'unmatched', processed_at = now() where event_id = p_event_id;
    return 'unmatched';
  end if;
  if p_amount is null or p_amount <> v_payment.amount_kes or p_currency <> 'KES' then
    update public.prowlpay_webhook_events set processing_result = 'mismatch', processed_at = now() where event_id = p_event_id;
    return 'mismatch';
  end if;

  if p_event_type = 'payment.success' then
    update public.payment_transactions set status = 'paid',
      provider_transaction_id = coalesce(p_provider_transaction_id, provider_transaction_id),
      mpesa_receipt = coalesce(p_mpesa_receipt, mpesa_receipt)
      where id = v_payment.id;
    update public.orders set payment_status = 'paid', inventory_reserved = false where id = v_payment.order_id;
  elsif p_event_type = 'payment.failed' and v_payment.status <> 'paid' then
    update public.payment_transactions set status = 'failed',
      provider_transaction_id = coalesce(p_provider_transaction_id, provider_transaction_id),
      mpesa_receipt = coalesce(p_mpesa_receipt, mpesa_receipt) where id = v_payment.id;
    update public.orders set payment_status = 'failed' where id = v_payment.order_id and payment_status <> 'paid';
    update public.products p set stock_quantity = p.stock_quantity + i.reserved_stock_quantity,
      availability_status = case when p.availability_status = 'out_of_stock' then coalesce(i.reserved_availability_status, 'available') else p.availability_status end
      from public.order_items i where i.order_id = v_payment.order_id and i.product_id = p.id and i.reserved_stock_quantity > 0;
    update public.order_items set reserved_stock_quantity = 0, reserved_availability_status = null where order_id = v_payment.order_id;
    update public.orders set inventory_reserved = false where id = v_payment.order_id;
  elsif p_event_type = 'payment.pending' and v_payment.status not in ('paid', 'failed', 'refunded', 'partially_refunded', 'revoked') then
    update public.payment_transactions set status = 'processing',
      provider_transaction_id = coalesce(p_provider_transaction_id, provider_transaction_id)
      where id = v_payment.id;
  end if;
  update public.prowlpay_webhook_events set processing_result = 'processed', processed_at = now() where event_id = p_event_id;
  return 'processed';
end;
$$;
revoke all on function public.record_prowlpay_event(text, text, text, text, bigint, text, text) from public, anon, authenticated;
grant execute on function public.record_prowlpay_event(text, text, text, text, bigint, text, text) to service_role;

create or replace function public.get_prowlpay_guest_order_status(p_order_id uuid, p_token_hash text)
returns jsonb
language sql
security definer
stable
set search_path = ''
as $$
  select pg_catalog.jsonb_build_object(
    'order_reference', o.order_reference, 'order_status', o.order_status, 'payment_status', o.payment_status,
    'total_kes', o.total_kes, 'currency_code', o.currency_code,
    'payment_transactions', coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'status', t.status, 'provider_reference', t.provider_reference,
      'provider_transaction_id', t.provider_transaction_id, 'mpesa_receipt', t.mpesa_receipt,
      'amount_kes', t.amount_kes, 'created_at', t.created_at
    ) order by t.created_at desc) from public.payment_transactions t where t.order_id = o.id), '[]'::jsonb)
  )
  from public.orders o where o.id = p_order_id and o.user_id is null
    and o.guest_access_token_hash = p_token_hash;
$$;
revoke all on function public.get_prowlpay_guest_order_status(uuid, text) from public, anon, authenticated;
grant execute on function public.get_prowlpay_guest_order_status(uuid, text) to service_role;

-- Public guest checkout is protected by an atomic server-side per-IP token bucket.
create table if not exists public.prowlpay_checkout_rate_limits (
  client_key_hash text primary key check (client_key_hash ~ '^[0-9a-f]{64}$'),
  window_started_at timestamptz not null,
    request_count integer not null check (request_count between 1 and 6),
  updated_at timestamptz not null default now()
);
create index if not exists prowlpay_checkout_rate_limits_updated_idx
  on public.prowlpay_checkout_rate_limits (updated_at);
alter table public.prowlpay_checkout_rate_limits enable row level security;
revoke all on table public.prowlpay_checkout_rate_limits from public, anon, authenticated;
grant all on table public.prowlpay_checkout_rate_limits to service_role;

create or replace function public.consume_prowlpay_checkout_rate_limit(p_client_key_hash text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare v_count integer;
begin
  if coalesce(auth.role(), '') <> 'service_role' then raise exception using errcode = '42501', message = 'Service role required'; end if;
  if p_client_key_hash !~ '^[0-9a-f]{64}$' then raise exception using errcode = '22023', message = 'Invalid rate-limit key'; end if;
  insert into public.prowlpay_checkout_rate_limits(client_key_hash, window_started_at, request_count)
  values (p_client_key_hash, now(), 1)
  on conflict (client_key_hash) do update set
    window_started_at = case when public.prowlpay_checkout_rate_limits.window_started_at < now() - interval '1 hour' then now() else public.prowlpay_checkout_rate_limits.window_started_at end,
    request_count = case when public.prowlpay_checkout_rate_limits.window_started_at < now() - interval '1 hour' then 1 else least(public.prowlpay_checkout_rate_limits.request_count + 1, 6) end,
    updated_at = now()
  returning request_count into v_count;
  return v_count <= 5;
end;
$$;
revoke all on function public.consume_prowlpay_checkout_rate_limit(text) from public, anon, authenticated;
grant execute on function public.consume_prowlpay_checkout_rate_limit(text) to service_role;

commit;
