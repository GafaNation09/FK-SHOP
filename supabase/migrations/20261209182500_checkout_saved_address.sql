-- Store one customer-selected default checkout address on the existing per-user profile row.
-- The table's existing RLS policy restricts access to auth.uid() = user_id.
-- No existing customer, order, or payment records are rewritten.
begin;

alter table public.customer_profiles
  add column if not exists checkout_shipping_address jsonb;

do $$
begin
  if not exists (
    select 1
    from pg_catalog.pg_constraint
    where conrelid = 'public.customer_profiles'::regclass
      and conname = 'customer_profiles_checkout_shipping_address_valid'
  ) then
    alter table public.customer_profiles
      add constraint customer_profiles_checkout_shipping_address_valid
      check (
        checkout_shipping_address is null
        or (
          pg_catalog.jsonb_typeof(checkout_shipping_address) = 'object'
          and pg_catalog.octet_length(checkout_shipping_address::text) <= 4096
          and checkout_shipping_address->>'country' = 'KE'
          and pg_catalog.char_length(pg_catalog.btrim(coalesce(checkout_shipping_address->>'address_line_1', ''))) between 1 and 160
          and pg_catalog.char_length(pg_catalog.btrim(coalesce(checkout_shipping_address->>'city', ''))) between 1 and 160
          and pg_catalog.char_length(pg_catalog.btrim(coalesce(checkout_shipping_address->>'county', ''))) between 1 and 160
          and pg_catalog.char_length(coalesce(checkout_shipping_address->>'address_line_2', '')) <= 160
          and pg_catalog.char_length(coalesce(checkout_shipping_address->>'postal_code', '')) <= 24
          and pg_catalog.char_length(coalesce(checkout_shipping_address->>'delivery_instructions', '')) <= 500
          and pg_catalog.char_length(coalesce(checkout_shipping_address->>'recipient_name', '')) <= 160
        )
      );
  end if;
end;
$$;

-- Existing grants cover user_id, full_name, and telephone. Add only the new address column;
-- the existing customer_profiles_self_access policy still enforces owner-only row access.
grant insert (checkout_shipping_address) on table public.customer_profiles to authenticated;
grant update (checkout_shipping_address) on table public.customer_profiles to authenticated;

commit;
