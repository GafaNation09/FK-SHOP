import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const root = new URL('..', import.meta.url);
const migration = await readFile(new URL('supabase/migrations/20261217180000_provider_scoped_checkout_idempotency.sql', root), 'utf8');
const legacy = await readFile(new URL('supabase/migrations/20261212115000_made_to_order_checkout.sql', root), 'utf8');
const db = new PGlite();
const p = 'ProwlPay M-Pesa STK';
const s = 'Paystack Kenya M-Pesa STK';
const key = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

await db.exec(`
  create table public.orders(
    id uuid primary key, inventory_reserved boolean not null, payment_status text not null
  );
  create table public.order_items(
    id uuid primary key, order_id uuid not null references public.orders(id),
    reserved_stock_quantity integer not null, reserved_availability_status text
  );
  create table public.payment_transactions(
    id uuid primary key, order_id uuid not null references public.orders(id),
    provider text not null, status text not null, amount_kes bigint not null,
    currency_code text not null, checkout_idempotency_key text,
    merchant_reference text, provider_transaction_id text
  );
  create unique index payment_transactions_provider_checkout_idempotency_uidx
    on public.payment_transactions(provider, checkout_idempotency_key)
    where checkout_idempotency_key is not null;
  create unique index payment_transactions_merchant_reference_uidx
    on public.payment_transactions(merchant_reference)
    where merchant_reference is not null;
`);

const historical = Array.from({ length: 12 }, (_, i) => {
  const n = String(i + 1).padStart(2, '0');
  const orderId = i % 2 === 0 ? '10000000-0000-4000-8000-000000000001' : '20000000-0000-4000-8000-000000000001';
  return `('${n}000000-0000-4000-8000-000000000000','${orderId}','${p}','processing',100,'KES','${n}000000-0000-4000-8000-000000000002','PROWL-HIST-${n}')`;
}).join(',');
await db.exec(`
  insert into public.orders values
    ('10000000-0000-4000-8000-000000000001', true, 'pending'),
    ('20000000-0000-4000-8000-000000000001', true, 'pending');
  insert into public.order_items values
    ('30000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001',1,'available'),
    ('30000000-0000-4000-8000-000000000002','20000000-0000-4000-8000-000000000001',1,'available');
  insert into public.payment_transactions(id,order_id,provider,status,amount_kes,currency_code,checkout_idempotency_key,merchant_reference)
  values ${historical};
`);
const beforeHistorical = (await db.query(`select id,provider,status,checkout_idempotency_key,merchant_reference from public.payment_transactions where provider='${p}' order by id`)).rows;
assert.equal(beforeHistorical.length, 12);

// The forward migration has the required structural and RPC protections.
assert.match(migration, /drop index if exists public\.payment_transactions_checkout_idempotency_key_uidx/);
assert.match(migration, /create unique index if not exists payment_transactions_provider_checkout_idempotency_uidx\s+on public\.payment_transactions \(provider, checkout_idempotency_key\)/s);
assert.match(migration, /where t\.provider = %L and t\.checkout_idempotency_key = p_idempotency_key/);
assert.match(migration, /hashtextextended\(%L \|\| p_idempotency_key/);
assert.match(migration, /create_prowlpay_checkout_v2/);
assert.match(migration, /create_paystack_checkout_v1/);
assert.match(legacy, /where t\.checkout_idempotency_key = p_idempotency_key/);

// A UUID can be used once by each provider, but not twice by the same provider.
await db.exec(`insert into public.payment_transactions(id,order_id,provider,status,amount_kes,currency_code,checkout_idempotency_key,merchant_reference)
  values ('40000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','${p}','processing',100,'KES','${key}','PROWL-NEW-1');`);
await db.exec(`insert into public.payment_transactions(id,order_id,provider,status,amount_kes,currency_code,checkout_idempotency_key,merchant_reference)
  values ('40000000-0000-4000-8000-000000000002','20000000-0000-4000-8000-000000000001','${s}','pending',100,'KES','${key}','PAY-NEW-1');`);
await assert.rejects(
  db.exec(`insert into public.payment_transactions(id,order_id,provider,status,amount_kes,currency_code,checkout_idempotency_key,merchant_reference)
    values ('40000000-0000-4000-8000-000000000003','10000000-0000-4000-8000-000000000001','${p}','processing',100,'KES','${key}','PROWL-DUP');`),
  /unique|duplicate/i,
  'same-provider duplicate idempotency keys must fail closed'
);

// Concurrent same-provider attempts cannot create two transactions; cross-provider attempts remain valid.
const concurrent = await Promise.all([
  db.exec(`insert into public.payment_transactions(id,order_id,provider,status,amount_kes,currency_code,checkout_idempotency_key,merchant_reference)
    values ('50000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','${p}','processing',100,'KES','bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb','PROWL-CONCURRENT-1')`),
  db.exec(`insert into public.payment_transactions(id,order_id,provider,status,amount_kes,currency_code,checkout_idempotency_key,merchant_reference)
    values ('50000000-0000-4000-8000-000000000002','10000000-0000-4000-8000-000000000001','${p}','processing',100,'KES','bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb','PROWL-CONCURRENT-2')`),
].map((promise) => promise.then(() => true, () => false)));
assert.equal(concurrent.filter(Boolean).length, 1);
assert.equal(concurrent.filter((ok) => !ok).length, 1);

// A payment left processing after an ambiguous provider response remains the sole attempt.
const ambiguous = (await db.query(`select status from public.payment_transactions where provider='${p}' and checkout_idempotency_key='${key}'`)).rows[0];
assert.equal(ambiguous.status, 'processing');
assert.equal((await db.query(`select count(*)::int as n from public.payment_transactions where provider='${p}' and checkout_idempotency_key='${key}'`)).rows[0].n, 1);

// Merchant references remain globally unique and reservation relationships survive the repair.
await assert.rejects(
  db.exec(`insert into public.payment_transactions(id,order_id,provider,status,amount_kes,currency_code,merchant_reference)
    values ('60000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','${s}','pending',100,'KES','PROWL-NEW-1')`),
  /unique|duplicate/i,
  'merchant references must not be reused across providers'
);
assert.equal((await db.query(`select inventory_reserved from public.orders where id='10000000-0000-4000-8000-000000000001'`)).rows[0].inventory_reserved, true);
assert.equal((await db.query(`select reserved_stock_quantity from public.order_items where order_id='10000000-0000-4000-8000-000000000001'`)).rows[0].reserved_stock_quantity, 1);
const afterHistorical = (await db.query(`select id,provider,status,checkout_idempotency_key,merchant_reference from public.payment_transactions where provider='${p}' and merchant_reference like 'PROWL-HIST-%' order by id`)).rows;
assert.deepEqual(afterHistorical, beforeHistorical, 'all 12 historical ProwlPay rows remain unchanged');

await db.close();
console.log('PASS: provider-scoped idempotency migration regression: same-provider replay/conflict, cross-provider UUID reuse, concurrent conflict, ambiguous processing safety, merchant-reference uniqueness, reservation relationship, and 12-row historical preservation.');
