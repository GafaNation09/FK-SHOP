export const PAYSTACK_PROVIDER = 'Paystack Kenya M-Pesa STK'
export const PAYSTACK_API_ORIGIN = 'https://api.paystack.co'
export const MAX_KES_AMOUNT = 150_000

export function normalizeKenyaMpesaPhone(value: unknown): string | null {
  if (typeof value !== 'string') return null
  let digits = value.trim().replace(/[^\d]/g, '')
  if (digits.startsWith('0')) digits = '254' + digits.slice(1)
  return /^254[17]\d{8}$/.test(digits) ? '+' + digits : null
}

/** Convert authoritative whole-KES order totals to Paystack's integer subunits. */
export function paystackMpesaChargeAmountSubunits(amountKes: unknown): number | null {
  const value = Number(amountKes)
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_KES_AMOUNT) return null
  const subunits = value * 100
  return Number.isSafeInteger(subunits) ? subunits : null
}

/** Transaction verification and webhook data.amount use the API's currency subunit. */
export function paystackSubunitsMatchKes(amountKes: unknown, amountSubunits: unknown): boolean {
  const kes = Number(amountKes)
  const subunits = Number(amountSubunits)
  return Number.isSafeInteger(kes) && kes >= 1 && kes <= MAX_KES_AMOUNT
    && Number.isSafeInteger(subunits) && subunits === kes * 100
}

export function constantTimeHexEqual(left: string, right: string): boolean {
  if (!/^[0-9a-f]{128}$/i.test(left) || !/^[0-9a-f]{128}$/i.test(right)) return false
  let difference = 0
  for (let i = 0; i < 128; i++) difference |= left.charCodeAt(i) ^ right.charCodeAt(i)
  return difference === 0
}

export async function hmacSha512Hex(message: Uint8Array, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-512' }, false, ['sign'])
  const input = new Uint8Array(message.byteLength)
  input.set(message)
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, input.buffer))
  return Array.from(signature, byte => byte.toString(16).padStart(2, '0')).join('')
}

/** Validates every v1 in Paystack-Signature, including overlapping keys during rotation. */
export async function verifyPaystackSignature(
  rawBody: Uint8Array,
  header: string | null,
  secrets: string[],
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (!header || !rawBody.byteLength || rawBody.byteLength > 65_536) return false
  const timestampValues: string[] = []
  const signatures: Array<{ keyId: string; hex: string }> = []
  for (const part of header.split(',')) {
    const separator = part.indexOf('=')
    if (separator < 0) continue
    const key = part.slice(0, separator).trim()
    const value = part.slice(separator + 1).trim()
    if (key === 't') timestampValues.push(value)
    if (key === 'v1') {
      const colon = value.indexOf(':')
      if (colon > 0) signatures.push({ keyId: value.slice(0, colon), hex: value.slice(colon + 1) })
    }
  }
  if (timestampValues.length !== 1 || !/^\d{1,12}$/.test(timestampValues[0]) || !signatures.length) return false
  const timestamp = Number(timestampValues[0])
  if (!Number.isSafeInteger(timestamp) || Math.abs(nowSeconds - timestamp) > 300) return false
  const prefix = new TextEncoder().encode(timestampValues[0] + '.')
  const signedBody = new Uint8Array(prefix.byteLength + rawBody.byteLength)
  signedBody.set(prefix)
  signedBody.set(rawBody, prefix.byteLength)
  const usableSecrets = secrets.filter(secret => typeof secret === 'string' && secret.length > 0)
  for (const secret of usableSecrets) {
    const expected = await hmacSha512Hex(signedBody, secret)
    for (const entry of signatures) {
      if (/^[\w-]{1,80}$/.test(entry.keyId) && constantTimeHexEqual(expected, entry.hex)) return true
    }
  }
  return false
}

/** Legacy X-Paystack-Signature: HMAC-SHA512(raw request body, API secret), no timestamp. */
export async function verifyLegacyPaystackSignature(rawBody: Uint8Array, header: string | null, apiSecret: string): Promise<boolean> {
  if (!header || !/^[0-9a-f]{128}$/i.test(header) || !apiSecret || !rawBody.byteLength || rawBody.byteLength > 65_536) return false
  const expected = await hmacSha512Hex(rawBody, apiSecret)
  return constantTimeHexEqual(expected, header)
}
