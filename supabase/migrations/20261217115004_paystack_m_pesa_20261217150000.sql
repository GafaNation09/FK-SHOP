-- Additive Paystack M-Pesa support on the established order, payment and inventory tables.
-- ProwlPay rows, event ledger, functions and active history remain untouched for reconciliation.
begin;

create table if not exists public.paystack_webhook_events (
  event_id text primary key check (char_length(event_id) between 1 and 200),
  event_type text not null check (event_type in ('payment.success', 'payment.failed', 'payment.pending')),
  merchant_reference text,
  processing_result text not null default 'received' check (processing_result in ('received', 'processed', 'duplicate', 'unmatched', 'mismatch', 'ignored')),
  created_at timestamptz not null default now(),
  processed_at timestamptz
);
create index if not exists paystack_webhook_events_created_idx on public.paystack_webhook_events (created_at desc);
alter table public.paystack_webhook_events enable row level security;
revoke all on table public.paystack_webhook_events from public, anon, authenticated;
grant all on table public.paystack_webhook_events to service_role;

-- Provider-scoped indexes protect idempotency and prevent one Paystack reference
-- or provider transaction from being attached to multiple orders.
create unique index if not exists paystack_merchant_reference_unique_idx
  on public.payment_transactions (merchant_reference)
  where provider = 'Paystack Kenya M-Pesa STK' and merchant_reference is not null;
create unique index if not exists paystack_checkout_idempotency_unique_idx
  on public.payment_transactions (checkout_idempotency_key)
  where provider = 'Paystack Kenya M-Pesa STK' and checkout_idempotency_key is not null;
create unique index if not exists paystack_provider_transaction_unique_idx
  on public.payment_transactions (provider_transaction_id)
  where provider = 'Paystack Kenya M-Pesa STK' and provider_transaction_id is not null;
create index if not exists paystack_reservation_expiry_idx
  on public.orders (reservation_expires_at) where inventory_reserved = true;
create index if not exists paystack_reconciliation_due_idx
  on public.orders (reconciliation_next_attempt_at) where inventory_reconciliation_required = true;

