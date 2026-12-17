import { createClient } from 'npm:@supabase/supabase-js@^2.112.3'
import { mergeReconcileCandidateOrders } from './selection.mjs'

const HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
const TERMINAL_FAILED = new Set(['FAILED', 'CANCELLED', 'EXPIRED'])

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: HEADERS })
}

function safeString(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

Deno.serve(async (request: Request) => {
  if (request.method !== 'POST') return json(405, { error: 'Method not allowed.' })
  const supabaseUrl = Deno.env.get('SUPABASE_URL') || ''
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || ''
  const baseUrl = Deno.env.get('PROWLPAY_BASE_URL') || ''
  const providerKey = Deno.env.get('PROWLPAY_SECRET_KEY') || ''
  const internalToken = request.headers.get('x-kcbf-reconcile-token') || ''
  if (!supabaseUrl || !serviceKey || !baseUrl.startsWith('https://') || !providerKey || !internalToken) {
    return json(503, { error: 'Reconciliation service is not configured.' })
  }

  const admin = createClient(supabaseUrl, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } })
  const { data: authorized, error: authError } = await admin.rpc('is_valid_prowlpay_reconcile_token', { p_token: internalToken })
  if (authError) return json(503, { error: 'Reconciliation service is not configured.' })
  if (authorized !== true) return json(401, { error: 'Unauthorized.' })

  const now = new Date().toISOString()
  const paymentSelection = 'id,reservation_expires_at,reconciliation_next_attempt_at,payment_transactions!inner(id,status,amount_kes,provider_reference,merchant_reference,provider_transaction_id,reconciliation_required)'
  const { data: expiredOrders, error: expiredError } = await admin.from('orders')
    .select(paymentSelection)
    .eq('payment_transactions.provider', 'ProwlPay M-Pesa STK')
    .eq('inventory_reserved', true)
    .lte('reservation_expires_at', now)
    .in('payment_transactions.status', ['pending', 'processing', 'requires_action'])
    .order('reservation_expires_at', { ascending: true })
    .limit(50)
  const { data: flaggedOrders, error: flaggedError } = await admin.from('orders')
    .select(paymentSelection)
    .eq('payment_transactions.provider', 'ProwlPay M-Pesa STK')
    .eq('payment_transactions.reconciliation_required', true)
    .or('reconciliation_next_attempt_at.is.null,reconciliation_next_attempt_at.lte.' + now)
    .order('reservation_expires_at', { ascending: true })
    .limit(50)
  if (expiredError || flaggedError) {
    console.error(JSON.stringify({ event: 'prowlpay_reconcile_query_failed' }))
    return json(503, { error: 'Reconciliation is temporarily unavailable.' })
  }
  const orders = mergeReconcileCandidateOrders(flaggedOrders || [], expiredOrders || []).slice(0, 50)

  let checked = 0
  let terminal = 0
  let waiting = 0
  let needs_attention = 0
  const nextCheck = new Date(Date.now() + 5 * 60 * 1000).toISOString()

  for (const order of orders || []) {
    const tx = Array.isArray(order.payment_transactions) ? order.payment_transactions[0] : order.payment_transactions
    if (!tx || !tx.id) continue
    checked++
    // Prefer the documented STK provider reference. A signed webhook's transaction
    // ID or merchant reference is only a lookup fallback; no state changes occur
    // unless the provider returns a successful status and the amount exactly matches.
    const providerReference = safeString(tx.provider_reference, 200)
      || safeString(tx.provider_transaction_id, 200)
      || safeString(tx.merchant_reference, 100)
    if (!providerReference) {
      needs_attention++
      await admin.from('payment_transactions').update({ reconciliation_required: true }).eq('id', tx.id)
      await admin.from('orders').update({ inventory_reconciliation_required: true, reconciliation_next_attempt_at: nextCheck }).eq('id', order.id)
      continue
    }

    try {
      const response = await fetch(baseUrl.replace(/\/$/, '') + '/stk-push/' + encodeURIComponent(providerReference) + '/status', {
        headers: { authorization: 'Bearer ' + providerKey, accept: 'application/json' },
        signal: AbortSignal.timeout(10000)
      })
      const payload = response.ok ? await response.json().catch(() => null) : null
      const result = payload?.data
      const status = typeof result?.status === 'string' ? result.status.toUpperCase() : ''
      const amount = Number(result?.amount)
      const valid = payload?.success === true && Number.isSafeInteger(amount) && amount === Number(tx.amount_kes)
        && (status === 'SUCCESS' || status === 'PENDING' || TERMINAL_FAILED.has(status))
      if (!valid) {
        needs_attention++
        await admin.from('payment_transactions').update({ reconciliation_required: true }).eq('id', tx.id)
        await admin.from('orders').update({ inventory_reconciliation_required: true, reconciliation_next_attempt_at: nextCheck }).eq('id', order.id)
        continue
      }

      const eventType = status === 'SUCCESS' ? 'payment.success' : TERMINAL_FAILED.has(status) ? 'payment.failed' : 'payment.pending'
      const providerTransactionId = safeString(result?.id || tx.provider_transaction_id || '', 200) || null
      const eventId = 'reconcile:' + tx.id + ':' + status + ':' + (providerTransactionId || providerReference).slice(0, 100)
      const { data: recorded, error: recordError } = await admin.rpc('record_prowlpay_event', {
        p_event_id: eventId,
        p_event_type: eventType,
        p_merchant_reference: tx.merchant_reference,
        p_provider_transaction_id: providerTransactionId,
        p_amount: amount,
        p_currency: 'KES',
        p_mpesa_receipt: safeString(result?.mpesaRef, 80) || null,
        p_authoritative: true
      })
      if (recordError) {
        needs_attention++
        console.error(JSON.stringify({ event: 'prowlpay_reconcile_event_failed', transaction_id: tx.id }))
        await admin.from('orders').update({ inventory_reconciliation_required: true, reconciliation_next_attempt_at: nextCheck }).eq('id', order.id)
        continue
      }
      if (status === 'PENDING') {
        waiting++
        await admin.from('orders').update({ reconciliation_next_attempt_at: nextCheck }).eq('id', order.id)
        await admin.from('orders').update({ reservation_expires_at: nextCheck }).eq('id', order.id).eq('inventory_reserved', true)
      } else {
        const alreadyMatches = (status === 'SUCCESS' && tx.status === 'paid')
          || (TERMINAL_FAILED.has(status) && tx.status === 'failed')
        const safelyRecorded = recorded === 'processed' || (recorded === 'duplicate' && alreadyMatches)
        if (safelyRecorded) {
          terminal++
          await admin.from('payment_transactions').update({ reconciliation_required: false }).eq('id', tx.id)
          await admin.from('orders').update({ reconciliation_next_attempt_at: null }).eq('id', order.id)
        } else {
          needs_attention++
          await admin.from('orders').update({ inventory_reconciliation_required: true, reconciliation_next_attempt_at: nextCheck }).eq('id', order.id)
        }
      }
    } catch (_) {
      needs_attention++
      await admin.from('payment_transactions').update({ reconciliation_required: true }).eq('id', tx.id)
      await admin.from('orders').update({ inventory_reconciliation_required: true, reconciliation_next_attempt_at: nextCheck }).eq('id', order.id)
    }
  }

  return json(200, { checked, terminal, waiting, needs_attention })
})
