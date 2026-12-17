-- Forward-only cleanup: remove the last obsolete ProwlPay-named limiter RPC.
-- Historical payment rows and webhook evidence remain preserved.
begin;

drop function if exists public.consume_prowlpay_checkout_rate_limit(text);

notify pgrst, 'reload schema';
commit;
