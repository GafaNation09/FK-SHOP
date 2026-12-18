import { createClient } from 'npm:@supabase/supabase-js@^2.112.3'
import { hmacSha256Hex, issueGuestToken, sha256Hex, trustedClientIp, verifyGuestToken } from './security.ts'
import { MAX_KES_AMOUNT, PAYSTACK_API_ORIGIN, PAYSTACK_PROVIDER, normalizeKenyanMpesaPhone, paystackMpesaChargeAmountSubunits, paystackSubunitsMatchKes } from './payment-utils.ts'

const SITE_ORIGIN = 'https://knitcrochetbyfaith.co.ke'
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const MAX_BODY_BYTES = 32_768
const LIVE_ENABLED = true

type AuthContext = { userId: string | null; confirmed: boolean; error?: boolean }
type ProviderVerification = { status: 'success' | 'failed' | 'pending' | 'unknown'; transactionId: string | null; receipt: string | null; amountKes: number | null; mismatch: boolean }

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

function redactedProviderRejection(payload: any, httpStatus: number): { summary: string; providerStatus: string | null; providerCode: string | null } {
  const message = cleanText(payload?.message || payload?.error || payload?.data?.message, 240).replace(/[\r\n]+/g, ' ')
  const providerStatus = cleanText(payload?.data?.status, 80).toLowerCase() || null
  const providerCode = cleanText(payload?.data?.code || payload?.code, 80) || null
  const parts = [`HTTP ${httpStatus}`]
  if (providerCode) parts.push(`code=${providerCode}`)
  if (providerStatus) parts.push(`status=${providerStatus}`)
  if (message) parts.push(message)
  return { summary: parts.join(': ').slice(0, 500), providerStatus, providerCode }
}

async function authenticate(request: Request, url: string, anonKey: string): Promise<AuthContext> {
  const header = request.headers.get('authorization') || ''
  const match = header.match(/^Bearer\s+(.+)$/i)
  if (!match || match[1] === (request.headers.get('apikey') || '')) return { userId: null, confirmed: false }
  const authClient = createClient(url, anonKey, { auth: { autoRefreshToken: false, persistSession: false } })
  const { data, error } = await authClient.auth.getUser(match[1])
  if (error || !data.user) return { userId: null, confirmed: false, error: true }
  return { userId: data.user.id, confirmed: Boolean(data.user.email_confirmed_at) }
}

function paystackReady(secret: string, webhookSecret: string): boolean {
  return LIVE_ENABLED && secret.startsWith('sk_live_') && webhookSecret.startsWith('whsec_')
}

async function verifiedProviderTransaction(reference: string, expectedKes: number, secret: string): Promise<ProviderVerification> {
  const response = await fetch(PAYSTACK_API_ORIGIN + '/transaction/verify/' + encodeURIComponent(reference), {
    headers: { authorization: 'Bearer ' + secret, accept: 'application/json' },
    signal: AbortSignal.timeout(12_000),
  })
  if (!response.ok) return { status: 'unknown', transactionId: null, receipt: null, amountKes: null, mismatch: false }
  const payload = await response.json().catch(() => null)
  const data = payload?.data
  if (payload?.status !== true || !data || data.reference !== reference) {
    return { status: 'unknown', transactionId: null, receipt: null, amountKes: null, mismatch: false }
  }
  const channelOkay = data.channel === 'mobile_money'
  const currencyOkay = data.currency === 'KES'
  const amountOkay = paystackSubunitsMatchKes(expectedKes, data.amount)
  if (!channelOkay || !currencyOkay || !amountOkay) {
    return { status: 'unknown', transactionId: null, receipt: null, amountKes: null, mismatch: true }
  }
  const rawStatus = String(data.status || '').toLowerCase()
  const status = rawStatus === 'success' ? 'success'
    : ['failed', 'abandoned'].includes(rawStatus) ? 'failed'
      : ['pending', 'ongoing', 'processing'].includes(rawStatus) ? 'pending' : 'unknown'
  const id = typeof data.id === 'string' ? cleanText(data.id, 200)
    : Number.isSafeInteger(data.id) && data.id > 0 ? String(data.id) : null
  const receipt = cleanText(data.receipt_number, 80) || null
  return { status, transactionId: id, receipt, amountKes: expectedKes, mismatch: false }
}

