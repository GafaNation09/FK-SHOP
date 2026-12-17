-- Forward-only repair: checkout idempotency is unique within each payment provider.
-- Historical ProwlPay rows, functions, secrets and reconciliation data are retained.

begin;

do $$
begin
  if exists (
    select 1
    from public.payment_transactions
    where checkout_idempotency_key is not null
    group by provider, checkout_idempotency_key
    having count(*) > 1
  ) then
    raise exception using errcode = '23505', message = 'Cannot scope checkout idempotency: duplicate provider/key rows exist';
  end if;
end; $$;

drop index if exists public.payment_transactions_checkout_idempotency_key_uidx;
drop index if exists public.paystack_checkout_idempotency_unique_idx;

create unique index if not exists payment_transactions_provider_checkout_idempotency_uidx
  on public.payment_transactions (provider, checkout_idempotency_key)
  where checkout_idempotency_key is not null;

-- Rewrite the final definitions already installed by the historical migrations. This avoids
-- copying or changing their trusted pricing, inventory, rate-limit, and payment-state logic.
do $$
declare
  v_definition text;
  v_function regprocedure;
  v_provider text;
begin
  for v_function, v_provider in
    select fn, provider from (values
      ('public.create_prowlpay_checkout(text,uuid,text,text,text,jsonb,jsonb,text)'::regprocedure, 'ProwlPay M-Pesa STK'),
      ('public.create_prowlpay_checkout_v2(text,uuid,text,text,text,jsonb,jsonb,text,text,text)'::regprocedure, 'ProwlPay M-Pesa STK'),
      ('public.create_paystack_checkout_v1(text,uuid,text,text,text,jsonb,jsonb,text,text,text)'::regprocedure, 'Paystack Kenya M-Pesa STK')
    ) as specs(fn, provider)
  loop
    v_definition := pg_get_functiondef(v_function::oid);
    if v_definition is null then
      raise exception using errcode = '42883', message = 'Required checkout RPC definition is missing';
    end if;
    v_definition := replace(
      v_definition,
      'hashtextextended(p_idempotency_key, 0)',
      format('hashtextextended(%L || p_idempotency_key, 0)', v_provider || ':')
    );
    if v_provider = 'ProwlPay M-Pesa STK' then
      v_definition := replace(
        v_definition,
        'where t.checkout_idempotency_key = p_idempotency_key',
        format('where t.provider = %L and t.checkout_idempotency_key = p_idempotency_key', v_provider)
      );
    end if;
    execute v_definition;
  end loop;
end; $$;

notify pgrst, 'reload schema';
commit;
