import { createClient } from 'npm:@supabase/supabase-js@^2.112.3'
import { hmacSha256Hex, issueGuestToken, normalizePhone, sha256Hex, trustedClientIp, verifyGuestToken } from './security.ts'

const SITE_ORIGIN = 'https://knitcrochetbyfaith.co.ke'
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const MAX_BODY_BYTES = 32768
// Owner explicitly approved live checkout availability after provider and settlement-channel verification.
const LIVE_CHECKOUT_ENABLED = true

type AuthContext = { userId: string | null; confirmed: boolean; error?: Response }

function json(status: number, body: Record<string, unknown>, origin?: string | null): Response {
  const headers = new Headers(JSON_HEADERS)
  if (origin === SITE_ORIGIN) {
    headers.set('access-control-allow-origin', SITE_ORIGIN)
    headers.set('vary', 'Origin')
    headers.set('access-control-allow-headers', 'authorization, apikey, content-type, x-client-info')
    headers.set('access-control-allow-methods', 'POST, OPTIONS')
  }
  return new Response(JSON.stringify(body), { status, headers })
}

function cleanText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

async function authenticate(request: Request, url: string, anonKey: string): Promise<AuthContext> {
  const header = request.headers.get('authorization') || ''
  const match = header.match(/^Bearer\s+(.+)$/i)
  if (!match) return { userId: null, confirmed: false }
  if (match[1] === (request.headers.get('apikey') || '')) return { userId: null, confirmed: false }
  const authClient = createClient(url, anonKey, { auth: { autoRefreshToken: false, persistSession: false } })
  const { data, error } = await authClient.auth.getUser(match[1])
  if (error || !data.user) return { userId: null, confirmed: false, error: new Response(JSON.stringify({ error: 'Session is invalid. Refresh the page and try again.' }), { status: 401, headers: JSON_HEADERS }) }
  return { userId: data.user.id, confirmed: Boolean(data.user.email_confirmed_at) }
}

async function isActiveAdmin(admin: any, userId: string): Promise<boolean> {
  const { data, error } = await admin.from('admin_memberships').select('role,status')
    .eq('user_id', userId).maybeSingle()
  return !error && data?.status === 'active' && ['admin', 'super_admin'].includes(data.role)
}

async function getBankChannel(baseUrl: string, key: string): Promise<{ id: string; label: string } | null> {
  const response = await fetch(baseUrl.replace(/\/$/, '') + '/payment-channels', {
    headers: { authorization: 'Bearer ' + key, accept: 'application/json' },
    signal: AbortSignal.timeout(12000)
  })
  if (!response.ok) throw new Error('Payment channel lookup failed (' + response.status + ').')
  const payload = await response.json()
  const rows = Array.isArray(payload?.data) ? payload.data : []
  const favoriteBanks = rows.filter((row: any) => row && row.method === 'BANK' && typeof row.id === 'string' && row.isFavorite === true)
  const selected = favoriteBanks.length === 1 ? favoriteBanks[0] : null
  if (!selected) throw new Error('The provider did not return exactly one favorited BANK settlement channel. Checkout is blocked until the destination is verified.')
  return { id: selected.id, label: cleanText(selected.label, 100) }
}

async function handleChannels(request: Request, admin: any, auth: AuthContext, baseUrl: string, key: string): Promise<Response> {
  if (!auth.userId || !auth.confirmed || !await isActiveAdmin(admin, auth.userId)) return json(403, { error: 'Confirmed administrator access is required.' }, request.headers.get('origin'))
  const response = await fetch(baseUrl.replace(/\/$/, '') + '/payment-channels', {
    headers: { authorization: 'Bearer ' + key, accept: 'application/json' }, signal: AbortSignal.timeout(12000)
  })
  if (!response.ok) return json(502, { error: 'ProwlPay could not return the merchant settlement channels.' }, request.headers.get('origin'))
  const payload = await response.json()
  const channels = (Array.isArray(payload?.data) ? payload.data : []).map((row: any) => ({
    id: typeof row?.id === 'string' ? row.id : null,
    label: cleanText(row?.label, 100),
    method: cleanText(row?.method, 20),
    favorite: row?.isFavorite === true
  })).filter((row: any) => row.id)
  return json(200, { channels }, request.headers.get('origin'))
}

