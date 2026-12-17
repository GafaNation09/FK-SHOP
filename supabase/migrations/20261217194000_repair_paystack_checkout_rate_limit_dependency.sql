-- Forward-only repair: restore the Paystack checkout RPC's provider-neutral rate-limit dependency.
-- This preserves the installed RPC signature and all existing validation, ownership,
-- inventory, idempotency, and payment-state logic.
begin;

do $$
declare
  v_function regprocedure := 'public.create_paystack_checkout_v1(text,uuid,text,text,text,jsonb,jsonb,text,text,text)'::regprocedure;
  v_definition text;
begin
  v_definition := pg_get_functiondef(v_function::oid);
  if v_definition is null then
    raise exception using errcode = '42883', message = 'Required Paystack checkout RPC definition is missing';
  end if;
  if position('public.consume_prowlpay_checkout_limits_v2(' in v_definition) = 0 then
    if position('public.consume_checkout_limits_v2(' in v_definition) > 0 then
      return;
    end if;
    raise exception using errcode = '42883', message = 'Paystack checkout RPC has no recognized rate-limit dependency';
  end if;
  v_definition := replace(v_definition,
    'public.consume_prowlpay_checkout_limits_v2(',
    'public.consume_checkout_limits_v2('
  );
  execute v_definition;
end; $$;

notify pgrst, 'reload schema';
commit;
