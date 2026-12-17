import { createClient } from 'npm:@supabase/supabase-js@^2.112.3'
import { PAYSTACK_API_ORIGIN, PAYSTACK_PROVIDER, paystackSubunitsMatchKes } from './payment-utils.ts'

const HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
const NEXT_CHECK_MS = 5 * 60_000
const MAX_BATCH = 50

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: HEADERS })
}
function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}
async function verify(reference: string, amountKes: number, apiKey: string) {
  const response = await fetch(PAYSTACK_API_ORIGIN + '/transaction/verify/' + encodeURIComponent(reference), {
    headers: { authorization: 'Bearer ' + apiKey, accept: 'application/json' },
    signal: AbortSignal.timeout(12_000),
  })
  if (!response.ok) return { status: 'unknown', mismatch: false, transactionId: null, receipt: null }
  const payload = await response.json().catch(() => null)
  const data = payload?.data
  if (payload?.status !== true || !data || data.reference !== reference) return { status: 'unknown', mismatch: false, transactionId: null, receipt: null }
  if (data.currency !== 'KES' || data.channel !== 'mobile_money' || !paystackSubunitsMatchKes(amountKes, data.amount)) {
    return { status: 'unknown', mismatch: true, transactionId: null, receipt: null }
  }
  const providerStatus = String(data.status || '').toLowerCase()
  const status = providerStatus === 'success' ? 'success'
    : ['failed', 'abandoned'].includes(providerStatus) ? 'failed'
      : ['pending', 'ongoing', 'processing'].includes(providerStatus) ? 'pending' : 'unknown'
  const transactionId = typeof data.id === 'string' ? text(data.id, 200)
    : Number.isSafeInteger(data.id) && data.id > 0 ? String(data.id) : null
  return { status, mismatch: false, transactionId, receipt: text(data.receipt_number, 80) || null }
}
async function dueClaim(admin: any, orderId: string): Promise<boolean> {
  const now = new Date().toISOString()
  const next = new Date(Date.now() + NEXT_CHECK_MS).toISOString()
  const { data, error } = await admin.from('orders').update({ reconciliation_next_attempt_at: next })
    .eq('id', orderId).or('reconciliation_next_attempt_at.is.null,reconciliation_next_attempt_at.lte.' + now)
    .select('id').maybeSingle()
  return !error && Boolean(data)
}
async function expireAgedReservation(admin: any, tx: any, order: any): Promise<boolean> {
  const createdAt = Date.parse(tx?.created_at || '')
  if (!order?.inventory_reserved || !Number.isFinite(createdAt) || Date.now() - createdAt < 24 * 60 * 60_000) return false
  const { data, error } = await admin.rpc('expire_paystack_reservation_v1', { p_transaction_id: tx.id })
  if (error) {
    console.error(JSON.stringify({ event: 'paystack_reservation_expiry_failed', transaction_id: tx.id, code: /^[0-9A-Z]{5}$/.test(String(error.code || '')) ? error.code : 'UNKNOWN' }))
    return false
  }
  if (data === true) {
    order.inventory_reserved = false
    return true
  }
  return false
}

