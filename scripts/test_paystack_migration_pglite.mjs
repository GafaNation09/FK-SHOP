import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const migration = await readFile(new URL('../supabase/migrations/20261217115004_paystack_m_pesa_20261217150000.sql', import.meta.url), 'utf8');
const db = new PGlite();
const fixtureUser = '11111111-1111-4111-8111-111111111111';
const guestHash = 'a'.repeat(64);
const sessionHash = 'b'.repeat(64);
const ipHash = 'c'.repeat(64);
const product = '22222222-2222-4222-8222-222222222222';

await db.exec(`
create role anon;
create role authenticated;
create role service_role bypassrls;
create schema auth;
create schema cron;
create schema vault;
create function auth.role() returns text language sql stable as $$ select current_setting('request.jwt.claim.role', true) $$;
create table public.business_settings(setting_key text primary key, setting_value jsonb not null, is_public boolean not null default true);
create table public.products(
 id uuid primary key, name text not null, slug text not null, status text not null, base_price_kes bigint,
 stock_quantity integer, availability_status text, ordering_modes text[] not null, requires_quote boolean not null default false,
 colors text[], sizes text[], patterns text[], personalization_options text[]
);
create table public.product_images(id uuid primary key default gen_random_uuid(), product_id uuid not null references public.products(id), image_url text, is_main boolean not null default false, sort_order integer not null default 0);
create table public.orders(
 id uuid primary key default gen_random_uuid(), order_reference text not null default ('TEST-' || replace(gen_random_uuid()::text,'-','')),
 user_id uuid, order_status text not null default 'pending', payment_status text not null default 'pending', currency_code text not null,
 subtotal_kes bigint not null, delivery_fee_kes bigint not null, total_kes bigint not null,
 customer_name text not null, customer_email text not null, customer_telephone text not null, shipping_address jsonb not null,
 guest_access_token_hash text, inventory_reserved boolean not null default false, reservation_expires_at timestamptz,
 reconciliation_required boolean not null default false, reconciliation_next_attempt_at timestamptz,
 inventory_reconciliation_required boolean not null default false
);
create table public.order_items(
 id uuid primary key default gen_random_uuid(), order_id uuid not null references public.orders(id), product_id uuid references public.products(id),
 product_name text not null, product_slug text not null, photo_url text, quantity integer not null, unit_price_kes bigint not null,
 line_total_kes bigint not null, selected_options jsonb not null default '{}', reserved_stock_quantity integer not null default 0,
 reserved_availability_status text
);
create table public.payment_transactions(
 id uuid primary key default gen_random_uuid(), order_id uuid not null references public.orders(id), provider text not null,
 status text not null default 'pending', amount_kes bigint not null, currency_code text not null,
 checkout_idempotency_key text, merchant_reference text, provider_reference text, provider_transaction_id text, mpesa_receipt text,
 initiation_claimed_at timestamptz, reconciliation_required boolean not null default false, created_at timestamptz not null default now()
);
create table public.prowlpay_checkout_rate_limits_v2(scope text not null, key_hash text not null, window_started_at timestamptz not null default now(), request_count integer not null, updated_at timestamptz not null default now(), primary key(scope,key_hash));
create or replace function public.consume_prowlpay_checkout_limits_v2(p_session text, p_ip text) returns text language sql volatile as $$ select coalesce(current_setting('test.rate_scope', true), 'allowed') $$;
create table cron.job(jobid bigserial primary key, jobname text not null, schedule text not null, command text not null);
create function cron.unschedule(bigint) returns boolean language sql as $$ delete from cron.job where jobid=$1 returning true $$;
create function cron.schedule(text,text,text) returns bigint language plpgsql as $$ declare n bigint; begin insert into cron.job(jobname,schedule,command) values ($1,$2,$3) returning jobid into n; return n; end $$;
grant all on all tables in schema public to service_role;
insert into public.business_settings(setting_key,setting_value) values ('checkout.delivery_fee_kes','0'::jsonb);
insert into public.products values ('${product}','Hat','handmade-hat','published',370,3,'available',array['ready_made'],false,array['Blue'],array['Small'],array['Classic'],array['Custom']);
insert into public.product_images(product_id,image_url,is_main) values ('${product}','https://assets.example/hat.jpg',true);
`);

