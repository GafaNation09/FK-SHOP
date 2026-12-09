import { createClient } from 'npm:@supabase/supabase-js@^2.112.3'

const SITE_ORIGIN = 'https://knitcrochetbyfaith.co.ke'
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const PHONE_RE = /^(?:254[17][0-9]{8}|0[17][0-9]{8})$/
const MAX_BODY_BYTES = 32768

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

function normalizePhone(value: unknown): string | null {
  if (typeof value !== 'string') return null
  let phone = value.trim().replace(/[\s()+-]/g, '')
  if (phone.startsWith('0')) phone = '254' + phone.slice(1)
  return PHONE_RE.test(phone) ? phone : null
}

function cleanText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('')
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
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
  const banks = rows.filter((row: any) => row && row.method === 'BANK' && typeof row.id === 'string')
  const cooperative = banks.filter((row: any) => /co[- ]?operative/i.test(String(row.label || '')))
  const selected = cooperative.length === 1 ? cooperative[0] : null
  if (!selected) throw new Error(banks.length ? 'The provider did not return one uniquely labelled Co-operative Bank settlement channel. Checkout is blocked until the destination is verified.' : 'No active bank payment channel was returned for this merchant.')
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

async function rateLimitGuest(request: Request, admin: any, serviceKey: string): Promise<boolean> {
  const source = request.headers.get('cf-connecting-ip') || request.headers.get('x-real-ip') || request.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim() || ''
  if (!source || source.length > 128) return false
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(serviceKey), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const digest = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(source)))
  const hash = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
  const { data, error } = await admin.rpc('consume_prowlpay_checkout_rate_limit', { p_client_key_hash: hash })
  return !error && data === true
}

