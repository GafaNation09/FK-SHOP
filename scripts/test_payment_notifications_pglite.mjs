import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const root = new URL('../', import.meta.url);
const read = (name) => readFile(new URL(name.replace(/^\//, ''), root), 'utf8');
const [notifications, paymentSafety, lateSuccess] = await Promise.all([
  read('supabase/migrations/20261212130000_persistent_in_app_notifications.sql'),
  read('supabase/migrations/20261210200000_prowlpay_payment_safety.sql'),
  read('supabase/migrations/20261211100614_prowlpay_retain_late_success_reference.sql')
]);
const db = new PGlite();
const customer = '11111111-2222-4333-8444-555555555555';
const other = '99999999-8888-4777-8666-555555555555';
const superAdmin = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ordinaryAdmin = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';

await db.exec(`
create role anon;
create role authenticated;
create role service_role bypassrls;
create schema auth;
create schema private;
create table auth.users(id uuid primary key, email text, email_confirmed_at timestamptz);
create function auth.role() returns text language sql stable as $$ select current_setting('request.jwt.claim.role', true) $$;
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
create function private.is_confirmed_auth_user() returns boolean language sql stable security definer as $$ select exists(select 1 from auth.users where id = auth.uid() and email_confirmed_at is not null) $$;
create table public.customer_profiles(user_id uuid primary key references auth.users(id), full_name text, email text);
create table public.admin_memberships(user_id uuid primary key references auth.users(id), status text not null, role text not null, permissions text[] not null default '{}');
create table public.products(id uuid primary key, stock_quantity integer, availability_status text);
create table public.orders(id uuid primary key default gen_random_uuid(), user_id uuid references auth.users(id), order_reference text not null, order_status text not null default 'pending', payment_status text not null default 'pending', inventory_reserved boolean not null default false);
create table public.order_items(id uuid primary key default gen_random_uuid(), order_id uuid not null references public.orders(id), product_id uuid references public.products(id), reserved_stock_quantity integer not null default 0, reserved_availability_status text);
create table public.payment_transactions(id uuid primary key default gen_random_uuid(), order_id uuid not null references public.orders(id), status text not null default 'pending', provider text not null, amount_kes bigint not null, provider_reference text, merchant_reference text, provider_transaction_id text, mpesa_receipt text);
create table public.prowlpay_webhook_events(event_id text primary key, event_type text not null, merchant_reference text, processing_result text not null default 'received', created_at timestamptz not null default now(), processed_at timestamptz);
create table public.prowlpay_checkout_rate_limits_v2(scope text not null, key_hash text not null, window_started_at timestamptz not null, request_count integer not null, updated_at timestamptz not null default now(), primary key(scope,key_hash));
grant all on public.customer_profiles, public.admin_memberships, public.products, public.orders, public.order_items, public.payment_transactions, public.prowlpay_webhook_events, public.prowlpay_checkout_rate_limits_v2 to service_role;
`);
await db.exec(paymentSafety);
await db.exec(lateSuccess);
await db.exec(notifications);
await db.exec(`
insert into auth.users values
 ('${customer}','customer@example.test',now()),
 ('${other}','other@example.test',now()),
 ('${superAdmin}','super@example.test',now()),
 ('${ordinaryAdmin}','admin@example.test',now());
insert into public.customer_profiles values
 ('${customer}','Customer One','customer@example.test'),
 ('${other}','Customer Two','other@example.test'),
 ('${superAdmin}','Super Admin','super@example.test'),
 ('${ordinaryAdmin}','Administrator','admin@example.test');
insert into public.admin_memberships values
 ('${superAdmin}','active','super_admin','{}'),
 ('${ordinaryAdmin}','active','admin',array['admins:manage']);
`);
await db.exec(`set role service_role; select set_config('request.jwt.claim.role','service_role',false);`);

const orderId = 'cccccccc-dddd-4eee-8fff-000000000001';
await db.exec(`insert into public.orders(id,user_id,order_reference) values ('${orderId}','${customer}','TEST-ORDER-1');`);
let count = (await db.query(`select count(*)::int as n from public.user_notifications where source_event_key like 'order:placed:${orderId}' or source_event_key like 'admin:order:placed:${orderId}:%'`)).rows[0].n;
assert.equal(count, 3, 'order placement must create a customer notice and one per active admin');
await db.exec(`update public.orders set order_status='confirmed' where id='${orderId}'; update public.orders set order_status='confirmed' where id='${orderId}'; update public.orders set order_status='pending' where id='${orderId}'; update public.orders set order_status='confirmed' where id='${orderId}';`);
count = (await db.query(`select count(*)::int as n from public.user_notifications where source_event_key='order:status:${orderId}:confirmed'`)).rows[0].n;
assert.equal(count, 1, 'same order status may notify only once even if the state is repeated later');

// Failed payment safely restores the already-reserved stock exactly once.
const productId = 'eeeeeeee-1111-4222-8333-444444444444';
const failedOrderId = 'ffffffff-1111-4222-8333-444444444444';
const failedTxId = 'aaaaaaaa-1111-4222-8333-444444444444';
await db.exec(`
insert into public.products values ('${productId}',4,'out_of_stock');
insert into public.orders(id,user_id,order_reference,payment_status,inventory_reserved) values ('${failedOrderId}','${customer}','TEST-FAIL-1','pending',true);
insert into public.order_items(order_id,product_id,reserved_stock_quantity,reserved_availability_status) values ('${failedOrderId}','${productId}',2,'available');
insert into public.payment_transactions(id,order_id,status,provider,amount_kes,merchant_reference) values ('${failedTxId}','${failedOrderId}','pending','ProwlPay M-Pesa STK',500,'MERCHANT-FAIL-1');
`);
let result = (await db.query(`select public.record_prowlpay_event('event-fail-1','payment.failed','MERCHANT-FAIL-1','TX-FAIL-1',500,'KES','',false) as result`)).rows[0].result;
assert.equal(result, 'processed', 'verified failure event should be recorded');
let payment = (await db.query(`select status from public.payment_transactions where id='${failedTxId}'`)).rows[0];
assert.equal(payment.status, 'failed');
let inventory = (await db.query(`select stock_quantity,availability_status from public.products where id='${productId}'`)).rows[0];
assert.deepEqual(inventory, { stock_quantity: 6, availability_status: 'available' }, 'failure must restore exact reserved stock and prior availability');
result = (await db.query(`select public.record_prowlpay_event('event-fail-1','payment.failed','MERCHANT-FAIL-1','TX-FAIL-1',500,'KES','',false) as result`)).rows[0].result;
assert.equal(result, 'duplicate', 'duplicate provider event ID must have no second effect');
inventory = (await db.query(`select stock_quantity from public.products where id='${productId}'`)).rows[0];
assert.equal(inventory.stock_quantity, 6, 'duplicate failure must not restore inventory twice');

// A delayed signed success on a failed transaction cannot mark it paid; only the independent authoritative status poll may do so.
result = (await db.query(`select public.record_prowlpay_event('event-late-signed','payment.success','MERCHANT-FAIL-1','TX-LATE-1',500,'KES','LATE123',false) as result`)).rows[0].result;
assert.equal(result, 'ignored', 'non-authoritative late success must be ignored');
payment = (await db.query(`select status,reconciliation_required,provider_transaction_id,mpesa_receipt from public.payment_transactions where id='${failedTxId}'`)).rows[0];
assert.equal(payment.status, 'failed');
assert.equal(payment.reconciliation_required, true);
assert.equal(payment.provider_transaction_id, 'TX-LATE-1');
assert.equal(payment.mpesa_receipt, 'LATE123');
result = (await db.query(`select public.record_prowlpay_event('event-late-authoritative','payment.success','MERCHANT-FAIL-1','TX-LATE-1',500,'KES','LATE123',true) as result`)).rows[0].result;
assert.equal(result, 'processed', 'independent authoritative provider evidence may resolve delayed success');
payment = (await db.query(`select status,reconciliation_required from public.payment_transactions where id='${failedTxId}'`)).rows[0];
assert.equal(payment.status, 'paid');
assert.equal(payment.reconciliation_required, false);
const attention = (await db.query(`select inventory_reconciliation_required from public.orders where id='${failedOrderId}'`)).rows[0];
assert.equal(attention.inventory_reconciliation_required, true, 'late payment after released reservation must be surfaced for inventory reconciliation');

// Correct-amount payment success consumes the reservation once and deduplicates transaction-state notifications.
const successOrderId = 'bbbbbbbb-1111-4222-8333-444444444444';
const successTxId = 'cccccccc-1111-4222-8333-444444444444';
await db.exec(`
insert into public.orders(id,user_id,order_reference,payment_status,inventory_reserved) values ('${successOrderId}','${customer}','TEST-SUCCESS-1','pending',true);
insert into public.order_items(order_id,product_id,reserved_stock_quantity,reserved_availability_status) values ('${successOrderId}','${productId}',1,'available');
insert into public.payment_transactions(id,order_id,status,provider,amount_kes,merchant_reference) values ('${successTxId}','${successOrderId}','processing','ProwlPay M-Pesa STK',700,'MERCHANT-SUCCESS-1');
`);
result = (await db.query(`select public.record_prowlpay_event('event-success-1','payment.success','MERCHANT-SUCCESS-1','TX-SUCCESS-1',700,'KES','RCPT700',false) as result`)).rows[0].result;
assert.equal(result, 'processed');
payment = (await db.query(`select status,mpesa_receipt from public.payment_transactions where id='${successTxId}'`)).rows[0];
assert.equal(payment.status, 'paid'); assert.equal(payment.mpesa_receipt, 'RCPT700');
let status = (await db.query(`select payment_status,inventory_reserved from public.orders where id='${successOrderId}'`)).rows[0];
assert.deepEqual(status, { payment_status: 'paid', inventory_reserved: false });
result = (await db.query(`select public.record_prowlpay_event('event-success-2','payment.success','MERCHANT-SUCCESS-1','TX-SUCCESS-1',699,'KES','',false) as result`)).rows[0].result;
assert.equal(result, 'mismatch', 'amount mismatch must not alter a paid state');
result = (await db.query(`select public.record_prowlpay_event('event-success-1','payment.success','MERCHANT-SUCCESS-1','TX-SUCCESS-1',700,'KES','RCPT700',false) as result`)).rows[0].result;
assert.equal(result, 'duplicate');

// Initiation claim is single-use even for concurrent/repeated requests; pending/processing/failure events have distinct behavior.
const claimOrderId = 'dddddddd-1111-4222-8333-444444444444';
const claimTxId = 'eeeeeeee-2222-4333-8444-555555555555';
await db.exec(`insert into public.orders(id,user_id,order_reference) values ('${claimOrderId}','${customer}','TEST-CLAIM-1'); insert into public.payment_transactions(id,order_id,status,provider,amount_kes,merchant_reference) values ('${claimTxId}','${claimOrderId}','pending','ProwlPay M-Pesa STK',600,'MERCHANT-CLAIM-1');`);
const claimResults = await Promise.all([
  db.query(`select public.claim_prowlpay_initiation('${claimTxId}') as claimed`),
  db.query(`select public.claim_prowlpay_initiation('${claimTxId}') as claimed`)
]);
const claims = claimResults.map((item) => item.rows[0].claimed).sort();
assert.deepEqual(claims, [false, true], 'only one concurrent call may claim payment initiation');
result = (await db.query(`select public.record_prowlpay_event('event-pending-1','payment.pending','MERCHANT-CLAIM-1','TX-CLAIM-1',600,'KES','',false) as result`)).rows[0].result;
assert.equal(result, 'processed');
status = (await db.query(`select status from public.payment_transactions where id='${claimTxId}'`)).rows[0];
assert.equal(status.status, 'processing');

// Customer notice lifecycle: status changes, delivery events, retries, read, delete and owner isolation.
const selected = await db.query(`select public.send_admin_notification('${superAdmin}','${customer}',false,'Selected update','A saved message','eeeeeeee-ffff-4000-8111-222222222222') as result`);
assert.deepEqual(selected.rows[0].result, { created: 1, already_sent: false });
const resent = await db.query(`select public.send_admin_notification('${superAdmin}','${customer}',false,'Selected update','A saved message','eeeeeeee-ffff-4000-8111-222222222222') as result`);
assert.deepEqual(resent.rows[0].result, { created: 0, already_sent: true }, 'retries with same request ID cannot create duplicates');
const all = await db.query(`select public.send_admin_notification('${superAdmin}',null,true,'Store update','Announcement','eeeeeeee-ffff-4000-8111-333333333333') as result`);
assert.deepEqual(all.rows[0].result, { created: 2, already_sent: false }, 'all-customer messages exclude active administrator profiles');
const allRetry = await db.query(`select public.send_admin_notification('${superAdmin}',null,true,'Store update','Announcement','eeeeeeee-ffff-4000-8111-333333333333') as result`);
assert.deepEqual(allRetry.rows[0].result, { created: 0, already_sent: true }, 'all-customer announcement retries are idempotent');
await assert.rejects(db.query(`select public.send_admin_notification('${superAdmin}','${ordinaryAdmin}',false,'No','Admin is not a customer','eeeeeeee-ffff-4000-8111-444444444444')`), /Customer profile was not found/);
await assert.rejects(db.query(`select public.send_admin_notification('${ordinaryAdmin}',null,true,'No','Not Super Admin','eeeeeeee-ffff-4000-8111-555555555555')`), /Only the Super Admin/);
await assert.rejects(db.query(`select public.send_admin_notification('${other}','${customer}',false,'No','Unauthorized','eeeeeeee-ffff-4000-8111-666666666666')`), /Active notification permission is required/);

await db.exec(`reset role; set role authenticated; select set_config('request.jwt.claim.role','authenticated',false); select set_config('request.jwt.claim.sub','${customer}',false);`);
const ownRows = await db.query(`select id,recipient_user_id from public.user_notifications`);
assert.ok(ownRows.rows.length > 0, 'confirmed customer can read their own notices');
assert.ok(ownRows.rows.every((row) => row.recipient_user_id === customer), 'RLS must hide all other customer and administrator notices');
assert.equal((await db.query(`select id from public.user_notifications where recipient_user_id='${superAdmin}'`)).rows.length, 0);
await assert.rejects(db.query(`update public.user_notifications set deleted_at=now() where recipient_user_id='${other}'`), /permission denied/i, 'customer cannot directly update deleted_at for another recipient');
const ownRead = await db.query(`update public.user_notifications set read_at=now() where recipient_user_id='${customer}' and deleted_at is null`);
assert.ok(ownRead.affectedRows > 0, 'customer can mark their own notifications read');
const targetNotice = (await db.query(`select id from public.user_notifications where recipient_user_id='${customer}' and deleted_at is null order by created_at limit 1`)).rows[0];
assert.ok(targetNotice, 'test customer has a notice to delete individually');
const singleDelete = await db.query(`select public.soft_delete_user_notifications('${targetNotice.id}') as deleted`);
assert.equal(singleDelete.rows[0].deleted, 1, 'customer can soft-delete one of their own notifications');
const ownDelete = await db.query(`select public.soft_delete_user_notifications(null) as deleted`);
assert.ok(ownDelete.rows[0].deleted > 0, 'customer can soft-delete all their own notifications in bulk');
assert.equal((await db.query(`select count(*)::int as n from public.user_notifications where recipient_user_id='${customer}' and deleted_at is null`)).rows[0].n, 0);
await db.close();
console.log('PASS: actual isolated PostgreSQL payment state functions and notification triggers/RLS: success, failure, pending, duplicate, mismatch, delayed late success, stock restoration, concurrent initiation claim, idempotent selected/all sends, owner read/delete isolation');