const SAFE_PROVIDER_CODES = new Set([
  'INVALID_REQUEST', 'INVALID_AMOUNT', 'INVALID_PHONE', 'INVALID_CHANNEL', 'INVALID_PAYMENT_CHANNEL',
  'UNAUTHORIZED', 'FORBIDDEN', 'RATE_LIMITED', 'NOT_FOUND', 'UNPROCESSABLE_ENTITY',
  'FEATURE_DISABLED', 'DARAJA_BANK_STK_DISABLED', 'INSUFFICIENT_FUNDS', 'DUPLICATE_REFERENCE'
])

function safeProviderCode(payload: any): string {
  const raw = typeof payload?.code === 'string' ? payload.code : typeof payload?.error?.code === 'string' ? payload.error.code : ''
  const candidate = cleanText(raw, 48).toUpperCase()
  return SAFE_PROVIDER_CODES.has(candidate) ? candidate : 'UNCLASSIFIED'
}

function safeProviderMessage(payload: any): string {
  const raw = typeof payload?.message === 'string' ? payload.message : typeof payload?.error?.message === 'string' ? payload.error.message : ''
  const message = raw.toLowerCase()
  if (/channel|settlement|destination/.test(message)) return 'channel_validation'
  if (/phone|mobile|msisdn|telephone|number/.test(message)) return 'phone_validation'
  if (/amount|currency/.test(message)) return 'amount_validation'
  if (/unauthoriz|credential|api key|permission/.test(message)) return 'provider_authorization'
  if (/rate.?limit|too many requests/.test(message)) return 'provider_rate_limited'
  if (/disabled|not enabled|feature/.test(message)) return 'provider_feature_disabled'
  if (/invalid|unprocessable|bad request/.test(message)) return 'request_validation'
  return message ? 'provider_rejected_request' : 'message_unavailable'
}

function safeProviderReference(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const candidate = value.trim()
  if (/\d{8,16}/.test(candidate)) return null
  return candidate.length >= 1 && candidate.length <= 200 && /^[A-Za-z0-9._:-]+$/.test(candidate) ? candidate : null
}

function usableProviderReference(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const candidate = value.trim()
  return candidate.length >= 1 && candidate.length <= 200 && /^[A-Za-z0-9._:-]+$/.test(candidate) ? candidate : null
}

function logProviderDiagnostic(level: 'info' | 'warn', details: Record<string, unknown>): void {
  const entry = {
    event: details.event === 'prowlpay_checkout_provider_rejection' ? details.event : 'prowlpay_checkout_provider_result',
    order_reference: cleanText(String(details.order_reference || ''), 40) || null,
    transaction_id: typeof details.transaction_id === 'string' && UUID_RE.test(details.transaction_id) ? details.transaction_id : null,
    merchant_reference: /^[A-Z0-9]{1,24}$/.test(String(details.merchant_reference || '')) ? details.merchant_reference : null,
    provider_request_attempted: details.provider_request_attempted === true,
    provider_response_received: details.provider_response_received === true,
    provider_http_status: Number.isInteger(details.provider_http_status) ? details.provider_http_status : null,
    provider_code: typeof details.provider_code === 'string' && SAFE_PROVIDER_CODES.has(details.provider_code) ? details.provider_code : 'UNCLASSIFIED',
    provider_message: typeof details.provider_message === 'string' && /^[a-z_]{1,48}$/.test(details.provider_message) ? details.provider_message : 'message_unavailable',
    provider_reference: safeProviderReference(details.provider_reference)
  }
  console[level](JSON.stringify(entry))
}