async function handleStatus(request: Request, admin: any, auth: AuthContext, input: any, baseUrl: string, key: string): Promise<Response> {
  const transactionId = typeof input.transaction_id === 'string' && UUID_RE.test(input.transaction_id) ? input.transaction_id : ''
  const orderId = typeof input.order_id === 'string' && UUID_RE.test(input.order_id) ? input.order_id : ''
  if (!transactionId || !orderId) return json(400, { error: 'Order status request is invalid.' }, request.headers.get('origin'))
  let order: any = null
  let transaction: any = null
  if (auth.userId && auth.confirmed) {
    const { data, error } = await admin.from('orders').select('id,order_reference,order_status,payment_status,total_kes,currency_code,user_id,payment_transactions(id,status,amount_kes,provider_reference,provider_transaction_id,merchant_reference,mpesa_receipt,created_at)')
      .eq('id', orderId).eq('user_id', auth.userId).maybeSingle()
    if (error) return json(503, { error: 'Order status is temporarily unavailable.' }, request.headers.get('origin'))
    order = data
    transaction = (data?.payment_transactions || []).find((row: any) => row.id === transactionId)
  } else {
    const token = typeof input.guest_access_token === 'string' && /^[0-9a-f]{64}$/i.test(input.guest_access_token) ? input.guest_access_token.toLowerCase() : ''
    if (!token) return json(403, { error: 'Order access could not be verified.' }, request.headers.get('origin'))
    const hash = await sha256Hex(token)
    const { data, error } = await admin.rpc('get_prowlpay_guest_order_status', { p_order_id: orderId, p_token_hash: hash })
    if (error) return json(503, { error: 'Order status is temporarily unavailable.' }, request.headers.get('origin'))
    order = data
    const { data: txRows, error: txError } = await admin.from('payment_transactions').select('id,status,amount_kes,provider_reference,provider_transaction_id,mpesa_receipt,created_at').eq('order_id', orderId).limit(10)
    if (txError) return json(503, { error: 'Order status is temporarily unavailable.' }, request.headers.get('origin'))
    transaction = (txRows || []).find((row: any) => row.id === transactionId)
  }
  if (!order || !transaction) return json(404, { error: 'Order status was not found.' }, request.headers.get('origin'))

  if (transaction.provider_reference && ['pending', 'processing', 'requires_action'].includes(transaction.status)) {
    try {
      const statusUrl = baseUrl.replace(/\/$/, '') + '/stk-push/' + encodeURIComponent(transaction.provider_reference) + '/status'
      const response = await fetch(statusUrl, { headers: { authorization: 'Bearer ' + key, accept: 'application/json' }, signal: AbortSignal.timeout(10000) })
      if (response.ok) {
        const provider = await response.json()
        const result = provider?.data
        const status = String(result?.status || '').toUpperCase()
        const amount = Number(result?.amount)
        if (provider?.success === true && Number.isInteger(amount) && amount === Number(transaction.amount_kes) && ['SUCCESS', 'FAILED', 'PENDING'].includes(status)) {
          const eventType = status === 'SUCCESS' ? 'payment.success' : status === 'FAILED' ? 'payment.failed' : 'payment.pending'
          const sourceId = cleanText(result?.id || result?.mpesaRef || status, 140)
          await admin.rpc('record_prowlpay_event', {
            p_event_id: 'status:' + transaction.id + ':' + status + ':' + sourceId,
            p_event_type: eventType,
            p_merchant_reference: transaction.merchant_reference,
            p_provider_transaction_id: cleanText(result?.id, 200) || null,
            p_amount: amount,
            p_currency: 'KES',
            p_mpesa_receipt: cleanText(result?.mpesaRef, 80) || null
          })
        }
      }
    } catch (_) { /* Status polling is advisory; never translate a network error into a payment failure. */ }
  }

  const { data: fresh, error: freshError } = await admin.from('orders').select('id,order_reference,order_status,payment_status,total_kes,currency_code,payment_transactions(id,status,amount_kes,provider_reference,provider_transaction_id,merchant_reference,mpesa_receipt,created_at)')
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
  if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) return json(413, { error: 'Checkout request is too large.' }, origin)
  let input: any
  try { input = JSON.parse(raw) } catch (_) { return json(400, { error: 'Request body is invalid.' }, origin) }

  if (input?.action === 'availability') {
    const { data: delivery, error } = await admin.from('business_settings').select('setting_value')
      .eq('setting_key', 'checkout.delivery_fee_kes').maybeSingle()
    const fee = Number(delivery?.setting_value)
    const deliveryReady = !error && Boolean(delivery) && Number.isSafeInteger(fee) && fee >= 0 && fee <= 100000000
    const paymentsReady = Deno.env.get('PROWLPAY_LIVE_CHECKOUT_ENABLED') === 'true'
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

  // Deployment never enables customer charges by itself. Owner must explicitly enable live checkout after sandbox and business-setting checks.
  if (Deno.env.get('PROWLPAY_LIVE_CHECKOUT_ENABLED') !== 'true') return json(503, { error: 'M-Pesa checkout is not enabled for live customer payments yet.' }, origin)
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
    guestToken = typeof input.guest_access_token === 'string' && /^[0-9a-f]{64}$/i.test(input.guest_access_token) ? input.guest_access_token.toLowerCase() : randomToken()
  }
  const guestHash = guestToken ? await sha256Hex(guestToken) : null
  if (!await rateLimitGuest(request, admin, serviceKey)) return json(429, { error: 'Checkout has reached its temporary request limit. Please wait and try again.' }, origin)

  const { data: delivery, error: deliveryError } = await admin.from('business_settings').select('setting_value')
    .eq('setting_key', 'checkout.delivery_fee_kes').maybeSingle()
  const fee = Number(delivery?.setting_value)
  if (deliveryError || !delivery || !Number.isSafeInteger(fee) || fee < 0 || fee > 100000000) return json(422, { error: 'Checkout is not available yet: the shop delivery fee has not been configured. Please contact the store before placing an order.' }, origin)

  let channel: { id: string; label: string } | null
  try { channel = await getBankChannel(baseUrl, providerKey) }
  catch (error) { return json(503, { error: error instanceof Error ? error.message : 'Merchant settlement channel is not ready.' }, origin) }

  const { data: checkout, error: createError } = await admin.rpc('create_prowlpay_checkout', {
    p_idempotency_key: idempotencyKey, p_user_id: userId, p_customer_name: name,
    p_customer_email: email, p_customer_telephone: phone, p_shipping_address: safeAddress,
    p_items: normalizedItems, p_guest_access_token_hash: guestHash
  })
  if (createError) {
    if (String(createError.message || '').includes('Delivery fee is not configured')) return json(422, { error: 'Checkout is not available yet: the shop delivery fee has not been configured. Please contact the store before placing an order.' }, origin)
    if (String(createError.message || '').includes('no longer available')) return json(409, { error: 'A product or quantity in your cart is no longer available. Review your cart and try again.' }, origin)
    return json(400, { error: 'The order could not be validated. Review your details and cart, then try again.' }, origin)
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
  if (claimError || claimed !== true) {
    return json(200, { order: baseResult, message: 'Payment initiation is already being processed. Check the status before trying again.' }, origin)
  }

  try {
    const response = await fetch(baseUrl.replace(/\/$/, '') + '/stk-push', {
      method: 'POST', headers: { authorization: 'Bearer ' + providerKey, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        phone, amount: Number(checkout.amount_kes), reference: checkout.merchant_reference,
        description: 'Knit & Crochet order', paymentChannelId: channel?.id
      }),
      signal: AbortSignal.timeout(20000)
    })
    const payload = await response.json().catch(() => ({}))
    const data = payload?.data || {}
    if (response.ok && payload?.success === true && typeof data.provider_reference === 'string' && data.provider_reference.length <= 200) {
      await admin.rpc('record_prowlpay_initiation', { p_transaction_id: checkout.transaction_id, p_provider_reference: data.provider_reference, p_result: 'accepted' })
      baseResult.payment_status = 'requires_action'
      baseResult.provider_reference = data.provider_reference
      return json(200, { order: baseResult, message: 'Payment prompt requested. Confirm on your phone; order status changes only after provider confirmation.' }, origin)
    }
    if (response.status >= 400 && response.status < 500) {
      await admin.rpc('record_prowlpay_initiation', { p_transaction_id: checkout.transaction_id, p_provider_reference: null, p_result: 'rejected' })
      return json(502, { order: baseResult, error: 'ProwlPay rejected the payment request. No successful payment was recorded; contact the store if your phone displayed a prompt.' }, origin)
    }
    // Ambiguous server/network failures retain processing and inventory reservation. Never retry a potentially accepted charge automatically.
    return json(202, { order: baseResult, message: 'The payment request is awaiting provider confirmation. Do not submit it again; refresh the order status.' }, origin)
  } catch (_) {
    return json(202, { order: baseResult, message: 'The payment request may still be processing. Do not submit it again; refresh the order status.' }, origin)
  }
})
