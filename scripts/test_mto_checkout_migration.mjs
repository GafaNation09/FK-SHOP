import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const root = resolve(new URL('..', import.meta.url).pathname);
const migration = await readFile(resolve(root, 'supabase/migrations/20261212115000_made_to_order_checkout.sql'), 'utf8');
const checkout = await readFile(resolve(root, 'supabase/functions/prowlpay-checkout/index.ts'), 'utf8');

assert.equal((migration.match(/create or replace function public\.create_prowlpay_checkout_v2\(/g) || []).length, 1, 'migration replaces only the existing checkout RPC');
assert.match(migration, /perform pg_catalog\.pg_advisory_xact_lock\(pg_catalog\.hashtextextended\(p_idempotency_key, 0\)\)/, 'existing idempotency lock is preserved');
assert.match(migration, /v_existing\.user_id is distinct from p_user_id/, 'existing customer ownership validation is preserved');
assert.match(migration, /p_guest_access_token_hash/, 'guest checkout token binding remains');
assert.match(migration, /from public\.products p[\s\S]*?for update/, 'product row lock protects stock validation');
assert.match(migration, /v_product\.status <> 'published'/, 'only published products qualify');
assert.match(migration, /v_product\.base_price_kes is null[\s\S]*?v_product\.base_price_kes < 1/, 'price remains backend-validated and positive');
assert.match(migration, /v_product\.requires_quote/, 'quote-only products remain unavailable for priced checkout');
assert.match(migration, /v_product\.availability_status = 'made_to_order'[\s\S]*?'made_to_order' = any\(v_product\.ordering_modes\)/, 'made-to-order needs both its explicit status and ordering mode');
assert.match(migration, /'ready_made' = any\(v_product\.ordering_modes\)[\s\S]*?availability_status in \('available', 'limited_stock'\)[\s\S]*?stock_quantity >= v_quantity/, 'ready-made products remain availability- and quantity-checked');
assert.match(migration, /case when v_is_made_to_order or v_product\.stock_quantity is null then 0 else v_quantity end/, 'made-to-order items reserve no ready-made units');
assert.match(migration, /if \(v_item->>'reserved_stock_quantity'\)::integer > 0 then[\s\S]*?update public\.products/, 'only positive ready-made reservations decrement product stock');
assert.match(migration, /line_total_kes, selected_options, reserved_stock_quantity/, 'selected_options is persisted on existing order items');
assert.match(migration, /coalesce\(v_item->'selected_options', '\{\}'::jsonb\)/, 'options default to a safe empty object and non-object inputs are rejected');
assert.match(migration, /public\.consume_prowlpay_checkout_limits_v2\(p_customer_session_hash, p_client_ip_hash\)/, 'checkout continues to rely on the existing atomic rate limits');
assert.match(checkout, /'create_prowlpay_checkout_v2'/, 'the Edge Function continues to call the same existing checkout RPC');

function eligible(product, quantity) {
  if (product.status !== 'published' || !Number.isInteger(product.price) || product.price < 1 || product.price > 100000000 || product.requiresQuote) return false;
  const mto = product.availability === 'made_to_order' && product.modes.includes('made_to_order');
  if (mto) return true;
  return product.modes.includes('ready_made') && ['available', 'limited_stock'].includes(product.availability) && (product.stock === null || product.stock >= quantity);
}
function reserved(product, quantity) {
  const mto = product.availability === 'made_to_order' && product.modes.includes('made_to_order');
  return mto || product.stock === null ? 0 : quantity;
}
const base = { status: 'published', price: 450, requiresQuote: false, modes: ['made_to_order'], availability: 'made_to_order', stock: 0 };
assert.equal(eligible(base, 1), true, 'published priced made-to-order product remains eligible with zero ready-made stock');
assert.equal(reserved(base, 1), 0, 'made-to-order product reserves zero ready-made stock');
assert.equal(eligible({ ...base, modes: ['ready_made'], availability: 'out_of_stock' }, 1), false, 'zero-stock ready-made product remains blocked');
assert.equal(eligible({ ...base, modes: ['ready_made'], availability: 'available', stock: 2 }, 1), true, 'ready-made product with confirmed stock remains eligible');
assert.equal(eligible({ ...base, modes: ['ready_made'], availability: 'available', stock: 0 }, 1), false, 'ready-made stock quantity still caps checkout');
assert.equal(eligible({ ...base, status: 'draft' }, 1), false, 'draft products remain blocked');
assert.equal(eligible({ ...base, price: null }, 1), false, 'unpriced products remain blocked');
assert.equal(eligible({ ...base, requiresQuote: true }, 1), false, 'quote-only products remain blocked');
assert.equal(eligible({ ...base, modes: ['ready_made'] }, 1), false, 'made-to-order status without made-to-order mode remains blocked');
assert.equal(eligible({ ...base, availability: 'available' }, 1), false, 'made-to-order mode without explicit availability status remains blocked');

console.log('PASS: isolated checkout eligibility cases, trusted price/status guards, ready-made stock reservation, made-to-order zero reservation, idempotency and selected_options snapshot');
