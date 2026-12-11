import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { mergeReconcileCandidateOrders } from '../supabase/functions/prowlpay-reconcile/selection.mjs';

const expiredReservedOrder = {
  id: 'order-reserved',
  inventory_reserved: true,
  payment_transactions: [{ id: 'tx-pending', status: 'processing', reconciliation_required: false }]
};
const flaggedFailedOrder = {
  id: 'order-failed',
  inventory_reserved: false,
  payment_transactions: [{ id: 'tx-failed', status: 'failed', reconciliation_required: true }]
};
const duplicateSelection = {
  id: 'order-reserved',
  payment_transactions: [{ id: 'tx-pending', status: 'processing', reconciliation_required: false }]
};

const candidates = mergeReconcileCandidateOrders(
  [flaggedFailedOrder, duplicateSelection],
  [expiredReservedOrder]
);
assert.equal(candidates.length, 2, 'overlapping result sets must not duplicate order work');
const failed = candidates.find((order) => order.id === 'order-failed');
assert.equal(failed.inventory_reserved, false, 'a flagged failed payment must still be eligible after stock release');
assert.equal(failed.payment_transactions[0].reconciliation_required, true);
const reserved = candidates.find((order) => order.id === 'order-reserved');
assert.deepEqual(reserved.payment_transactions.map((transaction) => transaction.id), ['tx-pending']);
const reconcilerSource = await readFile(resolve(new URL('..', import.meta.url).pathname, 'supabase/functions/prowlpay-reconcile/index.ts'), 'utf8');
assert.match(reconcilerSource, /\.eq\('payment_transactions\.reconciliation_required', true\)/, 'reconciler must query flagged terminal transactions');
assert.match(reconcilerSource, /mergeReconcileCandidateOrders\(flaggedOrders \|\| \[\], expiredOrders \|\| \[\]\)/, 'both candidate query paths must feed reconciliation');
assert.match(reconcilerSource, /safeString\(tx\.merchant_reference, 100\)/, 'flagged payments without provider IDs must still attempt a read-only lookup by merchant reference');

console.log('PASS: reconciliation candidates include flagged failed transactions and deduplicate overlapping orders');
