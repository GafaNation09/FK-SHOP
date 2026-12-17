-- Forward-only Paystack-only cleanup.
-- Preserve all historical ProwlPay payment rows, orders, order items, references,
-- webhook evidence, and historical migration files. Remove only operational paths.
begin;

-- The rate-limit state is shared infrastructure, not provider evidence.
alter table if exists public.prowlpay_checkout_rate_limits_v2 rename to checkout_rate_limits_v2;
alter index if exists public.prowlpay_checkout_rate_limits_v2_pkey rename to checkout_rate_limits_v2_pkey;
alter index if exists public.prowlpay_checkout_rate_limits_v2_updated_idx rename to checkout_rate_limits_v2_updated_idx;
alter table if exists public.prowlpay_checkout_rate_limits rename to checkout_rate_limits_legacy;

create or replace function public.consume_checkout_limits_v2(
  p_customer_session_hash text,
  p_client_ip_hash text
) returns text
language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz := clock_timestamp();
  v_session_count integer;
  v_ip_count integer;
begin
  if coalesce(auth.role(), '') <> 'service_role' then raise exception using errcode = '42501', message = 'Service role required'; end if;
  if p_customer_session_hash is null or p_customer_session_hash !~ '^[0-9a-f]{64}$'
     or p_client_ip_hash is null or p_client_ip_hash !~ '^[0-9a-f]{64}$' then
    raise exception using errcode = '22023', message = 'Invalid rate-limit key';
  end if;
  insert into public.checkout_rate_limits_v2(scope, key_hash, window_started_at, request_count, updated_at)
  values ('customer_session', p_customer_session_hash, v_now, 1, v_now)
  on conflict (scope, key_hash) do update set
    window_started_at = case when public.checkout_rate_limits_v2.window_started_at < v_now - interval '1 hour' then v_now else public.checkout_rate_limits_v2.window_started_at end,
    request_count = case when public.checkout_rate_limits_v2.window_started_at < v_now - interval '1 hour' then 1 else least(public.checkout_rate_limits_v2.request_count + 1, 101) end,
    updated_at = v_now
  returning request_count into v_session_count;
  if v_session_count > 100 then return 'customer_session'; end if;
  insert into public.checkout_rate_limits_v2(scope, key_hash, window_started_at, request_count, updated_at)
  values ('ip', p_client_ip_hash, v_now, 1, v_now)
  on conflict (scope, key_hash) do update set
    window_started_at = case when public.checkout_rate_limits_v2.window_started_at < v_now - interval '1 hour' then v_now else public.checkout_rate_limits_v2.window_started_at end,
    request_count = case when public.checkout_rate_limits_v2.window_started_at < v_now - interval '1 hour' then 1 else least(public.checkout_rate_limits_v2.request_count + 1, 6) end,
    updated_at = v_now
  returning request_count into v_ip_count;
  if v_ip_count > 5 then return 'ip'; end if;
  delete from public.checkout_rate_limits_v2 where updated_at < v_now - interval '2 hours';
  return 'allowed';
end;
$$;
revoke all on function public.consume_checkout_limits_v2(text, text) from public, anon, authenticated;
grant execute on function public.consume_checkout_limits_v2(text, text) to service_role;