Deno.serve(async (request: Request) => {
  if (request.method !== 'POST') return json(405, { error: 'Method not allowed.' })
  const supabaseUrl = Deno.env.get('SUPABASE_URL') || ''
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || ''
  const apiKey = Deno.env.get('PAYSTACK_SECRET_KEY') || ''
  const internalToken = request.headers.get('x-kcbf-reconcile-token') || ''
  if (!supabaseUrl || !serviceKey || !apiKey.startsWith('sk_live_') || !internalToken) return json(503, { error: 'Reconciliation service is not configured.' })
  const admin = createClient(supabaseUrl, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } })
  const { data: authorized, error: authError } = await admin.rpc('is_valid_prowlpay_reconcile_token', { p_token: internalToken })
  if (authError) return json(503, { error: 'Reconciliation service is not configured.' })
  if (authorized !== true) return json(401, { error: 'Unauthorized.' })

  const now = new Date().toISOString()
  const selection = 'id,inventory_reserved,reservation_expires_at,reconciliation_next_attempt_at,payment_transactions!inner(id,status,amount_kes,currency_code,provider,provider_reference,merchant_reference,provider_transaction_id,reconciliation_required,created_at)'
  const { data: expired, error: expiredError } = await admin.from('orders').select(selection)
    .eq('payment_transactions.provider', PAYSTACK_PROVIDER).eq('inventory_reserved', true)
    .lte('reservation_expires_at', now).in('payment_transactions.status', ['pending', 'processing', 'requires_action'])
    .order('reservation_expires_at', { ascending: true }).limit(MAX_BATCH)
  const { data: flagged, error: flaggedError } = await admin.from('orders').select(selection)
    .eq('payment_transactions.provider', PAYSTACK_PROVIDER).eq('payment_transactions.reconciliation_required', true)
    .or('reconciliation_next_attempt_at.is.null,reconciliation_next_attempt_at.lte.' + now)
    .order('reconciliation_next_attempt_at', { ascending: true }).limit(MAX_BATCH)
  if (expiredError || flaggedError) {
    console.error(JSON.stringify({ event: 'paystack_reconcile_query_failed', expired_code: /^[0-9A-Z]{5}$/.test(String(expiredError?.code || '')) ? expiredError?.code : null, flagged_code: /^[0-9A-Z]{5}$/.test(String(flaggedError?.code || '')) ? flaggedError?.code : null }))
    return json(503, { error: 'Reconciliation is temporarily unavailable.' })
  }

  const candidates = new Map<string, any>()
  for (const order of [...(expired || []), ...(flagged || [])]) candidates.set(order.id, order)
  const orders = Array.from(candidates.values()).slice(0, MAX_BATCH)
  const nextCheck = new Date(Date.now() + NEXT_CHECK_MS).toISOString()
  let checked = 0
  let paid = 0
  let failed = 0
  let waiting = 0
  let needsAttention = 0
  let reservationsReleased = 0

  for (const order of orders) {
    const tx = Array.isArray(order.payment_transactions) ? order.payment_transactions[0] : order.payment_transactions
    if (!tx?.id || tx.provider !== PAYSTACK_PROVIDER) continue
    if (!(await dueClaim(admin, order.id))) continue
    checked++

    const reference = text(tx.provider_reference, 200) || text(tx.merchant_reference, 100)
    if (!reference) {
      if (await expireAgedReservation(admin, tx, order)) reservationsReleased++
      await admin.from('payment_transactions').update({ reconciliation_required: true }).eq('id', tx.id).eq('provider', PAYSTACK_PROVIDER)
      await admin.from('orders').update({ reconciliation_next_attempt_at: nextCheck }).eq('id', order.id)
      needsAttention++
      continue
    }

    const amountKes = Number(tx.amount_kes)
    if (!Number.isSafeInteger(amountKes) || amountKes < 1 || amountKes > 150_000 || tx.currency_code !== 'KES') {
      if (await expireAgedReservation(admin, tx, order)) reservationsReleased++
      await admin.from('payment_transactions').update({ reconciliation_required: true }).eq('id', tx.id).eq('provider', PAYSTACK_PROVIDER)
      await admin.from('orders').update({ reconciliation_next_attempt_at: nextCheck }).eq('id', order.id)
      needsAttention++
      continue
    }

    let providerConfirmedSuccess = false
    try {
      const result = await verify(reference, amountKes, apiKey)
      providerConfirmedSuccess = result.status === 'success' && !result.mismatch
      if (result.mismatch) {
        if (await expireAgedReservation(admin, tx, order)) reservationsReleased++
        await admin.from('payment_transactions').update({ reconciliation_required: true }).eq('id', tx.id).eq('provider', PAYSTACK_PROVIDER)
        await admin.from('orders').update({ reconciliation_next_attempt_at: nextCheck }).eq('id', order.id)
        needsAttention++
        continue
      }
      if (result.status === 'unknown') {
        if (await expireAgedReservation(admin, tx, order)) reservationsReleased++
        await admin.from('payment_transactions').update({ reconciliation_required: true }).eq('id', tx.id).eq('provider', PAYSTACK_PROVIDER)
        await admin.from('orders').update({ reconciliation_next_attempt_at: nextCheck }).eq('id', order.id)
        needsAttention++
        continue
      }

      const eventType = result.status === 'success' ? 'payment.success' : result.status === 'failed' ? 'payment.failed' : 'payment.pending'
      const eventId = ('reconcile:' + tx.id + ':' + result.status + ':' + (result.transactionId || reference)).slice(0, 200)
      const { data: recorded, error: recordError } = await admin.rpc('record_paystack_event_v1', {
        p_event_id: eventId,
        p_event_type: eventType,
        p_merchant_reference: tx.merchant_reference,
        p_provider_transaction_id: result.transactionId,
        p_amount: amountKes,
        p_currency: 'KES',
        p_mpesa_receipt: result.receipt,
        p_authoritative: true,
      })
      if (recordError) {
        console.error(JSON.stringify({ event: 'paystack_reconcile_event_record_failed', transaction_id: tx.id, code: /^[0-9A-Z]{5}$/.test(String(recordError.code || '')) ? recordError.code : 'UNKNOWN' }))
        if (result.status !== 'success' && await expireAgedReservation(admin, tx, order)) reservationsReleased++
        await admin.from('payment_transactions').update({ reconciliation_required: true }).eq('id', tx.id).eq('provider', PAYSTACK_PROVIDER)
        await admin.from('orders').update({ reconciliation_next_attempt_at: nextCheck }).eq('id', order.id)
        needsAttention++
        continue
      }
      if (result.status === 'pending') {
        if (await expireAgedReservation(admin, tx, order)) reservationsReleased++
        waiting++
        await admin.from('payment_transactions').update({ reconciliation_required: !order.inventory_reserved }).eq('id', tx.id).eq('provider', PAYSTACK_PROVIDER)
        await admin.from('orders').update({ reconciliation_next_attempt_at: nextCheck, reservation_expires_at: order.inventory_reserved ? nextCheck : order.reservation_expires_at }).eq('id', order.id)
      } else {
        const terminalAlreadyMatches = (result.status === 'success' && tx.status === 'paid') || (result.status === 'failed' && tx.status === 'failed')
        const safelyRecorded = recorded === 'processed' || (recorded === 'duplicate' && terminalAlreadyMatches)
        if (!safelyRecorded) {
          if (result.status !== 'success' && await expireAgedReservation(admin, tx, order)) reservationsReleased++
          needsAttention++
          await admin.from('payment_transactions').update({ reconciliation_required: true }).eq('id', tx.id).eq('provider', PAYSTACK_PROVIDER)
          await admin.from('orders').update({ reconciliation_next_attempt_at: nextCheck }).eq('id', order.id)
          continue
        }
        await admin.from('payment_transactions').update({ reconciliation_required: false }).eq('id', tx.id).eq('provider', PAYSTACK_PROVIDER)
        await admin.from('orders').update({ reconciliation_next_attempt_at: null }).eq('id', order.id)
        if (result.status === 'success') paid++
        else failed++
      }
    } catch (_) {
      if (!providerConfirmedSuccess && await expireAgedReservation(admin, tx, order)) reservationsReleased++
      await admin.from('payment_transactions').update({ reconciliation_required: true }).eq('id', tx.id).eq('provider', PAYSTACK_PROVIDER)
      await admin.from('orders').update({ reconciliation_next_attempt_at: nextCheck }).eq('id', order.id)
      needsAttention++
    }
  }
  return json(200, { checked, paid, failed, waiting, needs_attention: needsAttention, reservations_released: reservationsReleased })
})
