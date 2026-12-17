import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const root = new URL('..', import.meta.url);
const [rateLimitSql, sql] = await Promise.all([
  readFile(new URL('supabase/migrations/20261209213500_prowlpay_rate_limit_v2.sql', root), 'utf8'),
  readFile(new URL('supabase/migrations/20261212115000_made_to_order_checkout.sql', root), 'utf8')
]);
const db = new PGlite();
const productReady = '11111111-1111-4111-8111-111111111111';
const productMto = '22222222-2222-4222-8222-222222222222';
const productZero = '33333333-3333-4333-8333-333333333333';
const guestHash = 'a'.repeat(64);
const sessionHash = 'b'.repeat(64);
const ipHash = 'c'.repeat(64);

await db.exec(`
create role anon;
create role authenticated;
create role service_role bypassrls;
create schema auth;
create function auth.role() returns text language sql stable as $$ select current_setting('request.jwt.claim.role', true) $$;
create table public.business_settings(setting_key text primary key, setting_value jsonb not null);
create table public.products(id uuid primary key, name text not null, slug text not null, status text not null, base_price_kes bigint, stock_quantity integer, availability_status text, ordering_modes text[] not null, requires_quote boolean not null default false);
create table public.product_images(id uuid primary key default gen_random_uuid(), product_id uuid not null references public.products(id), image_url text, is_main boolean not null default false, sort_order integer not null default 0);
create table public.orders(id uuid primary key default gen_random_uuid(), order_reference text not null default ('TEST-' || replace(gen_random_uuid()::text,'-','')), user_id uuid, payment_status text not null, currency_code text not null, subtotal_kes bigint not null, delivery_fee_kes bigint not null, total_kes bigint not null, customer_name text not null, customer_email text not null, customer_telephone text not null, shipping_address jsonb not null, guest_access_token_hash text, inventory_reserved boolean not null default false);
create table public.order_items(id uuid primary key default gen_random_uuid(), order_id uuid not null references public.orders(id), product_id uuid references public.products(id), product_name text not null, product_slug text not null, photo_url text, quantity integer not null, unit_price_kes bigint not null, line_total_kes bigint not null, selected_options jsonb not null default '{}', reserved_stock_quantity integer not null default 0, reserved_availability_status text);
create table public.payment_transactions(id uuid primary key default gen_random_uuid(), order_id uuid not null references public.orders(id), provider text not null, status text not null, amount_kes bigint not null, currency_code text not null, checkout_idempotency_key text, merchant_reference text not null, provider_reference text);
create unique index payment_transactions_provider_checkout_idempotency_uidx on public.payment_transactions(provider, checkout_idempotency_key) where checkout_idempotency_key is not null;
grant all on all tables in schema public to service_role;
insert into public.business_settings values ('checkout.delivery_fee_kes','0'::jsonb);
insert into public.products values
 ('${productReady}','Ready item','ready-item','published',370,1,'available',array['ready_made'],false),
 ('${productMto}','Made to order','made-to-order','published',450,0,'made_to_order',array['made_to_order'],false),
 ('${productZero}','Empty item','empty-item','published',370,0,'out_of_stock',array['ready_made'],false);
insert into public.product_images(product_id,image_url,is_main) values ('${productReady}','https://assets.example/ready.jpg',true);
`);
  await db.exec(rateLimitSql);
  await db.exec(sql);
await db.exec(`set role service_role; select set_config('request.jwt.claim.role','service_role',false);`);

const args = (key, item, quantity = 1) => `
  '${key}', null, 'Customer', 'customer@example.test', '254700000000',
  '{"country":"KE","address_line_1":"One Road","city":"Nairobi","county":"Nairobi"}'::jsonb,
  '${JSON.stringify([{ product_id: item, quantity, selected_options: { color: 'blue' } }])}'::jsonb,
  '${guestHash}', '${sessionHash}', '${ipHash}'`;
const create = async (key, item, quantity = 1) => db.query(`select public.create_prowlpay_checkout_v2(${args(key, item, quantity)}) as result`);

const readyKey = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ready = await create(readyKey, productReady);
assert.equal(ready.rows[0].result.created, true);
assert.equal(ready.rows[0].result.amount_kes, 370, 'backend catalog price and zero delivery fee determine the total');
assert.equal((await db.query(`select stock_quantity,availability_status from public.products where id='${productReady}'`)).rows[0].stock_quantity, 0);
const orderId = ready.rows[0].result.order_id;
const saved = (await db.query(`select selected_options,reserved_stock_quantity,unit_price_kes,line_total_kes from public.order_items where order_id='${orderId}'`)).rows[0];
assert.deepEqual(saved, { selected_options: { color: 'blue' }, reserved_stock_quantity: 1, unit_price_kes: 370, line_total_kes: 370 });
const retry = await create(readyKey, productReady);
assert.equal(retry.rows[0].result.created, false, 'same idempotency key returns the prior order');
assert.equal(retry.rows[0].result.order_id, orderId);
assert.equal((await db.query(`select count(*)::int as n from public.orders`)).rows[0].n, 1);
assert.equal((await db.query(`select count(*)::int as n from public.payment_transactions`)).rows[0].n, 1);

