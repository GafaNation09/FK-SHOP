-- Run only after the ProwlPay hardening migrations have been applied.
-- Every fixture, counter, order and product is rolled back at the end.
begin;
select set_config('request.jwt.claim.role', 'service_role', true) limit 1;
select set_config('request.jwt.claims', '{"role":"service_role"}', true) limit 1;

do $$
declare
  v_suffix text := replace(gen_random_uuid()::text, '-', '');
  v_category uuid;
  v_product uuid;
  v_order uuid;
  v_tx uuid;
  v_result text;
  v_status text;
  v_stock integer;
  v_reserved boolean;
  v_reconcile boolean;
  v_retry timestamptz;
  i integer;
begin
  insert into public.product_categories(name, slug)
  values ('__TEST ProwlPay ' || v_suffix, 'test-prowlpay-' || v_suffix)
  returning id into v_category;

  insert into public.products(category_id, name, slug, ordering_modes, availability_status, base_price_kes, status, stock_quantity)
  values (v_category, '__TEST ProwlPay product', 'test-prowlpay-' || v_suffix,
          array['ready_made'], 'available', 50, 'published', 100)
  returning id into v_product;

  -- Success and duplicate delivery: sale remains deducted; replay cannot change stock.
  insert into public.orders(customer_name, customer_email, payment_status, subtotal_kes, total_kes, inventory_reserved)
  values ('Test Fixture', 'prowlpay-test@example.invalid', 'pending', 100, 100, true)
  returning id into v_order;
  insert into public.order_items(order_id, product_id, product_name, quantity, unit_price_kes, line_total_kes,
                                 reserved_stock_quantity, reserved_availability_status)
  values (v_order, v_product, 'Test Fixture', 2, 50, 100, 2, 'available');
  update public.products set stock_quantity = 98 where id = v_product;
  insert into public.payment_transactions(order_id, provider, status, amount_kes, currency_code, merchant_reference)
  values (v_order, 'ProwlPay M-Pesa STK', 'pending', 100, 'KES', 'KT' || substr(v_suffix, 1, 10))
  returning id into v_tx;
  v_result := public.record_prowlpay_event('test-success-' || v_suffix, 'payment.success',
    'KT' || substr(v_suffix, 1, 10), 'fixture-provider-success', 100, 'KES', 'TESTRECEIPT1', false);
  if v_result <> 'processed' then raise exception 'success event not processed: %', v_result; end if;
  v_result := public.record_prowlpay_event('test-success-' || v_suffix, 'payment.success',
    'KT' || substr(v_suffix, 1, 10), 'fixture-provider-success', 100, 'KES', 'TESTRECEIPT1', false);
  if v_result <> 'duplicate' then raise exception 'duplicate success not deduplicated: %', v_result; end if;
  select status into v_status from public.payment_transactions where id = v_tx limit 1;
  select payment_status, inventory_reserved into v_status, v_reserved from public.orders where id = v_order limit 1;
  select stock_quantity into v_stock from public.products where id = v_product limit 1;
  if v_status <> 'paid' or v_reserved or v_stock <> 98 then raise exception 'success/duplicate invariant failed'; end if;

  -- Failure releases exactly once. An out-of-order webhook success is ignored;
  -- verified provider status may reconcile the failed state and flags inventory review.
  insert into public.orders(customer_name, customer_email, payment_status, subtotal_kes, total_kes, inventory_reserved)
  values ('Test Fixture', 'prowlpay-test@example.invalid', 'pending', 150, 150, true)
  returning id into v_order;
  insert into public.order_items(order_id, product_id, product_name, quantity, unit_price_kes, line_total_kes,
                                 reserved_stock_quantity, reserved_availability_status)
  values (v_order, v_product, 'Test Fixture', 3, 50, 150, 3, 'available');
  update public.products set stock_quantity = stock_quantity - 3 where id = v_product;
  insert into public.payment_transactions(order_id, provider, status, amount_kes, currency_code, merchant_reference)
  values (v_order, 'ProwlPay M-Pesa STK', 'pending', 150, 'KES', 'KF' || substr(v_suffix, 1, 10))
  returning id into v_tx;
  v_result := public.record_prowlpay_event('test-failed-' || v_suffix, 'payment.failed',
    'KF' || substr(v_suffix, 1, 10), 'fixture-provider-failed', 150, 'KES', null, false);
  if v_result <> 'processed' then raise exception 'failure event not processed: %', v_result; end if;
  v_result := public.record_prowlpay_event('test-failed-again-' || v_suffix, 'payment.failed',
    'KF' || substr(v_suffix, 1, 10), 'fixture-provider-failed', 150, 'KES', null, false);
  if v_result <> 'processed' then raise exception 'second failure event should be harmless: %', v_result; end if;
  select stock_quantity into v_stock from public.products where id = v_product limit 1;
  if v_stock <> 98 then raise exception 'failed event restored stock more than once: %', v_stock; end if;
  v_result := public.record_prowlpay_event('test-late-success-' || v_suffix, 'payment.success',
    'KF' || substr(v_suffix, 1, 10), 'fixture-provider-late-success', 150, 'KES', 'TESTLATE123', false);
  if v_result <> 'ignored' then raise exception 'late non-authoritative success must be ignored: %', v_result; end if;
  select status, reconciliation_required into v_status, v_reconcile from public.payment_transactions where id = v_tx limit 1;
  if v_status <> 'failed' or not v_reconcile then raise exception 'failed-to-paid protection did not flag reconciliation'; end if;
  if (select provider_transaction_id from public.payment_transactions where id = v_tx limit 1) <> 'fixture-provider-late-success'
     or (select mpesa_receipt from public.payment_transactions where id = v_tx limit 1) <> 'TESTLATE123' then
    raise exception 'late success provider identifiers were not retained for status reconciliation';
  end if;
  select reconciliation_next_attempt_at into v_retry from public.orders where id = v_order limit 1;
  if v_retry is null then raise exception 'late success was not scheduled for a provider-status recheck'; end if;
  v_result := public.record_prowlpay_event('test-reconciled-success-' || v_suffix, 'payment.success',
    'KF' || substr(v_suffix, 1, 10), 'fixture-provider-failed', 150, 'KES', null, true);
  select payment_status, inventory_reconciliation_required into v_status, v_reconcile from public.orders where id = v_order limit 1;
  if v_result <> 'processed' or v_status <> 'paid' or not v_reconcile then raise exception 'authoritative success reconciliation failed'; end if;

  -- Pending remains non-paid; a later authoritative failure restores reserved stock.
  insert into public.orders(customer_name, customer_email, payment_status, subtotal_kes, total_kes, inventory_reserved)
  values ('Test Fixture', 'prowlpay-test@example.invalid', 'pending', 50, 50, true)
  returning id into v_order;
  insert into public.order_items(order_id, product_id, product_name, quantity, unit_price_kes, line_total_kes,
                                 reserved_stock_quantity, reserved_availability_status)
  values (v_order, v_product, 'Test Fixture', 1, 50, 50, 1, 'available');
  update public.products set stock_quantity = stock_quantity - 1 where id = v_product;
  insert into public.payment_transactions(order_id, provider, status, amount_kes, currency_code, merchant_reference)
  values (v_order, 'ProwlPay M-Pesa STK', 'pending', 50, 'KES', 'KP' || substr(v_suffix, 1, 10))
  returning id into v_tx;
  v_result := public.record_prowlpay_event('test-pending-' || v_suffix, 'payment.pending',
    'KP' || substr(v_suffix, 1, 10), 'fixture-provider-pending', 50, 'KES', null, true);
  select status into v_status from public.payment_transactions where id = v_tx limit 1;
  if v_status <> 'processing' then raise exception 'pending event incorrectly changed status: %', v_status; end if;
  v_result := public.record_prowlpay_event('test-pending-failed-' || v_suffix, 'payment.failed',
    'KP' || substr(v_suffix, 1, 10), 'fixture-provider-pending', 50, 'KES', null, true);
  select stock_quantity into v_stock from public.products where id = v_product limit 1;
  if v_result <> 'processed' or v_stock <> 98 then raise exception 'pending to failure stock recovery failed'; end if;

  -- Amount mismatch must not change payment/order state or release stock.
  insert into public.orders(customer_name, customer_email, payment_status, subtotal_kes, total_kes, inventory_reserved)
  values ('Test Fixture', 'prowlpay-test@example.invalid', 'pending', 50, 50, true)
  returning id into v_order;
  insert into public.order_items(order_id, product_id, product_name, quantity, unit_price_kes, line_total_kes,
                                 reserved_stock_quantity, reserved_availability_status)
  values (v_order, v_product, 'Test Fixture', 1, 50, 50, 1, 'available');
  update public.products set stock_quantity = stock_quantity - 1 where id = v_product;
  insert into public.payment_transactions(order_id, provider, status, amount_kes, currency_code, merchant_reference)
  values (v_order, 'ProwlPay M-Pesa STK', 'pending', 50, 'KES', 'KM' || substr(v_suffix, 1, 10))
  returning id into v_tx;
  v_result := public.record_prowlpay_event('test-mismatch-' || v_suffix, 'payment.success',
    'KM' || substr(v_suffix, 1, 10), 'fixture-provider-mismatch', 49, 'KES', null, true);
  select status into v_status from public.payment_transactions where id = v_tx limit 1;
  select stock_quantity into v_stock from public.products where id = v_product limit 1;
  if v_result <> 'mismatch' or v_status <> 'pending' or v_stock <> 97 then raise exception 'mismatched amount was applied'; end if;

  -- Initiation claim is a compare-and-set: only one request claims a transaction.
  insert into public.orders(customer_name, customer_email, payment_status, subtotal_kes, total_kes)
  values ('Test Fixture', 'prowlpay-test@example.invalid', 'pending', 50, 50) returning id into v_order;
  insert into public.payment_transactions(order_id, provider, status, amount_kes, currency_code, merchant_reference)
  values (v_order, 'ProwlPay M-Pesa STK', 'pending', 50, 'KES', 'KC' || substr(v_suffix, 1, 10)) returning id into v_tx;
  if public.claim_prowlpay_initiation(v_tx) is not true then raise exception 'first initiation claim failed'; end if;
  if public.claim_prowlpay_initiation(v_tx) is not false then raise exception 'concurrent duplicate initiation was not blocked'; end if;

  -- Guest-session issuance and checkout limits distinguish actual limit hits from failures.
  for i in 1..20 loop
    if public.consume_prowlpay_guest_session_issue(repeat('a', 64)) is not true then raise exception 'guest session issuance blocked early at %', i; end if;
  end loop;
  if public.consume_prowlpay_guest_session_issue(repeat('a', 64)) is not false then raise exception 'guest session limit was not enforced'; end if;
  for i in 1..5 loop
    if public.consume_prowlpay_checkout_limits_v2(repeat('b', 64), repeat('c', 64)) <> 'allowed' then raise exception 'checkout session blocked early at %', i; end if;
  end loop;
  if public.consume_prowlpay_checkout_limits_v2(repeat('b', 64), repeat('c', 64)) <> 'customer_session' then raise exception 'checkout session limit not enforced'; end if;

  -- Invalid product data must fail before an order/payment can be created.
  begin
    perform public.create_prowlpay_checkout_v2(
      gen_random_uuid()::text, null, 'Test Fixture', 'prowlpay-test@example.invalid', '254712345678',
      '{"country":"KE","address_line_1":"test","city":"test","county":"test"}'::jsonb,
      '[{"product_id":"not-a-uuid","quantity":1}]'::jsonb,
      repeat('d', 64), repeat('e', 64), repeat('f', 64)
    );
    raise exception 'invalid cart unexpectedly created an order';
  exception when sqlstate '22023' then null;
  end;
end;
$$;

rollback;
