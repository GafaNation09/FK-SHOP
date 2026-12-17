export const PAYSTACK_API_ORIGIN = 'https://api.paystack.co'
export const PAYSTACK_PROVIDER = 'Paystack Kenya M-Pesa STK'

export function paystackSubunitsMatchKes(amountKes: unknown, amountSubunits: unknown): boolean {
  const kes = Number(amountKes)
  const subunits = Number(amountSubunits)
  return Number.isSafeInteger(kes) && kes >= 1 && kes <= 150_000
    && Number.isSafeInteger(subunits) && subunits === kes * 100
}

function constantTimeHexEqual(left: string, right: string): boolean {
  if (!/^[0-9a-f]{128}$/i.test(left) || !/^[0-9a-f]{128}$/i.test(right)) return false
  let difference = 0
  for (let index = 0; index < 128; index++) difference |= left.charCodeAt(index) ^ right.charCodeAt(index)
  return difference === 0
}

async function hmacSha512Hex(message: Uint8Array, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-512' }, false, ['sign'])
  const input = new Uint8Array(message.byteLength)
  input.set(message)
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, input.buffer))
  return Array.from(signature, byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function verifyPaystackSignature(rawBody: Uint8Array, header: string | null, secrets: string[], nowSeconds = Math.floor(Date.now() / 1000)): Promise<boolean> {
  if (!header || !rawBody.byteLength || rawBody.byteLength > 65_536) return false
  const timestamps: string[] = []
  const signatures: Array<{ keyId: string; hex: string }> = []
  for (const part of header.split(',')) {
    const separator = part.indexOf('=')
    if (separator < 0) continue
    const name = part.slice(0, separator).trim()
    const value = part.slice(separator + 1).trim()
    if (name === 't') timestamps.push(value)
    if (name === 'v1') {
      const colon = value.indexOf(':')
      if (colon > 0) signatures.push({ keyId: value.slice(0, colon), hex: value.slice(colon + 1) })
    }
  }
  if (timestamps.length !== 1 || !/^\d{1,12}$/.test(timestamps[0]) || !signatures.length) return false
  const timestamp = Number(timestamps[0])
  if (!Number.isSafeInteger(timestamp) || Math.abs(nowSeconds - timestamp) > 300) return false
  const prefix = new TextEncoder().encode(timestamps[0] + '.')
  const signed = new Uint8Array(prefix.length + rawBody.length)
  signed.set(prefix)
  signed.set(rawBody, prefix.length)
  for (const secret of secrets.filter(value => typeof value === 'string' && value.length > 0)) {
    const expected = await hmacSha512Hex(signed, secret)
    for (const supplied of signatures) {
      if (/^[\w-]{1,80}$/.test(supplied.keyId) && constantTimeHexEqual(expected, supplied.hex)) return true
    }
  }
  return false
}

export async function verifyLegacyPaystackSignature(rawBody: Uint8Array, header: string | null, apiSecret: string): Promise<boolean> {
  if (!header || !/^[0-9a-f]{128}$/i.test(header) || !apiSecret || !rawBody.byteLength || rawBody.byteLength > 65_536) return false
  return constantTimeHexEqual(await hmacSha512Hex(rawBody, apiSecret), header)
}
