import { issueGuestToken, normalizePhone, trustedClientIp, verifyGuestToken } from './security.ts'

Deno.test('Kenyan M-Pesa numbers normalize and invalid numbers reject', () => {
  if (normalizePhone('0712345678') !== '254712345678') throw new Error('07 number did not normalize')
  if (normalizePhone('+254 112 345 678') !== '254112345678') throw new Error('01 number did not normalize')
  if (normalizePhone('071234567') !== null) throw new Error('short phone accepted')
  if (normalizePhone('1234567890') !== null) throw new Error('non-Kenyan phone accepted')
})

Deno.test('guest session is server-signed, time-bounded for checkout, and tamper resistant', async () => {
  const secret = 'isolated-test-only-secret-not-a-production-credential'
  const now = 1_800_000_000_000
  const token = await issueGuestToken(secret, now)
  if (!await verifyGuestToken(token, secret, true, now + 1000)) throw new Error('fresh signed token rejected')
  if (await verifyGuestToken(token + '0', secret, true, now + 1000)) throw new Error('tampered token accepted')
  if (await verifyGuestToken(token, 'different-isolated-secret', true, now + 1000)) throw new Error('wrong signing key accepted')
  if (await verifyGuestToken(token, secret, true, now + 31 * 24 * 60 * 60 * 1000)) throw new Error('expired checkout token accepted')
  if (!await verifyGuestToken(token, secret, false, now + 31 * 24 * 60 * 60 * 1000)) throw new Error('order-status token should remain usable')
  if (await verifyGuestToken(await issueGuestToken(secret, now + 5 * 60 * 1000), secret, true, now)) throw new Error('future token accepted')
})

Deno.test('IP limiter trusts only a valid Cloudflare edge address, never caller XFF', () => {
  const proxied = new Request('https://example.invalid', { headers: { 'cf-connecting-ip': '203.0.113.17', 'x-forwarded-for': '198.51.100.4' } })
  if (trustedClientIp(proxied) !== '203.0.113.17') throw new Error('trusted edge IP not selected')
  const spoofOnly = new Request('https://example.invalid', { headers: { 'x-forwarded-for': '198.51.100.4' } })
  if (trustedClientIp(spoofOnly) !== null) throw new Error('caller-supplied XFF was trusted')
  const invalid = new Request('https://example.invalid', { headers: { 'cf-connecting-ip': '999.1.1.1' } })
  if (trustedClientIp(invalid) !== null) throw new Error('invalid IP accepted')
  const ipv6 = new Request('https://example.invalid', { headers: { 'cf-connecting-ip': '2001:db8::1' } })
  if (trustedClientIp(ipv6) !== '2001:db8::1') throw new Error('valid IPv6 rejected')
})