async function recordVerifiedEvent(admin: any, transaction: any, reference: string, verification: ProviderVerification): Promise<string | null> {
  if (verification.mismatch) {
    await admin.from('payment_transactions').update({ reconciliation_required: true }).eq('id', transaction.id).eq('provider', PAYSTACK_PROVIDER)
    await admin.from('orders').update({ reconciliation_next_attempt_at: new Date(Date.now() + 5 * 60_000).toISOString() }).eq('id', transaction.order_id)
    return 'mismatch'
  }
  if (verification.status === 'unknown') return null
  const eventType = verification.status === 'success' ? 'payment.success'
    : verification.status === 'failed' ? 'payment.failed' : 'payment.pending'
  const eventId = 'verify:' + transaction.id + ':' + verification.status + ':' + (verification.transactionId || reference).slice(0, 100)
  const { data, error } = await admin.rpc('record_paystack_event_v1', {
    p_event_id: eventId,
    p_event_type: eventType,
    p_merchant_reference: reference,
    p_provider_transaction_id: verification.transactionId,
    p_amount: verification.amountKes,
    p_currency: 'KES',
    p_mpesa_receipt: verification.receipt,
    p_authoritative: true,
  })
  if (error) {
    console.error(JSON.stringify({ event: 'paystack_event_record_failed', transaction_id: transaction.id, code: /^[0-9A-Z]{5}$/.test(String(error.code || '')) ? error.code : 'UNKNOWN' }))
    return null
  }
  return typeof data === 'string' ? data : 'processed'
}

async function getTransactionForCustomer(admin: any, auth: AuthContext, input: any, serviceKey: string) {
  const orderId = typeof input.order_id === 'string' && UUID_RE.test(input.order_id) ? input.order_id : ''
  const transactionId = typeof input.transaction_id === 'string' && UUID_RE.test(input.transaction_id) ? input.transaction_id : ''
  if (!orderId || !transactionId) return null
  let order: any
  if (auth.userId && auth.confirmed) {
    const { data, error } = await admin.from('orders')
      .select('id,order_reference,order_status,payment_status,total_kes,currency_code,user_id,reconciliation_next_attempt_at,inventory_reconciliation_required')
      .eq('id', orderId).eq('user_id', auth.userId).maybeSingle()
    if (error || !data) return null
    order = data
  } else {
    const token = typeof input.guest_access_token === 'string' && await verifyGuestToken(input.guest_access_token, serviceKey, false)
      ? input.guest_access_token.toLowerCase() : ''
    if (!token) return null
    const hash = await sha256Hex(token)
    const { data, error } = await admin.rpc('get_paystack_guest_order_status_v1', { p_order_id: orderId, p_token_hash: hash })
    if (error || !data) return null
    const { data: guestOrder, error: orderError } = await admin.from('orders')
      .select('id,order_reference,order_status,payment_status,total_kes,currency_code,reconciliation_next_attempt_at,inventory_reconciliation_required')
      .eq('id', orderId).is('user_id', null).eq('guest_access_token_hash', hash).maybeSingle()
    if (orderError || !guestOrder) return null
    order = guestOrder
  }
  const { data: transaction, error: transactionError } = await admin.from('payment_transactions')
    .select('id,order_id,provider,status,amount_kes,currency_code,provider_reference,merchant_reference,provider_transaction_id,mpesa_receipt,reconciliation_required,created_at')
    .eq('id', transactionId).eq('order_id', orderId).eq('provider', PAYSTACK_PROVIDER).maybeSingle()
  if (transactionError || !transaction) return null
  return { order, transaction }
}

async function updateStatusCheckCooldown(admin: any, orderId: string): Promise<boolean> {
  const now = new Date().toISOString()
  const next = new Date(Date.now() + 15_000).toISOString()
  const { data, error } = await admin.from('orders').update({ reconciliation_next_attempt_at: next })
    .eq('id', orderId).or('reconciliation_next_attempt_at.is.null,reconciliation_next_attempt_at.lte.' + now)
    .select('id').maybeSingle()
  return !error && Boolean(data)
}

