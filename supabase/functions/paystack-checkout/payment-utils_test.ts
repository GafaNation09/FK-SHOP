import {
  constantTimeHexEqual,
  hmacSha512Hex,
  normalizeKenyaMpesaPhone,
  paystackMpesaChargeAmountSubunits,
  paystackSubunitsMatchKes,
  verifyLegacyPaystackSignature,
  verifyPaystackSignature,
} from './payment-utils.ts'

const encoder = new TextEncoder()
const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')

Deno.test('normalizes Kenyan M-Pesa local and international number forms', () => {
  const expected = new Map([
    ['0712345678', '+254712345678'],
    ['+254712345678', '+254712345678'],
    ['254712345678', '+254712345678'],
    ['01 2345 6789', '+254123456789'],
    ['+254 112 345 678', '+254112345678'],
  ])
  for (const [input, output] of expected) {
    if (normalizeKenyaMpesaPhone(input) !== output) throw new Error('Unexpected normalized Kenyan number for: ' + input)
  }
  for (const input of ['070123456', '254612345678', '+255712345678', '07123456789', '']) {
    if (normalizeKenyaMpesaPhone(input)) throw new Error('Expected invalid number: ' + input)
  }
})

Deno.test('Kenya charge amount converts whole KES to subunits and verification matches that value', () => {
  if (paystackMpesaChargeAmountSubunits(370) !== 37000) throw new Error('KES 370 charge must be 37,000 subunits')
  if (paystackMpesaChargeAmountSubunits(1) !== 100) throw new Error('KES 1 charge must be 100 subunits')
  if (paystackMpesaChargeAmountSubunits(150000) !== 15000000) throw new Error('maximum KES amount must convert safely')
  if (paystackMpesaChargeAmountSubunits(3.7) !== null) throw new Error('fractional KES must be rejected')
  if (paystackMpesaChargeAmountSubunits(150001) !== null) throw new Error('amount above Kenya M-Pesa maximum must be rejected')
  if (paystackSubunitsMatchKes(370, 37000) !== true) throw new Error('verify amount must match KES subunits')
  if (paystackSubunitsMatchKes(370, paystackMpesaChargeAmountSubunits(370)) !== true) throw new Error('charge and verify amounts must match')
  if (paystackSubunitsMatchKes(370, 370) !== false) throw new Error('whole-KES verify amount must fail a subunit comparison')
  if (paystackSubunitsMatchKes(370, 37100) !== false) throw new Error('mismatch must fail')
})

Deno.test('constant-time HMAC comparison rejects malformed signatures', () => {
  const signature = 'a'.repeat(128)
  if (!constantTimeHexEqual(signature, signature)) throw new Error('equal signatures should match')
  if (constantTimeHexEqual(signature, 'b'.repeat(128))) throw new Error('different signatures must not match')
  if (constantTimeHexEqual('abc', signature)) throw new Error('malformed signature must not match')
})

Deno.test('new signing header verifies exact raw bytes and accepts any rotated v1 signature', async () => {
  const body = encoder.encode('{"event":"charge.success","data":{"amount":37000}}')
  const now = 1_800_000_000
  const timestamp = String(now)
  const input = encoder.encode(timestamp + '.' + new TextDecoder().decode(body))
  const oldSig = await hmacSha512Hex(input, 'whsec_old')
  const newSig = await hmacSha512Hex(input, 'whsec_new')
  const header = `t=${timestamp},v1=whk_old:${oldSig},v1=whk_new:${newSig}`
  if (!await verifyPaystackSignature(body, header, ['whsec_new'], now)) throw new Error('second supplied v1 signature should verify')
  if (!await verifyPaystackSignature(body, header, ['whsec_old'], now)) throw new Error('first supplied v1 signature should verify')
  if (await verifyPaystackSignature(encoder.encode(new TextDecoder().decode(body) + ' '), header, ['whsec_new'], now)) throw new Error('modified raw body must fail')
  if (await verifyPaystackSignature(body, `t=${now - 301},v1=whk_new:${newSig}`, ['whsec_new'], now)) throw new Error('expired timestamp must fail')
  if (await verifyPaystackSignature(body, `t=${timestamp},v1=whk_new:${'f'.repeat(128)}`, ['whsec_new'], now)) throw new Error('invalid HMAC must fail')
})

Deno.test('legacy X-Paystack-Signature verifies raw body with API secret only', async () => {
  const body = encoder.encode('{"event":"charge.failed"}')
  const signature = await hmacSha512Hex(body, 'sk_live_test_secret')
  if (!await verifyLegacyPaystackSignature(body, signature, 'sk_live_test_secret')) throw new Error('valid legacy signature should verify')
  if (await verifyLegacyPaystackSignature(body, signature, 'whsec_wrong_key')) throw new Error('webhook secret is not the API secret')
})