async function handleStatus(request: Request, admin: any, auth: AuthContext, input: any, baseUrl: string, key: string): Promise<Response> {
  const transactionId = typeof input.transaction_id === 'string' && UUID_RE.test(input.transaction_id) ? input.transaction_id : ''
  const orderId = typeof input.order_id === 'string' && UUID_RE.test(input.order_id) ? input.order_id : ''
  if (!transactionId || !orderId) return json(400, { error: 'Order status request is invalid.' }, request.headers.get('origin'))
  let order: any = null
  let transaction: any = null
  if (auth.userId && auth.confirmed) {
    const { data, error } = await admin.from('orders').select('id,order_reference,order_status,payment_status,total_kes,currency_code,user_id,payment_transactions(id,status,amount_kes,provider_reference,provider_transaction_id,merchant_reference,mpesa_receipt,reconciliation_required,created_at)')
      .eq('id', orderId).eq('user_id', auth.userId).maybeSingle()
    if (error) return json(503, { error: 'Order status is temporarily unavailable.' }, request.headers.get('origin'))
    order = data
    transaction = (data?.payment_transactions || []).find((row: any) => row.id === transactionId)
  } else {
    const token = typeof input.guest_access_token === 'string' && await verifyGuestToken(input.guest_access_token, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '', false) ? input.guest_access_token.toLowerCase() : ''
    if (!token) return json(403, { error: 'Order access could not be verified.' }, request.headers.get('origin'))
    const hash = await sha256Hex(token)
    const { data, error } = await admin.rpc('get_prowlpay_guest_order_status', { p_order_id: orderId, p_token_hash: hash })
    if (error) return json(503, { error: 'Order status is temporarily unavailable.' }, request.headers.get('origin'))
    order = data
    const { data: txRows, error: txError } = await admin.from('payment_transactions').select('id,status,amount_kes,provider_reference,provider_transaction_id,mpesa_receipt,reconciliation_required,created_at').eq('order_id', orderId).limit(10)
    if (txError) return json(503, { error: 'Order status is temporarily unavailable.' }, request.headers.get('origin'))
    transaction = (txRows || []).find((row: any) => row.id === transactionId)
  }
  if (!order || !transaction) return json(404, { error: 'Order status was not found.' }, request.headers.get('origin'))

  if (transaction.provider_reference && (['pending', 'processing', 'requires_action'].includes(transaction.status) || transaction.reconciliation_required === true)) {
    try {
      const statusUrl = baseUrl.replace(/\/$/, '') + '/stk-push/' + encodeURIComponent(transaction.provider_reference) + '/status'
      const response = await fetch(statusUrl, { headers: { authorization: 'Bearer ' + key, accept: 'application/json' }, signal: AbortSignal.timeout(10000) })
      if (response.ok) {
        const provider = await response.json()
        const result = provider?.data
        const status = String(result?.status || '').toUpperCase()
        const amount = Number(result?.amount)
        if (provider?.success === true && Number.isInteger(amount) && amount === Number(transaction.amount_kes) && ['SUCCESS', 'FAILED', 'CANCELLED', 'EXPIRED', 'PENDING'].includes(status)) {
          const eventType = status === 'SUCCESS' ? 'payment.success' : ['FAILED', 'CANCELLED', 'EXPIRED'].includes(status) ? 'payment.failed' : 'payment.pending'
          const sourceId = cleanText(result?.id || result?.mpesaRef || status, 140)
          await admin.rpc('record_prowlpay_event', {
            p_event_id: 'status:' + transaction.id + ':' + status + ':' + sourceId,
            p_event_type: eventType,
            p_merchant_reference: transaction.merchant_reference,
            p_provider_transaction_id: cleanText(result?.id, 200) || null,
            p_amount: amount,
            p_currency: 'KES',
            p_mpesa_receipt: cleanText(result?.mpesaRef, 80) || null,
            p_authoritative: true
          })
        }
      }
    } catch (_) { /* Status polling is advisory; never translate a network error into a payment failure. */ }
  }

  const { data: fresh, error: freshError } = await admin.from('orders').select('id,order_reference,order_status,payment_status,total_kes,currency_code,payment_transactions(id,status,amount_kes,provider_reference,provider_transaction_id,merchant_reference,mpesa_receipt,reconciliation_required,created_at)')
    .eq('id', orderId).maybeSingle()
  if (freshError || !fresh) return json(503, { error: 'Order status is temporarily unavailable.' }, request.headers.get('origin'))
  return json(200, { order: fresh }, request.headers.get('origin'))
}