create or replace function public.consume_guest_session_issue(p_client_ip_hash text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_count integer;
begin
  if coalesce(auth.role(), '') <> 'service_role' then raise exception using errcode = '42501', message = 'Service role required'; end if;
  if p_client_ip_hash is null or p_client_ip_hash !~ '^[0-9a-f]{64}$' then raise exception using errcode = '22023', message = 'Invalid rate-limit key'; end if;
  insert into public.checkout_rate_limits_v2(scope, key_hash, window_started_at, request_count, updated_at)
  values ('ip', encode(pg_catalog.sha256(pg_catalog.convert_to('guest-session:' || p_client_ip_hash, 'UTF8')), 'hex'), clock_timestamp(), 1, clock_timestamp())
  on conflict (scope, key_hash) do update set
    window_started_at = case when public.checkout_rate_limits_v2.window_started_at < clock_timestamp() - interval '1 hour' then clock_timestamp() else public.checkout_rate_limits_v2.window_started_at end,
    request_count = case when public.checkout_rate_limits_v2.window_started_at < clock_timestamp() - interval '1 hour' then 1 else least(public.checkout_rate_limits_v2.request_count + 1, 201) end,
    updated_at = clock_timestamp()
  returning request_count into v_count;
  return v_count <= 20;
end;
$$;
revoke all on function public.consume_guest_session_issue(text) from public, anon, authenticated;
grant execute on function public.consume_guest_session_issue(text) to service_role;

-- Neutralize the shared order reservation trigger.
create or replace function public.set_reservation_deadline()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.inventory_reserved and new.reservation_expires_at is null then new.reservation_expires_at := now() + interval '30 minutes'; end if;
  return new;
end;
$$;
revoke all on function public.set_reservation_deadline() from public, anon, authenticated;
drop trigger if exists orders_prowlpay_reservation_deadline on public.orders;
drop trigger if exists orders_reservation_deadline on public.orders;
create trigger orders_reservation_deadline before insert or update of inventory_reserved on public.orders
for each row execute function public.set_reservation_deadline();

-- Rename the Vault token and validator so Paystack reconciliation has no ProwlPay dependency.
do $$
declare v_id uuid; v_secret text;
begin
  select id, decrypted_secret into v_id, v_secret from vault.decrypted_secrets where name = 'kcbf_prowlpay_reconcile_token' limit 1;
  if v_id is not null then
    perform vault.update_secret(v_id, v_secret, 'kcbf_reconcile_token', 'Internal bearer token for the Paystack status reconciler', null);
  else
    perform vault.create_secret(encode(gen_random_bytes(32), 'hex'), 'kcbf_reconcile_token', 'Internal bearer token for the Paystack status reconciler');
  end if;
end $$;

create or replace function public.is_valid_reconcile_token(p_token text)
returns boolean language sql security definer set search_path = '' as $$
  select coalesce(p_token is not null and char_length(p_token) = 64 and exists (
    select 1 from vault.decrypted_secrets where name = 'kcbf_reconcile_token' and decrypted_secret = p_token limit 1
  ), false);
$$;
revoke all on function public.is_valid_reconcile_token(text) from public, anon, authenticated;
grant execute on function public.is_valid_reconcile_token(text) to service_role;

-- Remove the old scheduled invocation; preserve Paystack at five-minute cadence with the neutral token.
do $$
declare v_job_id bigint;
begin
  for v_job_id in select jobid from cron.job where jobname in ('kcbf-prowlpay-reconcile', 'kcbf-paystack-reconcile') loop perform cron.unschedule(v_job_id); end loop;
  perform cron.schedule('kcbf-paystack-reconcile', '*/5 * * * *', $job$
    select net.http_post(
      url := 'https://sdsiahwkxisvfayvkbkf.supabase.co/functions/v1/paystack-reconcile',
      headers := jsonb_build_object('content-type','application/json','x-kcbf-reconcile-token',(select decrypted_secret from vault.decrypted_secrets where name='kcbf_reconcile_token' limit 1)),
      body := '{}'::jsonb
    );
  $job$);
end $$;

-- ProwlPay checkout/webhook/reconciliation RPCs are no longer callable. The
-- prowlpay_webhook_events table remains for authorized historical audit access.
drop function if exists public.create_prowlpay_checkout(text, uuid, text, text, text, jsonb, jsonb, text);
drop function if exists public.create_prowlpay_checkout_v2(text, uuid, text, text, text, jsonb, jsonb, text, text, text);
drop function if exists public.claim_prowlpay_initiation(uuid);
drop function if exists public.record_prowlpay_initiation(uuid, text, text);
drop function if exists public.record_prowlpay_event(text, text, text, text, bigint, text, text, boolean);
drop function if exists public.record_prowlpay_event(text, text, text, text, bigint, text, text);
drop function if exists public.get_prowlpay_guest_order_status(uuid, text);
drop function if exists public.release_prowlpay_reservation(uuid);
drop function if exists public.consume_prowlpay_checkout_limits_v2(text, text);
drop function if exists public.consume_prowlpay_guest_session_issue(text);
drop function if exists public.is_valid_prowlpay_reconcile_token(text);
drop function if exists public.set_prowlpay_reservation_deadline();

-- Drop the obsolete legacy limiter table; it contains no payment evidence.
drop table if exists public.checkout_rate_limits_legacy;

notify pgrst, 'reload schema';
commit;
