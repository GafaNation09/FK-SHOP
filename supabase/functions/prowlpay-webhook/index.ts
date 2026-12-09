import { createClient } from 'npm:@supabase/supabase-js@^2.112.3'

const HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
const MAX_BYTES = 65536

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: HEADERS })
}

function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  let diff = left.length ^ right.length
  const length = Math.max(left.length, right.length)
  for (let i = 0; i < length; i++) diff |= (left[i % (left.length || 1)] || 0) ^ (right[i % (right.length || 1)] || 0)
  return diff === 0
}

function fromHex(value: string): Uint8Array | null {
  if (!/^[0-9a-f]{64}$/i.test(value)) return null
  const bytes = new Uint8Array(32)
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16)
  return bytes
}

function cleanText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

async function signatureFor(raw: Uint8Array, secret: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const buffer = new ArrayBuffer(raw.byteLength)
  new Uint8Array(buffer).set(raw)
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, buffer))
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
  try { raw = new Uint8Array(await request.arrayBuffer()) } catch (_) { return json(400, { error: 'Invalid request body.' }) }
  if (raw.byteLength < 2 || raw.byteLength > MAX_BYTES) return json(413, { error: 'Invalid request body size.' })
  let expected: Uint8Array
  try { expected = await signatureFor(raw, signingSecret) } catch (_) { return json(503, { error: 'Webhook endpoint is not configured.' }) }
  const supplied = fromHex(match[1])
  if (!supplied || !constantTimeEqual(supplied, expected)) return json(401, { error: 'Invalid signature.' })

  let body: any
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) } catch (_) { return json(400, { error: 'Invalid JSON payload.' }) }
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
  if (!eventId || eventId.length > 200 || !expectedStatus || status !== expectedStatus || !providerTransactionId
      || !reference || reference.length > 100 || !Number.isSafeInteger(amount) || amount < 1 || currency !== 'KES') {
    return json(400, { error: 'Required payment event fields are invalid.' })
  }
  const receipt = typeof data?.mpesaRef === 'string' && data.mpesaRef.length <= 80 ? data.mpesaRef : null
  const admin = createClient(supabaseUrl, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } })
  const { data: result, error } = await admin.rpc('record_prowlpay_event', {
    p_event_id: eventId, p_event_type: eventType, p_merchant_reference: reference,
    p_provider_transaction_id: providerTransactionId, p_amount: amount, p_currency: currency,
    p_mpesa_receipt: receipt
  })
  if (error) return json(500, { error: 'Payment event could not be reconciled.' })
  return json(200, { received: true, result: typeof result === 'string' ? result : 'processed' })
})
