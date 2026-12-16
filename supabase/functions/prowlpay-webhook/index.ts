import { createClient } from 'npm:@supabase/supabase-js@^2.112.3'
import { constantTimeEqual, fromHex, signatureFor } from './signature.ts'

const HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
const MAX_BYTES = 65536

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: HEADERS })
}

function cleanText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function logWebhookValidationFailure(details: {
  reason: 'body_read_failed' | 'invalid_json' | 'required_fields_invalid' | 'record_event_rpc_failed'
  has_event_id?: boolean
  supported_event_type?: boolean
  status_matches_event?: boolean
  has_provider_transaction_id?: boolean
  has_merchant_reference?: boolean
  amount_valid?: boolean
  currency_valid?: boolean
  database_code?: string
}): void {
  console.warn(JSON.stringify({
    event: 'prowlpay_webhook_validation_rejected',
    reason: details.reason,
    has_event_id: details.has_event_id === true,
    supported_event_type: details.supported_event_type === true,
    status_matches_event: details.status_matches_event === true,
    has_provider_transaction_id: details.has_provider_transaction_id === true,
    has_merchant_reference: details.has_merchant_reference === true,
    amount_valid: details.amount_valid === true,
    currency_valid: details.currency_valid === true,
    database_code: typeof details.database_code === 'string' && /^[0-9A-Z]{5}$/.test(details.database_code) ? details.database_code : null
  }))
}

Deno.serve(async (request: Request) => {
  if (request.method !== 'POST') return json(405, { error: 'Method not allowed.' })
  const supabaseUrl = Deno.env.get('SUPABASE_URL') || ''
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || ''
  const signingSecret = Deno.env.get('PROWLPAY_WEBHOOK_SECRET') || ''
  if (!supabaseUrl || !serviceKey || !signingSecret) return json(503, { error: 'Webhook endpoint is not configured.' })
  const signature = request.headers.get('X-ProwlPay-Signature') || ''
  const match = signature.match(/^sha256=([0-9a-f]{64})$/i)
  if (!match) return json(401, { error: 'Invalid signature.' })

  let raw: Uint8Array
  try { raw = new Uint8Array(await request.arrayBuffer()) } catch (_) {
    logWebhookValidationFailure({ reason: 'body_read_failed' })
    return json(400, { error: 'Invalid request body.' })
  }
  if (raw.byteLength < 2 || raw.byteLength > MAX_BYTES) return json(413, { error: 'Invalid request body size.' })
  let expected: Uint8Array
  try { expected = await signatureFor(raw, signingSecret) } catch (_) { return json(503, { error: 'Webhook endpoint is not configured.' }) }
  const supplied = fromHex(match[1])
  if (!supplied || !constantTimeEqual(supplied, expected)) return json(401, { error: 'Invalid signature.' })

  let body: any
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) } catch (_) {
    logWebhookValidationFailure({ reason: 'invalid_json' })
    return json(400, { error: 'Invalid JSON payload.' })
  }
  const eventType = typeof body?.event === 'string' ? body.event : ''
  const data = body?.data
  const reference = typeof data?.reference === 'string' ? data.reference.trim() : ''
  const amount = Number(data?.amount)
  const currency = typeof data?.currency === 'string' ? data.currency : ''
  const status = typeof data?.status === 'string' ? data.status.toUpperCase() : ''
  const providerTransactionId = typeof data?.id === 'string' && data.id.length <= 200 ? data.id : ''
  const expectedStatus = eventType === 'payment.success' ? 'SUCCESS' : eventType === 'payment.failed' ? 'FAILED' : eventType === 'payment.pending' ? 'PENDING' : ''
  const suppliedEventId = typeof body?.id === 'string' ? body.id.trim() : ''
  const eventId = suppliedEventId || (providerTransactionId && expectedStatus ? `${eventType}:${providerTransactionId.slice(0, 150)}:${cleanText(data?.createdAt, 40)}` : '')
  const hasEventId = Boolean(eventId && eventId.length <= 200)
  const supportedEventType = Boolean(expectedStatus)
  const statusMatchesEvent = Boolean(expectedStatus && status === expectedStatus)
  const hasProviderTransactionId = Boolean(providerTransactionId)
  const hasMerchantReference = Boolean(reference && reference.length <= 100)
  const amountValid = Number.isSafeInteger(amount) && amount >= 1
  const currencyValid = currency === 'KES'
  if (!hasEventId || !supportedEventType || !statusMatchesEvent || !hasProviderTransactionId
      || !hasMerchantReference || !amountValid || !currencyValid) {
    logWebhookValidationFailure({
      reason: 'required_fields_invalid', has_event_id: hasEventId, supported_event_type: supportedEventType,
      status_matches_event: statusMatchesEvent, has_provider_transaction_id: hasProviderTransactionId,
      has_merchant_reference: hasMerchantReference, amount_valid: amountValid, currency_valid: currencyValid
    })
    return json(400, { error: 'Required payment event fields are invalid.' })
  }
  const receipt = typeof data?.mpesaRef === 'string' && data.mpesaRef.length <= 80 ? data.mpesaRef : null
  const admin = createClient(supabaseUrl, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } })
  const { data: result, error } = await admin.rpc('record_prowlpay_event', {
    p_event_id: eventId, p_event_type: eventType, p_merchant_reference: reference,
    p_provider_transaction_id: providerTransactionId, p_amount: amount, p_currency: currency,
    p_mpesa_receipt: receipt
  })
  if (error) {
    logWebhookValidationFailure({ reason: 'record_event_rpc_failed', database_code: typeof error.code === 'string' ? error.code : undefined })
    return json(500, { error: 'Payment event could not be reconciled.' })
  }
  return json(200, { received: true, result: typeof result === 'string' ? result : 'processed' })
})