await db.exec(migration);
await db.exec(`set role service_role; select set_config('request.jwt.claim.role','service_role',false);`);

const request = (key, productId = product, quantity = 1) => `
 '${key}', null, 'Test Customer', 'test@example.invalid', '254700000000',
 '{"country":"KE","address_line_1":"One Road","city":"Nairobi","county":"Nairobi"}'::jsonb,
 '${JSON.stringify([{ product_id: productId, quantity, selected_options: { color: 'Blue' } }])}'::jsonb,
 '${guestHash}', '${sessionHash}', '${ipHash}'`;
const create = (key, id = product, quantity = 1) => db.query(`select public.create_paystack_checkout_v1(${request(key, id, quantity)}) as result`);
const keyOne = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const created = (await create(keyOne)).rows[0].result;
assert.equal(created.created, true);
assert.equal(created.amount_kes, 370, 'authoritative catalog price and zero delivery setting drive total');
assert.equal((await db.query(`select stock_quantity from public.products where id='${product}'`)).rows[0].stock_quantity, 2, 'stock is reserved once');
const savedItem = (await db.query(`select product_name,unit_price_kes,line_total_kes,reserved_stock_quantity,selected_options from public.order_items where order_id='${created.order_id}'`)).rows[0];
assert.deepEqual(savedItem, { product_name: 'Hat', unit_price_kes: 370, line_total_kes: 370, reserved_stock_quantity: 1, selected_options: { color: 'Blue' } });
const retry = (await create(keyOne)).rows[0].result;
assert.equal(retry.created, false, 'idempotency retry returns the existing attempt');
assert.equal(retry.order_id, created.order_id);
const concurrent = (await create('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')).rows[0].result;
assert.equal(concurrent.active_attempt, true, 'a second key cannot create another unresolved attempt for the guest');
assert.equal((await db.query('select count(*)::int as n from public.orders')).rows[0].n, 1);

const outOfStock = '33333333-3333-4333-8333-333333333333';
await db.exec(`insert into public.products values ('${outOfStock}','Out','out','published',900,0,'out_of_stock',array['ready_made'],false,array[]::text[],array[]::text[],array[]::text[],array[]::text[]);`);
const invalidRequest = request('cccccccc-cccc-4ccc-8ccc-cccccccccccc', outOfStock).replace(guestHash, 'd'.repeat(64)).replace(sessionHash, 'e'.repeat(64));
await assert.rejects(db.query(`select public.create_paystack_checkout_v1(${invalidRequest})`), /no longer available/);
assert.equal((await db.query('select count(*)::int as n from public.orders')).rows[0].n, 1, 'invalid cart creates no order');

const tx = (await db.query(`select id from public.payment_transactions where order_id='${created.order_id}'`)).rows[0].id;
const failed = (await db.query(`select public.record_paystack_event_v1('evt-failed-1','payment.failed','${created.merchant_reference}','PROVIDER-TX-1',370,'KES',null,true) as result`)).rows[0].result;
assert.equal(failed, 'processed');
assert.equal((await db.query(`select status from public.payment_transactions where id='${tx}'`)).rows[0].status, 'failed');
assert.equal((await db.query(`select stock_quantity from public.products where id='${product}'`)).rows[0].stock_quantity, 3, 'failed payment restores reserved stock exactly once');
const duplicate = (await db.query(`select public.record_paystack_event_v1('evt-failed-1','payment.failed','${created.merchant_reference}','PROVIDER-TX-1',370,'KES',null,true) as result`)).rows[0].result;
assert.equal(duplicate, 'duplicate');
assert.equal((await db.query(`select stock_quantity from public.products where id='${product}'`)).rows[0].stock_quantity, 3, 'duplicate failure does not restore stock twice');