async function handleStatus(request: Request, admin: any, auth: AuthContext, input: any, serviceKey: string, paystackKey: string): Promise<Response> {
  const found = await getTransactionForCustomer(admin, auth, input, serviceKey)
  if (!found) return json(404, { error: 'Order status was not found.' }, request.headers.get('origin'))
  const { order, transaction } = found
  if (!Number.isSafeInteger(Number(order.total_kes)) || Number(order.total_kes) !== Number(transaction.amount_kes)) {
    return json(503, { error: 'Order status is being reconciled. Please check again shortly.' }, request.headers.get('origin'))
  }
  if ((transaction.provider_reference && ['pending', 'processing', 'requires_action'].includes(transaction.status)) || transaction.reconciliation_required) {
    if (await updateStatusCheckCooldown(admin, order.id)) {
      try {
        const verified = await verifiedProviderTransaction(transaction.provider_reference || transaction.merchant_reference, Number(transaction.amount_kes), paystackKey)
        await recordVerifiedEvent(admin, transaction, transaction.merchant_reference || transaction.provider_reference, verified)
      } catch (_) { /* Network errors remain pending; never map transport failures to a payment failure. */ }
    }
  }
  const { data: freshOrder, error: orderError } = await admin.from('orders')
    .select('id,order_reference,order_status,payment_status,total_kes,currency_code')
    .eq('id', order.id).maybeSingle()
  const { data: freshTx, error: txError } = await admin.from('payment_transactions')
    .select('id,status,amount_kes,currency_code,provider_reference,merchant_reference,provider_transaction_id,mpesa_receipt,reconciliation_required,created_at')
    .eq('id', transaction.id).eq('order_id', order.id).eq('provider', PAYSTACK_PROVIDER).maybeSingle()
  if (orderError || txError || !freshOrder || !freshTx) return json(503, { error: 'Order status is temporarily unavailable.' }, request.headers.get('origin'))
  freshOrder.payment_transactions = [freshTx]
  return json(200, { order: freshOrder }, request.headers.get('origin'))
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
  const paystackKey = Deno.env.get('PAYSTACK_SECRET_KEY') || ''
  const webhookSecret = Deno.env.get('PAYSTACK_WEBHOOK_SECRET') || ''
  if (!supabaseUrl || !anonKey || !serviceKey) return json(503, { error: 'Secure checkout is temporarily unavailable.' }, origin)
  const admin = createClient(supabaseUrl, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } })
  const auth = await authenticate(request, supabaseUrl, anonKey)
  if (auth.error) return json(401, { error: 'Your session could not be verified. Refresh and try again.' }, origin)

  let raw = ''
  try { raw = await request.text() } catch (_) { return json(400, { error: 'Request body is invalid.' }, origin) }
  if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) return json(413, { error: 'Request is too large.' }, origin)
  let input: any
  try { input = JSON.parse(raw) } catch (_) { return json(400, { error: 'Request body is invalid.' }, origin) }

  if (input?.action === 'guest-session') {
    if (auth.userId && !auth.confirmed) return json(403, { error: 'Confirm your email before continuing.' }, origin)
    if (auth.userId && auth.confirmed) return json(200, { guest_access_token: null }, origin)
    const ip = trustedClientIp(request)
    if (!ip) return json(503, { error: 'Secure checkout could not establish your session. Try again shortly.' }, origin)
    let ipHash: string
    try { ipHash = await hmacSha256Hex(serviceKey, 'ip:' + ip) } catch (_) { return json(503, { error: 'Secure checkout could not establish your session. Try again shortly.' }, origin) }
    const { data: allowed, error } = await admin.rpc('consume_guest_session_issue', { p_client_ip_hash: ipHash })
    if (error) {
      console.error(JSON.stringify({ event: 'paystack_guest_session_limit_unavailable', code: /^[0-9A-Z]{5}$/.test(String(error.code || '')) ? error.code : 'UNKNOWN' }))
      return json(503, { error: 'Secure checkout could not establish your session. Try again shortly.' }, origin)
    }
    if (allowed === false) return json(429, { error: 'Checkout has reached its temporary request limit. Please wait and try again.' }, origin)
    if (allowed !== true) return json(503, { error: 'Secure checkout could not establish your session. Try again shortly.' }, origin)
    return json(200, { guest_access_token: await issueGuestToken(serviceKey) }, origin)
  }

  if (input?.action === 'availability') {
    const { data: delivery, error } = await admin.from('business_settings').select('setting_value').eq('setting_key', 'checkout.delivery_fee_kes').maybeSingle()
    const fee = Number(delivery?.setting_value)
    const deliveryReady = !error && Boolean(delivery) && Number.isSafeInteger(fee) && fee >= 0 && fee <= MAX_KES_AMOUNT
    const configured = paystackReady(paystackKey, webhookSecret)
    return json(200, { delivery_configured: deliveryReady, delivery_fee_kes: deliveryReady ? fee : null, payments_enabled: configured, ready: deliveryReady && configured }, origin)
  }

  if (input?.action === 'status') {
    if (!paystackReady(paystackKey, webhookSecret)) return json(503, { error: 'Payment status is temporarily unavailable.' }, origin)
    try { return await handleStatus(request, admin, auth, input, serviceKey, paystackKey) }
    catch (_) { return json(503, { error: 'Payment status is temporarily unavailable.' }, origin) }
  }
  if (input?.action !== 'start') return json(400, { error: 'Checkout action is invalid.' }, origin)
  if (!paystackReady(paystackKey, webhookSecret)) return json(503, { error: 'M-Pesa checkout is not currently available.' }, origin)

  const idempotencyKey = typeof input.idempotency_key === 'string' && UUID_RE.test(input.idempotency_key) ? input.idempotency_key : ''
  const phone = normalizeKenyanMpesaPhone(input.phone)
  const name = cleanText(input.customer_name, 160)
  const email = cleanText(input.customer_email, 320).toLowerCase()
  const address = input.shipping_address && typeof input.shipping_address === 'object' && !Array.isArray(input.shipping_address) ? input.shipping_address : null
  const rawItems = Array.isArray(input.items) ? input.items : null
  if (!idempotencyKey || !phone || name.length < 1 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !address || !rawItems || rawItems.length < 1 || rawItems.length > 50) {
    return json(400, { error: 'Check your name, email, Kenyan M-Pesa number, delivery address, and cart items.' }, origin)
  }
  if (address.country !== 'KE') return json(400, { error: 'Delivery is currently available only within Kenya.' }, origin)
  const safeAddress: Record<string, string> = { country: 'KE' }
  for (const field of ['address_line_1', 'city', 'county']) {
    const value = cleanText(address[field], 160)
    if (!value) return json(400, { error: 'Enter your street address, town or city, and county.' }, origin)
    safeAddress[field] = value
  }
  for (const [field, max] of [['address_line_2', 160], ['postal_code', 24], ['delivery_instructions', 500], ['recipient_name', 160]] as const) {
    const value = cleanText(address[field], max)
    if (value) safeAddress[field] = value
  }
  const items: Array<{ product_id: string; quantity: number; selected_options?: Record<string, string> }> = []
  const seen = new Set<string>()
  for (const item of rawItems) {
    if (!item || typeof item.product_id !== 'string' || !UUID_RE.test(item.product_id) || !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 99 || seen.has(item.product_id)) {
      return json(400, { error: 'Your cart contains an invalid or duplicate item. Review it and try again.' }, origin)
    }
    seen.add(item.product_id)
    const normalized: { product_id: string; quantity: number; selected_options?: Record<string, string> } = { product_id: item.product_id, quantity: item.quantity }
    if (item.selected_options !== undefined) {
      if (!item.selected_options || typeof item.selected_options !== 'object' || Array.isArray(item.selected_options) || Object.keys(item.selected_options).length > 20) return json(400, { error: 'Product options are invalid.' }, origin)
      const options: Record<string, string> = {}
      for (const [key, value] of Object.entries(item.selected_options)) {
        if (!/^[a-zA-Z0-9_-]{1,50}$/.test(key) || typeof value !== 'string' || value.length > 160) return json(400, { error: 'Product options are invalid.' }, origin)
        options[key] = value.trim()
      }
      normalized.selected_options = options
    }
    items.push(normalized)
  }

  const userId = auth.userId && auth.confirmed ? auth.userId : null
  let guestToken: string | null = null
  if (!userId) {
    if (auth.userId && !auth.confirmed) return json(403, { error: 'Confirm your email or sign out to continue as a guest.' }, origin)
    if (!await verifyGuestToken(input.guest_access_token, serviceKey, true)) return json(403, { error: 'Secure checkout session is missing or expired. Refresh checkout and try again.' }, origin)
    guestToken = String(input.guest_access_token).toLowerCase()
  }
  const guestHash = guestToken ? await sha256Hex(guestToken) : null
  const clientIp = trustedClientIp(request)
  if (!clientIp) return json(503, { error: 'Checkout security checks are temporarily unavailable.' }, origin)
  let sessionHash: string
  let ipHash: string
  try {
    sessionHash = await hmacSha256Hex(serviceKey, userId ? 'user:' + userId : 'guest:' + guestToken)
    ipHash = await hmacSha256Hex(serviceKey, 'ip:' + clientIp)
  } catch (_) { return json(503, { error: 'Checkout security checks are temporarily unavailable.' }, origin) }

  const { data: delivery, error: deliveryError } = await admin.from('business_settings').select('setting_value').eq('setting_key', 'checkout.delivery_fee_kes').maybeSingle()
  const fee = Number(delivery?.setting_value)
  if (deliveryError || !delivery || !Number.isSafeInteger(fee) || fee < 0 || fee > MAX_KES_AMOUNT) return json(503, { error: 'Checkout pricing is temporarily unavailable.' }, origin)

  const { data: checkout, error: createError } = await admin.rpc('create_paystack_checkout_v1', {
    p_idempotency_key: idempotencyKey,
    p_user_id: userId,
    p_customer_name: name,
    p_customer_email: email,
    p_customer_telephone: phone,
    p_shipping_address: safeAddress,
    p_items: items,
    p_guest_access_token_hash: guestHash,
    p_customer_session_hash: sessionHash,
    p_client_ip_hash: ipHash,
  })
  if (createError) {
    if (String(createError.message || '').includes('Delivery fee is not configured')) return json(422, { error: 'Checkout pricing is not configured. No order or payment was created.' }, origin)
    if (String(createError.message || '').includes('no longer available')) return json(409, { error: 'A product or quantity is no longer available. Review your cart and try again.' }, origin)
    if (createError.code === '22023') return json(400, { error: 'The order could not be validated. Review your details and cart.' }, origin)
    if (createError.code === '42501') return json(403, { error: 'This checkout request could not be authorized.' }, origin)
    console.error(JSON.stringify({ event: 'paystack_checkout_prepare_failed', code: /^[0-9A-Z]{5}$/.test(String(createError.code || '')) ? createError.code : 'UNKNOWN' }))
    return json(503, { error: 'Checkout security checks are temporarily unavailable.' }, origin)
  }
  if (checkout?.rate_limited === true) {
    if (!['customer_session', 'ip'].includes(checkout.rate_limit_scope)) return json(503, { error: 'Checkout security checks are temporarily unavailable.' }, origin)
    return json(429, { error: 'Checkout has reached its temporary request limit. Please wait and try again.' }, origin)
  }
  if (!checkout?.order_id || !checkout?.transaction_id) return json(503, { error: 'Checkout could not be prepared.' }, origin)
  const order: Record<string, unknown> = {
    order_id: checkout.order_id,
    order_reference: checkout.order_reference,
    transaction_id: checkout.transaction_id,
    amount_kes: checkout.amount_kes,
    payment_status: checkout.payment_status,
    provider_reference: checkout.provider_reference || null,
    merchant_reference: checkout.merchant_reference || null,
  }
  if (guestToken) order.guest_access_token = guestToken
  if (checkout.payment_status === 'paid' || checkout.provider_reference || checkout.active_attempt === true || checkout.created === false) {
    return json(200, { order, message: 'This order already has a payment attempt. Its status is being checked; no second prompt was sent.' }, origin)
  }
  const amountSubunits = paystackMpesaChargeAmountSubunits(checkout.amount_kes)
  if (amountSubunits === null) return json(503, { order, error: 'The order amount could not be validated for M-Pesa.' }, origin)

  const { data: claimed, error: claimError } = await admin.rpc('claim_paystack_initiation_v1', { p_transaction_id: checkout.transaction_id })
  if (claimError || claimed !== true) {
    await admin.from('payment_transactions').update({ reconciliation_required: true }).eq('id', checkout.transaction_id).eq('provider', PAYSTACK_PROVIDER)
    await admin.from('orders').update({ reconciliation_next_attempt_at: new Date(Date.now() + 15_000).toISOString() }).eq('id', checkout.order_id)
    return json(202, { order, message: 'Your order is recorded and its payment status is being checked. Do not submit another payment request.' }, origin)
  }

  const reference = String(checkout.merchant_reference || '')
  if (!/^[A-Za-z0-9.-]{1,100}$/.test(reference)) return json(503, { order, error: 'The payment reference could not be validated.' }, origin)
  try {
    const response = await fetch(PAYSTACK_API_ORIGIN + '/charge', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + paystackKey, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        email,
        amount: amountSubunits,
        currency: 'KES',
        reference,
        mobile_money: { phone, provider: 'mpesa' },
        metadata: { order_reference: String(checkout.order_reference || ''), payment_provider: 'kcbf_paystack_mpesa' },
      }),
      signal: AbortSignal.timeout(20_000),
    })
    const payload = await response.json().catch(() => null)
    const data = payload?.data || {}
    const providerReference = typeof data.reference === 'string' && data.reference.length <= 200 ? data.reference : ''
    if (response.status >= 400 && response.status < 500) {
      const rejection = redactedProviderRejection(payload, response.status)
      console.warn(JSON.stringify({
        event: 'paystack_charge_rejected',
        provider_http_status: response.status,
        provider_status: rejection.providerStatus,
        provider_code: rejection.providerCode,
        provider_message: rejection.summary,
        provider_reference_present: Boolean(providerReference),
      }))
      await admin.rpc('record_paystack_initiation_v1', { p_transaction_id: checkout.transaction_id, p_provider_reference: providerReference || null, p_result: 'rejected' })
      await admin.from('payment_transactions').update({ failure_reason: rejection.summary }).eq('id', checkout.transaction_id).eq('provider', PAYSTACK_PROVIDER)
      return json(502, { order, error: 'Paystack could not start the M-Pesa prompt. No successful payment was recorded.' }, origin)
    }
    if (!response.ok || payload?.status !== true || !providerReference || providerReference !== reference) {
      console.warn(JSON.stringify({ event: 'paystack_charge_ambiguous', order_reference: checkout.order_reference, provider_http_status: response.status }))
      await admin.from('payment_transactions').update({ reconciliation_required: true }).eq('id', checkout.transaction_id).eq('provider', PAYSTACK_PROVIDER)
      await admin.from('orders').update({ reconciliation_next_attempt_at: new Date(Date.now() + 15_000).toISOString() }).eq('id', checkout.order_id)
      return json(202, { order, message: 'Your payment request is being checked. Please do not place the order again.' }, origin)
    }
    const { error: initiationError } = await admin.rpc('record_paystack_initiation_v1', {
      p_transaction_id: checkout.transaction_id,
      p_provider_reference: providerReference,
      p_result: 'accepted',
    })
    if (initiationError) {
      console.error(JSON.stringify({ event: 'paystack_initiation_state_record_failed', transaction_id: checkout.transaction_id }))
      await admin.from('payment_transactions').update({ reconciliation_required: true }).eq('id', checkout.transaction_id).eq('provider', PAYSTACK_PROVIDER)
      await admin.from('orders').update({ reconciliation_next_attempt_at: new Date(Date.now() + 15_000).toISOString() }).eq('id', checkout.order_id)
      return json(202, { order, message: 'The payment prompt may have been sent. Your order status is being checked; do not submit it again.' }, origin)
    }
    order.payment_status = 'requires_action'
    order.provider_reference = providerReference
    return json(200, {
      order,
      customer_instructions: cleanText(data.display_text, 300) || 'Check your phone for the M-Pesa prompt and approve it with your M-Pesa PIN.',
      message: String(data.status || '').toLowerCase() === 'pay_offline'
        ? 'M-Pesa prompt requested. Payment remains pending until Paystack verifies success.'
        : 'Payment request received. It is not complete until Paystack verifies it.',
    }, origin)
  } catch (_) {
    console.warn(JSON.stringify({ event: 'paystack_charge_transport_ambiguous', order_reference: checkout.order_reference }))
    await admin.from('payment_transactions').update({ reconciliation_required: true }).eq('id', checkout.transaction_id).eq('provider', PAYSTACK_PROVIDER)
    await admin.from('orders').update({ reconciliation_next_attempt_at: new Date(Date.now() + 15_000).toISOString() }).eq('id', checkout.order_id)
    return json(202, { order, message: 'Your payment request may still be processing. Status is being checked; please do not submit it again.' }, origin)
  }
})