-- Reuse the existing atomic trusted-pricing checkout and stock locking.
create or replace function public.create_paystack_checkout_v1(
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
  v_is_made_to_order boolean;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception using errcode = '42501', message = 'Service role required';
  end if;
  if p_idempotency_key !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' then
    raise exception using errcode = '22023', message = 'Invalid checkout request key';
  end if;
  if p_customer_session_hash is null or p_customer_session_hash !~ '^[0-9a-f]{64}$'
     or p_client_ip_hash is null or p_client_ip_hash !~ '^[0-9a-f]{64}$' then
    raise exception using errcode = '22023', message = 'Checkout rate-limit identity is unavailable';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_idempotency_key, 0));
  -- Serialize different idempotency keys belonging to one signed-in or guest session.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_customer_session_hash, 1));
  select t.id, t.order_id, t.status, t.provider_reference, t.merchant_reference, o.order_reference,
         t.amount_kes, o.user_id, o.guest_access_token_hash
    into v_existing
    from public.payment_transactions t
    join public.orders o on o.id = t.order_id
    where t.provider = 'Paystack Kenya M-Pesa STK'
      and t.checkout_idempotency_key = p_idempotency_key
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

  select t.id, t.order_id, t.status, t.provider_reference, t.merchant_reference, o.order_reference,
         t.amount_kes, o.user_id, o.guest_access_token_hash
    into v_existing
    from public.payment_transactions t
    join public.orders o on o.id = t.order_id
    where t.provider = 'Paystack Kenya M-Pesa STK'
      and t.status in ('pending', 'processing', 'requires_action')
      and o.user_id is not distinct from p_user_id
      and (p_user_id is not null or o.guest_access_token_hash is not distinct from p_guest_access_token_hash)
    order by t.created_at desc
    limit 1;
  if found then
    return pg_catalog.jsonb_build_object(
      'created', false, 'active_attempt', true, 'order_id', v_existing.order_id,
      'order_reference', v_existing.order_reference, 'transaction_id', v_existing.id,
      'merchant_reference', v_existing.merchant_reference, 'amount_kes', v_existing.amount_kes,
      'payment_status', v_existing.status, 'provider_reference', v_existing.provider_reference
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

  -- Lock and validate current published prices, availability and stock before counting an attempt.
  for v_item in select value from jsonb_array_elements(p_items) order by value->>'product_id'
  loop
    if coalesce(v_item->>'product_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
       or coalesce(v_item->>'quantity', '') !~ '^[0-9]{1,2}$' then
      raise exception using errcode = '22023', message = 'Cart contains an invalid product or quantity';
    end if;
    if v_item ? 'selected_options' and jsonb_typeof(v_item->'selected_options') is distinct from 'object' then
      raise exception using errcode = '22023', message = 'Cart item options are invalid';
    end if;
    v_product_id := (v_item->>'product_id')::uuid;
    v_quantity := (v_item->>'quantity')::integer;
    if v_quantity < 1 or v_quantity > 99 or v_product_id = any(v_seen) then
      raise exception using errcode = '22023', message = 'Cart contains a duplicate item or invalid quantity';
    end if;
    v_seen := pg_catalog.array_append(v_seen, v_product_id);
    select p.id, p.name, p.slug, p.status, p.base_price_kes, p.stock_quantity,
           p.availability_status, p.ordering_modes, p.requires_quote,
           p.colors, p.sizes, p.patterns, p.personalization_options
      into v_product
      from public.products p
      where p.id = v_product_id
      for update;
    v_is_made_to_order := v_product.availability_status = 'made_to_order'
      and 'made_to_order' = any(v_product.ordering_modes);
    if not found or v_product.status <> 'published' or v_product.base_price_kes is null
       or v_product.base_price_kes < 1 or v_product.base_price_kes > 100000000 or v_product.requires_quote
       or not (
         (v_is_made_to_order is true)
         or (
           coalesce(v_is_made_to_order, false) = false
           and 'ready_made' = any(v_product.ordering_modes)
           and v_product.availability_status in ('available', 'limited_stock')
           and (v_product.stock_quantity is null or v_product.stock_quantity >= v_quantity)
         )
       ) then
      raise exception using errcode = 'P0001', message = 'A cart item is no longer available at the requested quantity';
    end if;
    if v_item ? 'selected_options' and exists (
      select 1 from jsonb_each(v_item->'selected_options') option_entry
      where jsonb_typeof(option_entry.value) <> 'string'
        or not case lower(option_entry.key)
          when 'color' then option_entry.value #>> '{}' = any(coalesce(v_product.colors, array[]::text[]))
          when 'colour' then option_entry.value #>> '{}' = any(coalesce(v_product.colors, array[]::text[]))
          when 'colors' then option_entry.value #>> '{}' = any(coalesce(v_product.colors, array[]::text[]))
          when 'size' then option_entry.value #>> '{}' = any(coalesce(v_product.sizes, array[]::text[]))
          when 'sizes' then option_entry.value #>> '{}' = any(coalesce(v_product.sizes, array[]::text[]))
          when 'pattern' then option_entry.value #>> '{}' = any(coalesce(v_product.patterns, array[]::text[]))
          when 'patterns' then option_entry.value #>> '{}' = any(coalesce(v_product.patterns, array[]::text[]))
          when 'personalization' then option_entry.value #>> '{}' = any(coalesce(v_product.personalization_options, array[]::text[]))
          when 'personalization_options' then option_entry.value #>> '{}' = any(coalesce(v_product.personalization_options, array[]::text[]))
          else false
        end
    ) then
      raise exception using errcode = '22023', message = 'A selected product option is not available';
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
      'selected_options', coalesce(v_item->'selected_options', '{}'::jsonb),
      'reserved_stock_quantity', case when v_is_made_to_order or v_product.stock_quantity is null then 0 else v_quantity end,
      'reserved_availability_status', case when v_is_made_to_order or v_product.stock_quantity is null then null else v_product.availability_status end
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

  if v_subtotal + v_delivery_fee > 150000 then
    raise exception using errcode = '22023', message = 'Order total exceeds the Kenya M-Pesa transaction limit';
  end if;

  for v_item in select value from jsonb_array_elements(v_normalized)
  loop
    insert into public.order_items (
      order_id, product_id, product_name, product_slug, photo_url, quantity, unit_price_kes,
      line_total_kes, selected_options, reserved_stock_quantity, reserved_availability_status
    ) values (
      v_order.id, (v_item->>'product_id')::uuid, v_item->>'product_name', v_item->>'product_slug',
      v_item->>'photo_url', (v_item->>'quantity')::integer, (v_item->>'unit_price_kes')::bigint,
      (v_item->>'line_total_kes')::bigint, coalesce(v_item->'selected_options', '{}'::jsonb),
      (v_item->>'reserved_stock_quantity')::integer,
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
    v_order.id, 'Paystack Kenya M-Pesa STK', 'pending', v_order.total_kes, 'KES', p_idempotency_key, v_merchant_reference
  ) returning * into v_payment;
  return pg_catalog.jsonb_build_object(
    'created', true, 'order_id', v_order.id, 'order_reference', v_order.order_reference,
    'transaction_id', v_payment.id, 'merchant_reference', v_merchant_reference,
    'amount_kes', v_order.total_kes, 'payment_status', v_payment.status,
    'delivery_fee_kes', v_delivery_fee
  );
end;
$$;
revoke all on function public.create_paystack_checkout_v1(text, uuid, text, text, text, jsonb, jsonb, text, text, text) from public, anon, authenticated;
grant execute on function public.create_paystack_checkout_v1(text, uuid, text, text, text, jsonb, jsonb, text, text, text) to service_role;

create or replace function public.claim_paystack_initiation_v1(p_transaction_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare v_count integer;
begin
  if coalesce(auth.role(), '') <> 'service_role' then raise exception using errcode = '42501', message = 'Service role required'; end if;
  update public.payment_transactions set status = 'processing', initiation_claimed_at = now()
   where id = p_transaction_id and provider = 'Paystack Kenya M-Pesa STK' and status = 'pending'
     and provider_reference is null and initiation_claimed_at is null;
  get diagnostics v_count = row_count;
  return v_count = 1;
end;
$$;
revoke all on function public.claim_paystack_initiation_v1(uuid) from public, anon, authenticated;
grant execute on function public.claim_paystack_initiation_v1(uuid) to service_role;

create or replace function public.record_paystack_initiation_v1(
  p_transaction_id uuid, p_provider_reference text, p_result text
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare v_payment public.payment_transactions%rowtype;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception using errcode = '42501', message = 'Service role required';
  end if;
  select * into v_payment from public.payment_transactions where id = p_transaction_id for update;
  if not found then raise exception using errcode = 'P0002', message = 'Payment transaction not found'; end if;
  if v_payment.provider <> 'Paystack Kenya M-Pesa STK' then raise exception using errcode = '42501', message = 'Provider mismatch'; end if;
  if v_payment.status in ('paid', 'failed', 'cancelled', 'refunded', 'partially_refunded', 'revoked') then return; end if;
  if p_result = 'accepted' and p_provider_reference is not null and char_length(p_provider_reference) between 1 and 200 then
    update public.payment_transactions set status = 'requires_action', provider_reference = p_provider_reference where id = p_transaction_id;
    update public.orders set reservation_expires_at = now() + interval '30 minutes' where id = v_payment.order_id and inventory_reserved = true;
  elsif p_result = 'rejected' then
    update public.payment_transactions set status = 'failed' where id = p_transaction_id;
    update public.orders set payment_status = 'failed' where id = v_payment.order_id and payment_status <> 'paid';
    perform public.release_payment_reservation_v1(v_payment.order_id, 'Paystack Kenya M-Pesa STK');
  end if;
end;
$$;
revoke all on function public.record_paystack_initiation_v1(uuid, text, text) from public, anon, authenticated;
grant execute on function public.record_paystack_initiation_v1(uuid, text, text) to service_role;

-- Provider-scoped idempotent inventory release, separate from the retained legacy ProwlPay routine.
create or replace function public.release_payment_reservation_v1(p_order_id uuid, p_provider text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_released boolean;
begin
  if coalesce(auth.role(), '') <> 'service_role' then raise exception using errcode = '42501', message = 'Service role required'; end if;
  if p_provider <> 'Paystack Kenya M-Pesa STK' then raise exception using errcode = '22023', message = 'Provider mismatch'; end if;
  perform 1 from public.payment_transactions where order_id = p_order_id and provider = p_provider for update;
  if not found then raise exception using errcode = 'P0002', message = 'Paystack payment not found'; end if;
  update public.orders set inventory_reserved = false where id = p_order_id and inventory_reserved = true returning true into v_released;
  if not coalesce(v_released, false) then return false; end if;
  update public.products p set stock_quantity = p.stock_quantity + i.reserved_stock_quantity,
    availability_status = case when p.availability_status = 'out_of_stock' then coalesce(i.reserved_availability_status, 'available') else p.availability_status end
    from public.order_items i where i.order_id = p_order_id and i.product_id = p.id and i.reserved_stock_quantity > 0;
  update public.order_items set reserved_stock_quantity = 0, reserved_availability_status = null where order_id = p_order_id and reserved_stock_quantity > 0;
  update public.orders set reservation_expires_at = null where id = p_order_id;
  return true;
end; $$;
revoke all on function public.release_payment_reservation_v1(uuid, text) from public, anon, authenticated;
grant execute on function public.release_payment_reservation_v1(uuid, text) to service_role;

create or replace function public.record_paystack_event_v1(
  p_event_id text,
  p_event_type text,
  p_merchant_reference text,
  p_provider_transaction_id text,
  p_amount bigint,
  p_currency text,
  p_mpesa_receipt text,
  p_authoritative boolean default false
) returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_payment public.payment_transactions%rowtype;
  v_inserted integer;
  v_was_reserved boolean := false;
  v_result text := 'processed';
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception using errcode = '42501', message = 'Service role required';
  end if;
  if p_event_id is null or char_length(p_event_id) not between 1 and 200
     or p_event_type not in ('payment.success', 'payment.failed', 'payment.pending')
     or p_merchant_reference is null or char_length(p_merchant_reference) not between 1 and 100 then
    raise exception using errcode = '22023', message = 'Invalid provider event';
  end if;

  insert into public.paystack_webhook_events(event_id, event_type, merchant_reference)
  values (p_event_id, p_event_type, p_merchant_reference)
  on conflict (event_id) do nothing;
  get diagnostics v_inserted = row_count;
  if v_inserted = 0 then return 'duplicate'; end if;

  select * into v_payment
  from public.payment_transactions
  where merchant_reference = p_merchant_reference and provider = 'Paystack Kenya M-Pesa STK'
  for update;
  if not found then
    update public.paystack_webhook_events set processing_result = 'unmatched', processed_at = now() where event_id = p_event_id;
    return 'unmatched';
  end if;
  if p_amount is null or p_amount <> v_payment.amount_kes or p_currency is distinct from 'KES' then
    update public.paystack_webhook_events set processing_result = 'mismatch', processed_at = now() where event_id = p_event_id;
    return 'mismatch';
  end if;

  if p_event_type = 'payment.success' and not coalesce(p_authoritative, false) then
    update public.payment_transactions set reconciliation_required = true where id = v_payment.id;
    update public.orders set inventory_reconciliation_required = true where id = v_payment.order_id;
    v_result := 'ignored';
  elsif p_event_type = 'payment.success' then
    if v_payment.status in ('failed', 'cancelled', 'revoked', 'refunded', 'partially_refunded') and not coalesce(p_authoritative, false) then
      update public.payment_transactions set
        reconciliation_required = true,
        provider_transaction_id = coalesce(nullif(p_provider_transaction_id, ''), provider_transaction_id),
        mpesa_receipt = coalesce(nullif(p_mpesa_receipt, ''), mpesa_receipt)
      where id = v_payment.id;
      update public.orders set inventory_reconciliation_required = true,
        reconciliation_next_attempt_at = now() where id = v_payment.order_id;
      v_result := 'ignored';
    elsif v_payment.status in ('refunded', 'partially_refunded', 'revoked') then
      update public.payment_transactions set reconciliation_required = true where id = v_payment.id;
      update public.orders set inventory_reconciliation_required = true,
        reconciliation_next_attempt_at = now() where id = v_payment.order_id;
      v_result := 'ignored';
    elsif v_payment.status = 'paid' then
      v_result := 'duplicate';
    else
      select inventory_reserved into v_was_reserved from public.orders where id = v_payment.order_id for update;
      update public.payment_transactions set status = 'paid',
        provider_transaction_id = coalesce(p_provider_transaction_id, provider_transaction_id),
        mpesa_receipt = coalesce(p_mpesa_receipt, mpesa_receipt),
        reconciliation_required = false
        where id = v_payment.id;
      update public.orders set payment_status = 'paid',
        inventory_reconciliation_required = case when not inventory_reserved then true else inventory_reconciliation_required end,
        inventory_reserved = false, reservation_expires_at = null,
        reconciliation_next_attempt_at = case when v_payment.status in ('failed', 'cancelled') and not inventory_reserved then now() else reconciliation_next_attempt_at end
        where id = v_payment.order_id and payment_status not in ('refunded', 'partially_refunded', 'revoked');
      if coalesce(v_was_reserved, false) then
        update public.order_items set reserved_stock_quantity = 0, reserved_availability_status = null
          where order_id = v_payment.order_id and reserved_stock_quantity > 0;
      end if;
    end if;
  elsif p_event_type = 'payment.failed' then
    if v_payment.status = 'paid' then
      v_result := 'ignored';
    elsif v_payment.status in ('refunded', 'partially_refunded', 'revoked') then
      v_result := 'ignored';
    else
      update public.payment_transactions set status = 'failed',
        provider_transaction_id = coalesce(p_provider_transaction_id, provider_transaction_id),
        mpesa_receipt = coalesce(p_mpesa_receipt, mpesa_receipt)
        where id = v_payment.id;
      update public.orders set payment_status = 'failed' where id = v_payment.order_id and payment_status <> 'paid';
      perform public.release_payment_reservation_v1(v_payment.order_id, 'Paystack Kenya M-Pesa STK');
    end if;
  elsif p_event_type = 'payment.pending' then
    if v_payment.status in ('pending', 'processing', 'requires_action') then
      update public.payment_transactions set status = 'processing',
        provider_transaction_id = coalesce(p_provider_transaction_id, provider_transaction_id)
        where id = v_payment.id;
    else
      v_result := 'ignored';
    end if;
  end if;

  update public.paystack_webhook_events set
    processing_result = case when v_result = 'ignored' then 'ignored' else 'processed' end,
    processed_at = now()
  where event_id = p_event_id;
  return v_result;
end;
$$;
revoke all on function public.record_paystack_event_v1(text, text, text, text, bigint, text, text, boolean) from public, anon, authenticated;
grant execute on function public.record_paystack_event_v1(text, text, text, text, bigint, text, text, boolean) to service_role;

create or replace function public.get_paystack_guest_order_status_v1(p_order_id uuid, p_token_hash text)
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
      'id', t.id, 'status', t.status, 'provider_reference', t.provider_reference,
      'provider_transaction_id', t.provider_transaction_id, 'mpesa_receipt', t.mpesa_receipt,
      'amount_kes', t.amount_kes, 'created_at', t.created_at
    ) order by t.created_at desc) from public.payment_transactions t where t.order_id = o.id), '[]'::jsonb)
  )
  from public.orders o where o.id = p_order_id and o.user_id is null
    and o.guest_access_token_hash = p_token_hash;
