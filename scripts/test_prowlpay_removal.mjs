import assert from 'node:assert/strict'
import { readFile, readdir, stat } from 'node:fs/promises'
import { resolve } from 'node:path'

const root = resolve(new URL('..', import.meta.url).pathname)
const read = file => readFile(resolve(root, file), 'utf8')

async function filesUnder(dir) {
  const out = []
  async function walk(path) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const child = resolve(path, entry.name)
      if (entry.isDirectory()) await walk(child)
      else out.push(child)
    }
  }
  await walk(resolve(root, dir))
  return out
}

const functionFiles = await filesUnder('supabase/functions')
const functionSource = (await Promise.all(functionFiles.map(file => readFile(file, 'utf8')))).join('\n')
assert.doesNotMatch(functionSource, /prowlpay|ProwlPay|PROWLPAY/, 'deployed function source must not contain executable ProwlPay references')
assert.match(await read('supabase/functions/paystack-checkout/index.ts'), /consume_guest_session_issue/)
assert.match(await read('supabase/functions/paystack-reconcile/index.ts'), /is_valid_reconcile_token/)
assert.match(await read('supabase/functions/paystack-webhook/index.ts'), /PAYSTACK_WEBHOOK_SECRET/)
assert.match(await read('supabase/functions/paystack-checkout/index.ts'), /PAYSTACK_SECRET_KEY/)

const cleanup = await read('supabase/migrations/20261217190000_remove_prowlpay_operational_paths.sql')
assert.match(cleanup, /create or replace function public\.consume_checkout_limits_v2/)
assert.match(cleanup, /create or replace function public\.consume_guest_session_issue/)
assert.match(cleanup, /create or replace function public\.is_valid_reconcile_token/)
assert.match(cleanup, /drop function if exists public\.create_prowlpay_checkout_v2/)
assert.match(cleanup, /prowlpay_webhook_events table remains for authorized historical audit access/)
assert.match(cleanup, /kcbf-paystack-reconcile/)
assert.match(cleanup, /kcbf_reconcile_token/)

const paystackMigration = await read('supabase/migrations/20261217115004_paystack_m_pesa_20261217150000.sql')
assert.doesNotMatch(paystackMigration, /consume_prowlpay_checkout_limits_v2|kcbf_prowlpay_reconcile_token/)
assert.match(paystackMigration, /consume_checkout_limits_v2/)

const privacy = await read('MultiShop/privacy.html')
const terms = await read('MultiShop/terms.html')
assert.match(privacy, /Paystack/)
assert.match(terms, /M-Pesa via Paystack/)
assert.doesNotMatch(privacy + terms, /ProwlPay|prowlpay|PROWLPAY/)

const historicalMigration = await read('supabase/migrations/20261209174500_prowlpay_checkout.sql')
assert.match(historicalMigration, /prowlpay_webhook_events/)
assert.match(cleanup, /alter table if exists public\.prowlpay_checkout_rate_limits_v2 rename to checkout_rate_limits_v2/)

console.log('PASS: Paystack-only executable paths, neutral helpers, historical evidence retention, and removal migration assertions')
