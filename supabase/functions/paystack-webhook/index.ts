import { createClient } from 'npm:@supabase/supabase-js@^2.112.3'
import { PAYSTACK_API_ORIGIN, PAYSTACK_PROVIDER, paystackSubunitsMatchKes, verifyLegacyPaystackSignature, verifyPaystackSignature } from './payment-utils.ts'

const HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
const MAX_BYTES = 65_536
const TERMINAL_PAYMENT = new Set(['paid', 'failed', 'cancelled', 'refunded', 'partially_refunded', 'revoked'])

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: HEADERS })
}
function safeText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}
async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const input = new Uint8Array(bytes.byteLength)
  input.set(bytes)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input.buffer))
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
}
async function fetchVerified(reference: string, expectedKes: number, apiKey: string) {
  const response = await fetch(PAYSTACK_API_ORIGIN + '/transaction/verify/' + encodeURIComponent(reference), {
    headers: { authorization: 'Bearer ' + apiKey, accept: 'application/json' },
    signal: AbortSignal.timeout(12_000),
  })
  if (!response.ok) throw new Error('provider_verify_unavailable')
  const payload = await response.json().catch(() => null)
  const data = payload?.data
  if (payload?.status !== true || !data || data.reference !== reference) return { status: 'unknown', mismatch: false, transactionId: null, receipt: null }
  if (data.currency !== 'KES' || data.channel !== 'mobile_money' || !paystackSubunitsMatchKes(expectedKes, data.amount)) {
    return { status: 'unknown', mismatch: true, transactionId: null, receipt: null }
  }
  const providerStatus = String(data.status || '').toLowerCase()
  const status = providerStatus === 'success' ? 'success'
    : ['failed', 'abandoned'].includes(providerStatus) ? 'failed'
      : ['pending', 'ongoing', 'processing'].includes(providerStatus) ? 'pending' : 'unknown'
  const transactionId = typeof data.id === 'string' ? safeText(data.id, 200)
    : Number.isSafeInteger(data.id) && data.id > 0 ? String(data.id) : null
  const receipt = safeText(data.receipt_number, 80) || null
  return { status, mismatch: false, transactionId, receipt }
}

Deno.serve(async (request: Request) => {
  if (request.method !== 'POST') return json(405, { error: 'Method not allowed.' })
  const supabaseUrl = Deno.env.get('SUPABASE_URL') || ''
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || ''
  const apiKey = Deno.env.get('PAYSTACK_SECRET_KEY') || ''
  const webhookSecret = Deno.env.get('PAYSTACK_WEBHOOK_SECRET') || ''
  if (!supabaseUrl || !serviceKey || !apiKey.startsWith('sk_live_')) return json(503, { error: 'Webhook endpoint is not configured.' })

  let raw: Uint8Array
  try { raw = new Uint8Array(await request.arrayBuffer()) } catch (_) { return json(400, { error: 'Invalid request body.' }) }
  if (raw.byteLength < 2 || raw.byteLength > MAX_BYTES) return json(413, { error: 'Invalid request body size.' })
  const currentSignature = request.headers.get('Paystack-Signature')
  const legacySignature = request.headers.get('X-Paystack-Signature')
  let validSignature = false
  try {
    if (currentSignature !== null) {
      if (!webhookSecret.startsWith('whsec_')) return json(503, { error: 'Webhook signature verification is not configured.' })
      validSignature = await verifyPaystackSignature(raw, currentSignature, [webhookSecret])
    } else {
      validSignature = await verifyLegacyPaystackSignature(raw, legacySignature, apiKey)
    }
  } catch (_) { return json(503, { error: 'Webhook signature verification is temporarily unavailable.' }) }
  if (!validSignature) return json(401, { error: 'Invalid signature.' })

  let body: any
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) }
  catch (_) { return json(400, { error: 'Invalid JSON payload.' }) }
  const eventType = safeText(body?.event, 80)
  if (!['charge.success', 'charge.failed'].includes(eventType)) return json(200, { received: true, ignored: true })
  const reference = safeText(body?.data?.reference, 100)
  if (!/^[A-Za-z0-9.-]{1,100}$/.test(reference)) return json(200, { received: true, ignored: true })

  const admin = createClient(supabaseUrl, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } })
  const { data: transaction, error: transactionError } = await admin.from('payment_transactions')
    .select('id,order_id,status,amount_kes,currency_code,merchant_reference,provider_reference')
    .eq('provider', PAYSTACK_PROVIDER).eq('merchant_reference', reference).limit(1).maybeSingle()
  if (transactionError) {
    console.error(JSON.stringify({ event: 'paystack_webhook_payment_lookup_failed', code: /^[0-9A-Z]{5}$/.test(String(transactionError.code || '')) ? transactionError.code : 'UNKNOWN' }))
    return json(500, { error: 'Payment could not be reconciled.' })
  }
  if (!transaction) return json(200, { received: true, unmatched: true })
  if (TERMINAL_PAYMENT.has(String(transaction.status || '').toLowerCase()) && transaction.status !== 'failed') {
    // Still verify, because an already-terminal state must never be weakened by a delayed event.
  }
  const amountKes = Number(transaction.amount_kes)
  if (!Number.isSafeInteger(amountKes) || amountKes < 1 || amountKes > 150_000) return json(200, { received: true, mismatch: true })

  let verified
  try { verified = await fetchVerified(reference, amountKes, apiKey) }
  catch (_) {
    console.warn(JSON.stringify({ event: 'paystack_webhook_verify_unavailable' }))
    return json(503, { error: 'Payment verification is temporarily unavailable.' })
  }
  const nowNext = new Date(Date.now() + 5 * 60_000).toISOString()
  if (verified.mismatch) {
    await admin.from('payment_transactions').update({ reconciliation_required: true }).eq('id', transaction.id).eq('provider', PAYSTACK_PROVIDER)
    await admin.from('orders').update({ reconciliation_next_attempt_at: nowNext }).eq('id', transaction.order_id)
    return json(200, { received: true, reconciliation_required: true })
  }
  if (verified.status === 'unknown') return json(200, { received: true, verified: false })

  const eventId = 'webhook:' + await sha256Hex(raw)
  const mappedEvent = verified.status === 'success' ? 'payment.success'
    : verified.status === 'failed' ? 'payment.failed' : 'payment.pending'
  const { data: result, error: recordError } = await admin.rpc('record_paystack_event_v1', {
    p_event_id: eventId,
    p_event_type: mappedEvent,
    p_merchant_reference: reference,
    p_provider_transaction_id: verified.transactionId,
    p_amount: amountKes,
    p_currency: 'KES',
    p_mpesa_receipt: verified.receipt,
    p_authoritative: true,
  })
  if (recordError) {
    console.error(JSON.stringify({ event: 'paystack_webhook_event_record_failed', transaction_id: transaction.id, code: /^[0-9A-Z]{5}$/.test(String(recordError.code || '')) ? recordError.code : 'UNKNOWN' }))
    return json(500, { error: 'Payment event could not be reconciled.' })
  }
  return json(200, { received: true, result: typeof result === 'string' ? result : 'processed' })
})