$$;
revoke all on function public.get_paystack_guest_order_status_v1(uuid, text) from public, anon, authenticated;
grant execute on function public.get_paystack_guest_order_status_v1(uuid, text) to service_role;

-- Hard-cap ambiguous stock reservations at 24h; keep payment in reconciliation rather than falsely failing it.
create or replace function public.expire_paystack_reservation_v1(p_transaction_id uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_order_id uuid; v_created_at timestamptz; v_reserved boolean;
begin
  if coalesce(auth.role(), '') <> 'service_role' then raise exception using errcode = '42501', message = 'Service role required'; end if;
  select t.order_id, t.created_at, o.inventory_reserved into v_order_id, v_created_at, v_reserved
    from public.payment_transactions t join public.orders o on o.id = t.order_id
    where t.id = p_transaction_id and t.provider = 'Paystack Kenya M-Pesa STK' and t.status in ('pending','processing','requires_action')
    for update of t, o;
  if not found or not coalesce(v_reserved, false) or v_created_at > now() - interval '24 hours' then return false; end if;
  update public.payment_transactions set reconciliation_required = true where id = p_transaction_id;
  update public.orders set inventory_reconciliation_required = true, reconciliation_next_attempt_at = now() + interval '5 minutes' where id = v_order_id;
  perform public.release_payment_reservation_v1(v_order_id, 'Paystack Kenya M-Pesa STK');
  return true;
end; $$;
revoke all on function public.expire_paystack_reservation_v1(uuid) from public, anon, authenticated;
grant execute on function public.expire_paystack_reservation_v1(uuid) to service_role;

-- Keep the existing ProwlPay reconciliation job and Vault token intact for old
-- processing rows; add a separate Paystack job using the same protected token.
do $$
declare v_job_id bigint;
begin
  for v_job_id in select jobid from cron.job where jobname = 'kcbf-paystack-reconcile' loop
    perform cron.unschedule(v_job_id);
  end loop;
  perform cron.schedule('kcbf-paystack-reconcile','*/5 * * * *',$job$
    select net.http_post(
      url := 'https://sdsiahwkxisvfayvkbkf.supabase.co/functions/v1/paystack-reconcile',
      headers := jsonb_build_object(
        'content-type','application/json',
        'x-kcbf-reconcile-token',(select decrypted_secret from vault.decrypted_secrets where name='kcbf_prowlpay_reconcile_token' limit 1)
      ), body := '{}'::jsonb
    );
  $job$);
end; $$;

notify pgrst, 'reload schema';
commit;
