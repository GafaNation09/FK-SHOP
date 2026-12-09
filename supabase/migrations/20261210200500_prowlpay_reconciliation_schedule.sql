-- Protected periodic reconciliation for stale ProwlPay reservations.
-- Uses a one-time random token in Supabase Vault; never embeds a credential in SQL source.
begin;

create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;

select vault.create_secret(
  encode(gen_random_bytes(32), 'hex'),
  'kcbf_prowlpay_reconcile_token',
  'Internal bearer token for the scheduled read-only ProwlPay status reconciler'
)
where not exists (
  select 1 from vault.secrets where name = 'kcbf_prowlpay_reconcile_token' limit 1
);

create or replace function public.is_valid_prowlpay_reconcile_token(p_token text)
returns boolean
language sql
security definer
set search_path = ''
as $$
  select coalesce(
    p_token is not null and char_length(p_token) = 64 and exists (
      select 1 from vault.decrypted_secrets
      where name = 'kcbf_prowlpay_reconcile_token' and decrypted_secret = p_token
      limit 1
    ),
    false
  );
$$;
revoke all on function public.is_valid_prowlpay_reconcile_token(text) from public, anon, authenticated;
grant execute on function public.is_valid_prowlpay_reconcile_token(text) to service_role;

do $$
declare v_job_id bigint;
begin
  for v_job_id in select jobid from cron.job where jobname = 'kcbf-prowlpay-reconcile' loop
    perform cron.unschedule(v_job_id);
  end loop;
  perform cron.schedule(
    'kcbf-prowlpay-reconcile',
    '*/5 * * * *',
    $job$
      select net.http_post(
        url := 'https://sdsiahwkxisvfayvkbkf.supabase.co/functions/v1/prowlpay-reconcile',
        headers := jsonb_build_object(
          'content-type', 'application/json',
          'x-kcbf-reconcile-token', (
            select decrypted_secret from vault.decrypted_secrets
            where name = 'kcbf_prowlpay_reconcile_token' limit 1
          )
        ),
        body := '{}'::jsonb
      );
    $job$
  );
end;
$$;

notify pgrst, 'reload schema';
commit;
