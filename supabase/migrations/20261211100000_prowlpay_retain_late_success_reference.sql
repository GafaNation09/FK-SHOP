-- Preserve the signed provider transaction identifier and receipt when a late
-- success is deferred. The reconciler can then query provider status independently.
begin;

alter table public.orders
  add column if not exists reconciliation_next_attempt_at timestamptz;
create index if not exists prowlpay_reconciliation_due_idx
  on public.orders (reconciliation_next_attempt_at)
  where inventory_reconciliation_required = true;

create or replace function public.record_prowlpay_event(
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
        inventory_reconciliation_required = case when v_payment.status in ('failed', 'cancelled') and not inventory_reserved then true else inventory_reconciliation_required end,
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

notify pgrst, 'reload schema';
commit;
