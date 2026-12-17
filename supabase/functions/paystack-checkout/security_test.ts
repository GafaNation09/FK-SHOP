import { GUEST_TOKEN_RE, issueGuestToken, trustedClientIp, verifyGuestToken } from './security.ts'

Deno.test('rate limiting trusts only the edge proxy client IP, not caller forwarding headers', () => {
  const spoofed = new Request('https://functions.example.test', { headers: { 'x-forwarded-for': '198.51.100.55', 'x-real-ip': '198.51.100.55' } })
  if (trustedClientIp(spoofed) !== null) throw new Error('caller-supplied forwarding headers must not become the rate-limit identity')
  const valid = new Request('https://functions.example.test', { headers: { 'cf-connecting-ip': '198.51.100.55', 'x-forwarded-for': '203.0.113.9' } })
  if (trustedClientIp(valid) !== '198.51.100.55') throw new Error('trusted edge IP must be selected over the caller chain')
  const chain = new Request('https://functions.example.test', { headers: { 'cf-connecting-ip': '198.51.100.55, 203.0.113.1' } })
  if (trustedClientIp(chain) !== null) throw new Error('ambiguous proxy chain must fail closed')
  const ipv6 = new Request('https://functions.example.test', { headers: { 'cf-connecting-ip': '2001:db8::1' } })
  if (trustedClientIp(ipv6) !== '2001:db8::1') throw new Error('valid IPv6 client address must be accepted')
})

Deno.test('guest access token is signed, structurally constrained and expires when required', async () => {
  const secret = 'isolated-service-key-never-used-in-production'
  const now = 1_800_000_000_000
  const token = await issueGuestToken(secret, now)
  if (!GUEST_TOKEN_RE.test(token)) throw new Error('issued token must match the constrained wire format')
  if (!await verifyGuestToken(token, secret, true, now + 10_000)) throw new Error('fresh signed token should verify')
  if (await verifyGuestToken(token, 'wrong-key', true, now + 10_000)) throw new Error('wrong signing key must fail')
  if (await verifyGuestToken(token, secret, true, now + 31 * 24 * 60 * 60_000)) throw new Error('expired token must not authorize a new checkout')
  if (await verifyGuestToken(token + '.extra', secret, true, now)) throw new Error('malformed token must fail')
})
