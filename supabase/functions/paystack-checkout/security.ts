export const GUEST_TOKEN_RE = /^[0-9a-f]{10,16}\.[0-9a-f]{64}\.[0-9a-f]{64}$/i
export const GUEST_TOKEN_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function hmacSha256Hex(secret: string, value: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const digest = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value)))
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
}

function constantTimeHexEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false
  let difference = 0
  for (let i = 0; i < left.length; i++) difference |= left.charCodeAt(i) ^ right.charCodeAt(i)
  return difference === 0
}

export async function issueGuestToken(serviceKey: string, now = Date.now()): Promise<string> {
  const issued = now.toString(16)
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('')
  const signed = issued + '.' + nonce
  return signed + '.' + await hmacSha256Hex(serviceKey, 'kcbf-guest-v1:' + signed)
}

export async function verifyGuestToken(token: unknown, serviceKey: string, requireFresh: boolean, now = Date.now()): Promise<boolean> {
  if (typeof token !== 'string' || !GUEST_TOKEN_RE.test(token)) return false
  const [issued, nonce, signature] = token.toLowerCase().split('.')
  const issuedAt = Number.parseInt(issued, 16)
  if (!Number.isSafeInteger(issuedAt) || issuedAt > now + 120_000) return false
  if (requireFresh && now - issuedAt > GUEST_TOKEN_MAX_AGE_MS) return false
  const expected = await hmacSha256Hex(serviceKey, 'kcbf-guest-v1:' + issued + '.' + nonce)
  return constantTimeHexEqual(signature, expected)
}

export function trustedClientIp(request: Request): string | null {
  // Supabase's Cloudflare-facing edge overwrites this proxy header. Do not trust
  // caller-supplied forwarding chains as an IP-based rate-limit identity.
  const source = request.headers.get('cf-connecting-ip')?.trim() || ''
  if (!source || source.length > 45 || source.includes(',') || source.includes('%')) return null
  if (/^(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(source)) return source
  if (!source.includes(':')) return null
  try {
    const parsed = new URL('http://[' + source + ']/').hostname
    return parsed ? source.toLowerCase() : null
  } catch (_) { return null }
}