const lateSuccess = (await db.query(`select public.record_paystack_event_v1('evt-late-success','payment.success','${created.merchant_reference}','PROVIDER-TX-1',370,'KES','RCP1',true) as result`)).rows[0].result;
assert.equal(lateSuccess, 'processed', 'authoritative late success is recorded');
assert.equal((await db.query(`select status from public.payment_transactions where id='${tx}'`)).rows[0].status, 'paid');
assert.equal((await db.query(`select payment_status,inventory_reconciliation_required from public.orders where id='${created.order_id}'`)).rows[0].payment_status, 'paid');
assert.equal((await db.query(`select inventory_reconciliation_required from public.orders where id='${created.order_id}'`)).rows[0].inventory_reconciliation_required, true, 'late success after stock release is flagged for admin inventory review');
const delayedFailure = (await db.query(`select public.record_paystack_event_v1('evt-delayed-failure','payment.failed','${created.merchant_reference}','PROVIDER-TX-1',370,'KES',null,true) as result`)).rows[0].result;
assert.equal(delayedFailure, 'ignored', 'a delayed failure cannot downgrade paid status');
assert.equal((await db.query(`select payment_status from public.orders where id='${created.order_id}'`)).rows[0].payment_status, 'paid');

const expiredOrder = '44444444-4444-4444-8444-444444444444';
const expiredTx = '55555555-5555-4555-8555-555555555555';
await db.exec(`
insert into public.orders(id,order_reference,payment_status,currency_code,subtotal_kes,delivery_fee_kes,total_kes,customer_name,customer_email,customer_telephone,shipping_address,guest_access_token_hash,inventory_reserved,reservation_expires_at)
values ('${expiredOrder}','TEST-EXPIRE','pending','KES',370,0,370,'Test','test@example.invalid','254700000000','{"country":"KE"}','${guestHash}',true,now()-interval '1 minute');
insert into public.order_items(order_id,product_id,product_name,product_slug,quantity,unit_price_kes,line_total_kes,reserved_stock_quantity,reserved_availability_status)
values ('${expiredOrder}','${product}','Hat','handmade-hat',1,370,370,1,'available');
update public.products set stock_quantity=2,availability_status='limited_stock' where id='${product}';
insert into public.payment_transactions(id,order_id,provider,status,amount_kes,currency_code,checkout_idempotency_key,merchant_reference,created_at)
values ('${expiredTx}','${expiredOrder}','Paystack Kenya M-Pesa STK','processing',370,'KES','dddddddd-dddd-4ddd-8ddd-dddddddddddd','KEXPIRE1',now()-interval '25 hours');
`);
const released = (await db.query(`select public.expire_paystack_reservation_v1('${expiredTx}') as released`)).rows[0].released;
assert.equal(released, true, 'aged unresolved reservations are recovered');
assert.equal((await db.query(`select stock_quantity from public.products where id='${product}'`)).rows[0].stock_quantity, 3, 'expired reservation returns stock once');
assert.equal((await db.query(`select inventory_reserved,inventory_reconciliation_required from public.orders where id='${expiredOrder}'`)).rows[0].inventory_reserved, false);
assert.equal((await db.query(`select public.expire_paystack_reservation_v1('${expiredTx}') as released`)).rows[0].released, false, 'reservation recovery is idempotent');
assert.equal((await db.query(`select stock_quantity from public.products where id='${product}'`)).rows[0].stock_quantity, 3);

await db.close();
console.log('PASS: isolated exact migration and Paystack SQL state machine: backend prices, checkout idempotency, active-attempt blocking, invalid cart, failure/restoration, duplicate events, late paid protection, inventory exception flag, 24-hour reservation recovery and idempotent release. No production records or payment provider were used.');