Deno.serve(async (request: Request) => {
  const origin = request.headers.get('origin')
  if (request.method === 'OPTIONS') {
    const headers = new Headers(JSON_HEADERS)
    if (origin === SITE_ORIGIN) {
      headers.set('access-control-allow-origin', SITE_ORIGIN)
      headers.set('access-control-allow-headers', 'authorization, apikey, content-type, x-client-info')
      headers.set('access-control-allow-methods', 'POST, OPTIONS')
      headers.set('vary', 'Origin')
    }
    return new Response(null, { status: 204, headers })
  }
  if (request.method !== 'POST') return json(405, { error: 'Method not allowed.' }, origin)
  if (origin && origin !== SITE_ORIGIN) return json(403, { error: 'Origin is not allowed.' }, origin)

  const supabaseUrl = Deno.env.get('SUPABASE_URL') || ''
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY') || ''
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || ''
  const baseUrl = Deno.env.get('PROWLPAY_BASE_URL') || ''
  const providerKey = Deno.env.get('PROWLPAY_SECRET_KEY') || ''
  if (!supabaseUrl || !anonKey || !serviceKey) return json(503, { error: 'Checkout service is not configured.' }, origin)
  const admin = createClient(supabaseUrl, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } })
  const auth = await authenticate(request, supabaseUrl, anonKey)
  if (auth.error) return json(401, { error: 'Session is invalid. Refresh the page and try again.' }, origin)

  let raw = ''
  try { raw = await request.text() } catch (_) { return json(400, { error: 'Request body is invalid.' }, origin) }
  if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) return json(413, { error: 'Request is too large.' }, origin)
  let input: any
  try { input = JSON.parse(raw) } catch (_) { return json(400, { error: 'Request body is invalid.' }, origin) }

  if (input?.action === 'guest-session') {
    if (auth.userId && !auth.confirmed) return json(403, { error: 'Confirm your email before continuing.' }, origin)
    if (auth.userId && auth.confirmed) return json(200, { guest_access_token: null }, origin)
    const clientIp = trustedClientIp(request)
    if (!clientIp) {
      console.error(JSON.stringify({ event: 'prowlpay_guest_session_unavailable', reason: 'trusted_client_ip_missing' }))
      return json(503, { error: 'Secure checkout could not establish your session. Please try again shortly.' }, origin)
    }
    let ipHash: string
    try { ipHash = await hmacSha256Hex(serviceKey, 'ip:' + clientIp) }
    catch (_) { return json(503, { error: 'Secure checkout could not establish your session. Please try again shortly.' }, origin) }
    const { data: allowed, error } = await admin.rpc('consume_prowlpay_guest_session_issue', { p_client_ip_hash: ipHash })
    if (error) {
      console.error(JSON.stringify({ event: 'prowlpay_guest_session_unavailable', reason: 'limiter_rpc_failed', code: /^[0-9A-Z]{5}$/.test(String(error.code || '')) ? error.code : 'UNKNOWN' }))
      return json(503, { error: 'Secure checkout could not establish your session. Please try again shortly.' }, origin)
    }
    if (allowed === false) return json(429, { error: 'Checkout has reached its temporary request limit. Please wait and try again.' }, origin)
    if (allowed !== true) {
      console.error(JSON.stringify({ event: 'prowlpay_guest_session_unavailable', reason: 'limiter_returned_invalid_result' }))
      return json(503, { error: 'Secure checkout could not establish your session. Please try again shortly.' }, origin)
    }
    return json(200, { guest_access_token: await issueGuestToken(serviceKey) }, origin)
  }

  if (input?.action === 'availability') {
    const { data: delivery, error } = await admin.from('business_settings').select('setting_value')
      .eq('setting_key', 'checkout.delivery_fee_kes').maybeSingle()
    const fee = Number(delivery?.setting_value)
    const deliveryReady = !error && Boolean(delivery) && Number.isSafeInteger(fee) && fee >= 0 && fee <= 100000000
    const paymentsReady = LIVE_CHECKOUT_ENABLED
    return json(200, { delivery_configured: deliveryReady, delivery_fee_kes: deliveryReady ? fee : null, payments_enabled: paymentsReady, ready: deliveryReady && paymentsReady }, origin)
  }
  if (input?.action === 'channels') {
    if (!baseUrl.startsWith('https://') || !providerKey) return json(503, { error: 'ProwlPay server credentials are not configured.' }, origin)
    try { return await handleChannels(request, admin, auth, baseUrl, providerKey) }
    catch (_) { return json(502, { error: 'ProwlPay merchant channel lookup failed.' }, origin) }
  }
  if (input?.action === 'status') {
    if (!baseUrl.startsWith('https://') || !providerKey) return json(503, { error: 'Payment status is temporarily unavailable.' }, origin)
    try { return await handleStatus(request, admin, auth, input, baseUrl, providerKey) }
    catch (_) { return json(503, { error: 'Payment status is temporarily unavailable.' }, origin) }
  }
  if (input?.action !== 'start') return json(400, { error: 'Checkout action is invalid.' }, origin)

  if (!LIVE_CHECKOUT_ENABLED) return json(503, { error: 'M-Pesa checkout is not enabled for live customer payments yet.' }, origin)
  if (!baseUrl.startsWith('https://') || !providerKey) return json(503, { error: 'ProwlPay server credentials are not configured.' }, origin)

  const idempotencyKey = typeof input.idempotency_key === 'string' && UUID_RE.test(input.idempotency_key) ? input.idempotency_key : ''
  const phone = normalizePhone(input.phone)
  const name = cleanText(input.customer_name, 160)
  const email = cleanText(input.customer_email, 320).toLowerCase()
  const address = input.shipping_address && typeof input.shipping_address === 'object' && !Array.isArray(input.shipping_address) ? input.shipping_address : null
  const items = Array.isArray(input.items) ? input.items : null
  if (!idempotencyKey || !phone || name.length < 1 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !address || !items || items.length < 1 || items.length > 50) {
    return json(400, { error: 'Check your name, email, Kenyan M-Pesa number, delivery address, and cart items.' }, origin)
  }
  const addressFields = ['address_line_1', 'city', 'county']
  const safeAddress: Record<string, string> = { country: 'KE' }
  if (address.country !== 'KE') return json(400, { error: 'Delivery is currently available only within Kenya.' }, origin)
  for (const field of addressFields) {
    const value = cleanText(address[field], 160)
    if (!value) return json(400, { error: 'Enter your street address, town or city, and county.' }, origin)
    safeAddress[field] = value
  }
  const addressLine2 = cleanText(address.address_line_2, 160)
  const postalCode = cleanText(address.postal_code, 24)
  const instructions = cleanText(address.delivery_instructions, 500)
  const recipientName = cleanText(address.recipient_name, 160)
  if (recipientName) safeAddress.recipient_name = recipientName
  if (addressLine2) safeAddress.address_line_2 = addressLine2
  if (postalCode) safeAddress.postal_code = postalCode
  if (instructions) safeAddress.delivery_instructions = instructions
  const normalizedItems: Array<{ product_id: string; quantity: number }> = []
  const seen = new Set<string>()
  for (const item of items) {
    if (!item || typeof item.product_id !== 'string' || !UUID_RE.test(item.product_id) || !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 99 || seen.has(item.product_id)) {
      return json(400, { error: 'Your cart contains an invalid or duplicate item. Review it and try again.' }, origin)
    }
    seen.add(item.product_id)
    normalizedItems.push({ product_id: item.product_id, quantity: item.quantity })
  }

  let guestToken: string | null = null
  let userId: string | null = auth.userId && auth.confirmed ? auth.userId : null
  if (!userId) {
    if (auth.userId && !auth.confirmed) return json(403, { error: 'Confirm your email or sign out to continue with secure guest checkout.' }, origin)
    if (!await verifyGuestToken(input.guest_access_token, serviceKey, true)) return json(403, { error: 'Secure checkout session is missing or expired. Refresh checkout and try again.' }, origin)
    guestToken = String(input.guest_access_token).toLowerCase()
  }
  const guestHash = guestToken ? await sha256Hex(guestToken) : null
  const clientIp = trustedClientIp(request)
  if (!clientIp) {
    console.error(JSON.stringify({ event: 'prowlpay_checkout_rate_limit_unavailable', reason: 'trusted_client_ip_missing', stk_request_attempted: false }))
    return json(503, { error: 'Checkout security checks are temporarily unavailable. Please try again shortly.' }, origin)
  }
  let customerSessionHash = ''
  let clientIpHash = ''
  try {
    customerSessionHash = await hmacSha256Hex(serviceKey, (userId ? 'user:' + userId : 'guest:' + guestToken))
    clientIpHash = await hmacSha256Hex(serviceKey, 'ip:' + clientIp)
  } catch (_) {
    console.error(JSON.stringify({ event: 'prowlpay_checkout_rate_limit_unavailable', reason: 'key_derivation_failed', stk_request_attempted: false }))
    return json(503, { error: 'Checkout security checks are temporarily unavailable. Please try again shortly.' }, origin)
  }

  const { data: delivery, error: deliveryError } = await admin.from('business_settings').select('setting_value')
    .eq('setting_key', 'checkout.delivery_fee_kes').maybeSingle()
  const fee = Number(delivery?.setting_value)
  if (deliveryError || !delivery || !Number.isSafeInteger(fee) || fee < 0 || fee > 100000000) return json(422, { error: 'Checkout is not available yet: the shop delivery fee has not been configured. Please contact the store before placing an order.' }, origin)

  let channel: { id: string; label: string } | null
  try { channel = await getBankChannel(baseUrl, providerKey) }
  catch (error) { return json(503, { error: error instanceof Error ? error.message : 'Merchant settlement channel is not ready.' }, origin) }

  const { data: checkout, error: createError } = await admin.rpc('create_prowlpay_checkout_v2', {
    p_idempotency_key: idempotencyKey, p_user_id: userId, p_customer_name: name,
    p_customer_email: email, p_customer_telephone: phone, p_shipping_address: safeAddress,
    p_items: normalizedItems, p_guest_access_token_hash: guestHash,
    p_customer_session_hash: customerSessionHash, p_client_ip_hash: clientIpHash
  })
  if (createError) {
    if (String(createError.message || '').includes('Delivery fee is not configured')) return json(422, { error: 'Checkout is not available yet: the shop delivery fee has not been configured. Please contact the store before placing an order.' }, origin)
    if (String(createError.message || '').includes('no longer available')) return json(409, { error: 'A product or quantity in your cart is no longer available. Review your cart and try again.' }, origin)
    if (createError.code === '22023') return json(400, { error: 'The order could not be validated. Review your details and cart, then try again.' }, origin)
    if (createError.code === '42501') return json(403, { error: 'This checkout request could not be authorized.' }, origin)
    console.error(JSON.stringify({ event: 'prowlpay_checkout_prepare_failed', stage: 'create_order_rpc', code: /^[0-9A-Z]{5}$/.test(String(createError.code || '')) ? createError.code : 'UNKNOWN', stk_request_attempted: false }))
    return json(503, { error: 'Checkout security checks are temporarily unavailable. Please try again shortly.' }, origin)
  }
  if (checkout?.rate_limited === true) {
    const limitScope = checkout.rate_limit_scope
    if (limitScope !== 'customer_session' && limitScope !== 'ip') {
      console.error(JSON.stringify({ event: 'prowlpay_checkout_rate_limit_unavailable', reason: 'invalid_limit_scope', stk_request_attempted: false }))
      return json(503, { error: 'Checkout security checks are temporarily unavailable. Please try again shortly.' }, origin)
    }
    console.warn(JSON.stringify({ event: 'prowlpay_checkout_rate_limited', scope: limitScope, order_created: false, stk_request_attempted: false }))
    return json(429, { error: 'Checkout has reached its temporary request limit. Please wait and try again.' }, origin)
  }
  if (checkout?.rate_limited !== undefined && checkout.rate_limited !== false) {
    console.error(JSON.stringify({ event: 'prowlpay_checkout_rate_limit_unavailable', reason: 'invalid_limit_result', stk_request_attempted: false }))
    return json(503, { error: 'Checkout security checks are temporarily unavailable. Please try again shortly.' }, origin)
  }
  if (!checkout || !checkout.transaction_id || !checkout.order_id) return json(503, { error: 'Checkout could not be prepared.' }, origin)
  const baseResult: Record<string, unknown> = {
    order_id: checkout.order_id, order_reference: checkout.order_reference,
    transaction_id: checkout.transaction_id, amount_kes: checkout.amount_kes,
    payment_status: checkout.payment_status, provider_reference: checkout.provider_reference || null
  }
  if (guestToken) baseResult.guest_access_token = guestToken
  if (checkout.payment_status === 'paid' || checkout.provider_reference || (!checkout.created && checkout.payment_status !== 'pending')) {
    return json(200, { order: baseResult, message: 'This checkout request was already recorded; no second payment prompt was sent.' }, origin)
  }

  const { data: claimed, error: claimError } = await admin.rpc('claim_prowlpay_initiation', { p_transaction_id: checkout.transaction_id })
  if (claimError) {
    console.error(JSON.stringify({ event: 'prowlpay_checkout_initiation_claim_failed', code: /^[0-9A-Z]{5}$/.test(String(claimError.code || '')) ? claimError.code : 'UNKNOWN', stk_request_attempted: false }))
    return json(503, { order: baseResult, error: 'Payment status is being checked before another prompt can be requested. Please refresh shortly.' }, origin)
  }
  if (claimed === false) {
    return json(200, { order: baseResult, message: 'Payment initiation is already being processed. Check the status before trying again.' }, origin)
  }
  if (claimed !== true) {
    console.error(JSON.stringify({ event: 'prowlpay_checkout_initiation_claim_failed', code: 'INVALID_RESULT', stk_request_attempted: false }))
    return json(503, { order: baseResult, error: 'Payment status is being checked before another prompt can be requested. Please refresh shortly.' }, origin)
  }

  let providerRequestAttempted = false
  let providerResponseReceived = false
  let providerHttpStatus: number | null = null
  let providerReference: string | null = null
  let providerDiagnosticLogged = false
  try {
    providerRequestAttempted = true
    const response = await fetch(baseUrl.replace(/\/$/, '') + '/stk-push', {
      method: 'POST', headers: { authorization: 'Bearer ' + providerKey, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        phone, amount: Number(checkout.amount_kes), reference: checkout.merchant_reference,
        description: 'Knit & Crochet order', paymentChannelId: channel?.id
      }),
      signal: AbortSignal.timeout(20000)
    })
    providerResponseReceived = true
    providerHttpStatus = response.status
    const payload = await response.json().catch(() => ({}))
    const data = payload?.data || {}
    const rawProviderReference = data.provider_reference || payload?.provider_reference
    const acceptedProviderReference = usableProviderReference(rawProviderReference)
    providerReference = safeProviderReference(rawProviderReference)
    logProviderDiagnostic(response.status >= 400 && response.status < 500 ? 'warn' : 'info', {
      event: response.status >= 400 && response.status < 500 ? 'prowlpay_checkout_provider_rejection' : 'prowlpay_checkout_provider_result',
      order_reference: checkout.order_reference,
      transaction_id: checkout.transaction_id,
      merchant_reference: checkout.merchant_reference,
      provider_request_attempted: true,
      provider_response_received: true,
      provider_http_status: response.status,
      provider_code: safeProviderCode(payload),
      provider_message: safeProviderMessage(payload),
      provider_reference: providerReference
    })
    providerDiagnosticLogged = true
    if (response.ok && payload?.success === true && acceptedProviderReference) {
      const { error: recordError } = await admin.rpc('record_prowlpay_initiation', { p_transaction_id: checkout.transaction_id, p_provider_reference: acceptedProviderReference, p_result: 'accepted' })
      if (recordError) throw recordError
      baseResult.payment_status = 'requires_action'
      baseResult.provider_reference = acceptedProviderReference
      return json(200, { order: baseResult, message: 'Payment prompt requested. Confirm on your phone; order status changes only after provider confirmation.' }, origin)
    }
    if (response.status >= 400 && response.status < 500) {
      const { error: recordError } = await admin.rpc('record_prowlpay_initiation', { p_transaction_id: checkout.transaction_id, p_provider_reference: null, p_result: 'rejected' })
      if (recordError) throw recordError
      return json(502, { order: baseResult, error: 'ProwlPay rejected the payment request. No successful payment was recorded; contact the store if your phone displayed a prompt.' }, origin)
    }
    // Ambiguous server/network failures retain processing and inventory reservation. Never retry a potentially accepted charge automatically.
    return json(202, { order: baseResult, message: 'The payment request is awaiting provider confirmation. Do not submit it again; refresh the order status.' }, origin)
  } catch (_) {
    if (!providerDiagnosticLogged) {
      logProviderDiagnostic('warn', {
        event: 'prowlpay_checkout_provider_result',
        order_reference: checkout.order_reference,
        transaction_id: checkout.transaction_id,
        merchant_reference: checkout.merchant_reference,
        provider_request_attempted: providerRequestAttempted,
        provider_response_received: providerResponseReceived,
        provider_http_status: providerHttpStatus,
        provider_code: 'UNCLASSIFIED',
        provider_message: providerResponseReceived ? 'response_processing_error' : 'transport_error',
        provider_reference: providerReference
      })
    } else {
      console.error(JSON.stringify({
        event: 'prowlpay_checkout_state_record_failed',
        transaction_id: UUID_RE.test(String(checkout.transaction_id || '')) ? checkout.transaction_id : null,
        provider_request_attempted: providerRequestAttempted,
        provider_response_received: providerResponseReceived,
        provider_http_status: providerHttpStatus,
        provider_reference: providerReference
      }))
    }
    return json(202, { order: baseResult, message: 'The payment request may still be processing. Do not submit it again; refresh the order status.' }, origin)
  }
})