const mto = await create('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', productMto, 3);
assert.equal(mto.rows[0].result.created, true, 'made-to-order checkout remains available with zero ready-made stock');
assert.equal(mto.rows[0].result.amount_kes, 1350);
assert.equal((await db.query(`select reserved_stock_quantity from public.order_items where order_id='${mto.rows[0].result.order_id}'`)).rows[0].reserved_stock_quantity, 0);
assert.equal((await db.query(`select stock_quantity from public.products where id='${productMto}'`)).rows[0].stock_quantity, 0, 'made-to-order orders never decrement ready-made stock');

await assert.rejects(create('cccccccc-cccc-4ccc-8ccc-cccccccccccc', productZero), /no longer available/, 'out-of-stock ready-made product must be rejected');
await assert.rejects(create('dddddddd-dddd-4ddd-8ddd-dddddddddddd', productReady, 2), /no longer available/, 'quantity greater than available stock must be rejected');
await assert.rejects(db.query(`select public.create_prowlpay_checkout_v2(${args('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', productMto) .replace(productMto, 'not-a-uuid')})`), /invalid product or quantity/, 'malformed cart identifiers must be rejected');
const afterInvalid = (await db.query(`select count(*)::int as n from public.orders`)).rows[0].n;
assert.equal(afterInvalid, 2, 'invalid carts create no extra order');

// Two independent requests racing for the same last unit: exactly one wins.
const raceProduct = '44444444-4444-4444-8444-444444444444';
await db.exec(`insert into public.products values ('${raceProduct}','Last unit','last-unit','published',100,1,'available',array['ready_made'],false);`);
const races = await Promise.all([
  create('ffffffff-ffff-4fff-8fff-fffffffffff1', raceProduct),
  create('ffffffff-ffff-4fff-8fff-fffffffffff2', raceProduct)
].map((promise) => promise.then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }))));
assert.equal(races.filter((item) => item.ok).length, 1, 'only one concurrent checkout may reserve the final available unit');
assert.equal(races.filter((item) => !item.ok).length, 1, 'the other checkout must fail closed');
assert.equal((await db.query(`select stock_quantity from public.products where id='${raceProduct}'`)).rows[0].stock_quantity, 0, 'concurrent reservations cannot make stock negative');
assert.equal((await db.query(`select count(*)::int as n from public.orders`)).rows[0].n, 3, 'failed race creates no extra order');

// The actual session limiter allows five validated new requests and rejects the next with an explicit scope.
await create('00000000-0000-4000-8000-000000000001', productMto);
await create('00000000-0000-4000-8000-000000000002', productMto);
const sessionLimited = await create('00000000-0000-4000-8000-000000000003', productMto);
assert.deepEqual(sessionLimited.rows[0].result, { rate_limited: true, rate_limit_scope: 'customer_session' });
assert.equal((await db.query(`select count(*)::int as n from public.orders`)).rows[0].n, 5, 'explicit session rejection creates no order or payment');

// A shared IP has a separate 100-attempt ceiling and does not create per-session rows after rejection.
const sharedIp = 'd'.repeat(64);
for (let i = 1; i <= 100; i += 1) {
  const session = i.toString(16).padStart(64, '0');
  const allowed = (await db.query(`select public.consume_prowlpay_checkout_limits_v2('${session}','${sharedIp}') as result`)).rows[0].result;
  assert.equal(allowed, 'allowed', 'requests below the shared-IP threshold remain allowed');
}
const ipLimited = (await db.query(`select public.consume_prowlpay_checkout_limits_v2('${'e'.repeat(64)}','${sharedIp}') as result`)).rows[0].result;
assert.equal(ipLimited, 'ip', 'actual shared-IP threshold must be reported distinctly');
assert.equal((await db.query(`select count(*)::int as n from public.prowlpay_checkout_rate_limits_v2 where scope='customer_session' and key_hash='${'e'.repeat(64)}'`)).rows[0].n, 0, 'IP-rejected attempts must not consume session rows');

await db.close();
console.log('PASS: actual isolated Postgres checkout RPC and rate limiter: backend price/fee, ready-made reservation, made-to-order non-reservation, invalid/out-of-stock cart rejection, idempotency, selected options, concurrent last-unit protection and customer/IP thresholds');
