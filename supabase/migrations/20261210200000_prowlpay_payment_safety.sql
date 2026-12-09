-- ProwlPay safety hardening: additive fields and atomic state transitions.
-- No existing customer/order/payment data is rewritten.
begin;

alter table public.orders
  add column if not exists reservation_expires_at timestamptz,
  add column if not exists inventory_reconciliation_required boolean not null default false;

alter table public.payment_transactions
  add column if not exists initiation_claimed_at timestamptz,
  add column if not exists reconciliation_required boolean not null default false;

create index if not exists prowlpay_stale_reservations_idx
  on public.orders (reservation_expires_at)
  where inventory_reserved = true;

create or replace function public.set_prowlpay_reservation_deadline()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.inventory_reserved and new.reservation_expires_at is null then
    new.reservation_expires_at := now() + interval '30 minutes';
  end if;
  return new;
end;
$$;
revoke all on function public.set_prowlpay_reservation_deadline() from public, anon, authenticated;
drop trigger if exists orders_prowlpay_reservation_deadline on public.orders;
create trigger orders_prowlpay_reservation_deadline
before insert or update of inventory_reserved on public.orders
for each row execute function public.set_prowlpay_reservation_deadline();

-- The guest-session endpoint has no stable session identity yet, so its issuance
-- limit is IP-only. Checkout attempts are separately limited by IP and the signed session.
create or replace function public.consume_prowlpay_guest_session_issue(p_client_ip_hash text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare v_count integer;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception using errcode = '42501', message = 'Service role required';
  end if;
  if p_client_ip_hash is null or p_client_ip_hash !~ '^[0-9a-f]{64}$' then
    raise exception using errcode = '22023', message = 'Invalid rate-limit key';
  end if;
  insert into public.prowlpay_checkout_rate_limits_v2(scope, key_hash, window_started_at, request_count, updated_at)
  values ('ip', encode(pg_catalog.sha256(pg_catalog.convert_to('guest-session:' || p_client_ip_hash, 'UTF8')), 'hex'), clock_timestamp(), 1, clock_timestamp())
  on conflict (scope, key_hash) do update set
    window_started_at = case
      when public.prowlpay_checkout_rate_limits_v2.window_started_at < clock_timestamp() - interval '1 hour' then clock_timestamp()
      else public.prowlpay_checkout_rate_limits_v2.window_started_at end,
    request_count = case
      when public.prowlpay_checkout_rate_limits_v2.window_started_at < clock_timestamp() - interval '1 hour' then 1
      else least(public.prowlpay_checkout_rate_limits_v2.request_count + 1, 201) end,
    updated_at = clock_timestamp()
  returning request_count into v_count;
  return v_count <= 20;
end;
$$;
revoke all on function public.consume_prowlpay_guest_session_issue(text) from public, anon, authenticated;
grant execute on function public.consume_prowlpay_guest_session_issue(text) to service_role;

create or replace function public.release_prowlpay_reservation(p_order_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare v_released boolean;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception using errcode = '42501', message = 'Service role required';
  end if;
  update public.orders set inventory_reserved = false
    where id = p_order_id and inventory_reserved = true
    returning true into v_released;
  if not coalesce(v_released, false) then return false; end if;

  update public.products p set
    stock_quantity = p.stock_quantity + i.reserved_stock_quantity,
    availability_status = case
      when p.availability_status = 'out_of_stock'
        then coalesce(i.reserved_availability_status, 'available')
      else p.availability_status end
  from public.order_items i
  where i.order_id = p_order_id and i.product_id = p.id and i.reserved_stock_quantity > 0;

  update public.order_items set reserved_stock_quantity = 0, reserved_availability_status = null
    where order_id = p_order_id and reserved_stock_quantity > 0;
  update public.orders set reservation_expires_at = null where id = p_order_id;
  return true;
end;
$$;
revoke all on function public.release_prowlpay_reservation(uuid) from public, anon, authenticated;
grant execute on function public.release_prowlpay_reservation(uuid) to service_role;

-- Replace the old overload so the webhook defaults to non-authoritative while an
-- independently verified provider status lookup may pass p_authoritative=true.
drop function if exists public.record_prowlpay_event(text, text, text, text, bigint, text, text);
create function public.record_prowlpay_event(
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

  insert into public.prowlpay_webhook_events(event_id, event_type, merchant_reference)
  values (p_event_id, p_event_type, p_merchant_reference)
  on conflict (event_id) do nothing;
  get diagnostics v_inserted = row_count;
  if v_inserted = 0 then return 'duplicate'; end if;

  select * into v_payment
  from public.payment_transactions
  where merchant_reference = p_merchant_reference and provider = 'ProwlPay M-Pesa STK'
  for update;
  if not found then
    update public.prowlpay_webhook_events set processing_result = 'unmatched', processed_at = now() where event_id = p_event_id;
    return 'unmatched';
  end if;
  if p_amount is null or p_amount <> v_payment.amount_kes or p_currency is distinct from 'KES' then
    update public.prowlpay_webhook_events set processing_result = 'mismatch', processed_at = now() where event_id = p_event_id;
    return 'mismatch';
  end if;

  if p_event_type = 'payment.success' then
    if v_payment.status in ('failed', 'cancelled', 'revoked', 'refunded', 'partially_refunded') and not coalesce(p_authoritative, false) then
      update public.payment_transactions set reconciliation_required = true where id = v_payment.id;
      update public.orders set inventory_reconciliation_required = true where id = v_payment.order_id;
      v_result := 'ignored';
    elsif v_payment.status in ('refunded', 'partially_refunded', 'revoked') then
      update public.payment_transactions set reconciliation_required = true where id = v_payment.id;
      update public.orders set inventory_reconciliation_required = true where id = v_payment.order_id;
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
        inventory_reconciliation_required = case when v_payment.status in ('failed', 'cancelled') and not inventory_reserved then true else inventory_reconciliation_required end,
        inventory_reserved = false, reservation_expires_at = null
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
      perform public.release_prowlpay_reservation(v_payment.order_id);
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

  update public.prowlpay_webhook_events set
    processing_result = case when v_result = 'ignored' then 'ignored' else 'processed' end,
    processed_at = now()
  where event_id = p_event_id;
  return v_result;
end;
$$;
revoke all on function public.record_prowlpay_event(text, text, text, text, bigint, text, text, boolean) from public, anon, authenticated;
grant execute on function public.record_prowlpay_event(text, text, text, text, bigint, text, text, boolean) to service_role;

create or replace function public.record_prowlpay_initiation(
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
  if v_payment.status in ('paid', 'failed', 'cancelled', 'refunded', 'partially_refunded', 'revoked') then return; end if;
  if p_result = 'accepted' and p_provider_reference is not null and char_length(p_provider_reference) between 1 and 200 then
    update public.payment_transactions set status = 'requires_action', provider_reference = p_provider_reference where id = p_transaction_id;
    update public.orders set reservation_expires_at = now() + interval '30 minutes' where id = v_payment.order_id and inventory_reserved = true;
  elsif p_result = 'rejected' then
    update public.payment_transactions set status = 'failed' where id = p_transaction_id;
    update public.orders set payment_status = 'failed' where id = v_payment.order_id and payment_status <> 'paid';
    perform public.release_prowlpay_reservation(v_payment.order_id);
  end if;
end;
$$;
revoke all on function public.record_prowlpay_initiation(uuid, text, text) from public, anon, authenticated;
grant execute on function public.record_prowlpay_initiation(uuid, text, text) to service_role;

create or replace function public.claim_prowlpay_initiation(p_transaction_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare v_count integer;
begin
  if coalesce(auth.role(), '') <> 'service_role' then raise exception using errcode = '42501', message = 'Service role required'; end if;
  update public.payment_transactions set status = 'processing', initiation_claimed_at = now()
   where id = p_transaction_id and provider = 'ProwlPay M-Pesa STK' and status = 'pending'
     and provider_reference is null and (initiation_claimed_at is null or initiation_claimed_at < now() - interval '2 minutes');
  get diagnostics v_count = row_count;
  return v_count = 1;
end;
$$;
revoke all on function public.claim_prowlpay_initiation(uuid) from public, anon, authenticated;
grant execute on function public.claim_prowlpay_initiation(uuid) to service_role;

notify pgrst, 'reload schema';
commit;
