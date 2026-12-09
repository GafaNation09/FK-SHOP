import { constantTimeEqual, fromHex, signatureFor } from './signature.ts'

Deno.test('raw-body HMAC accepts exact signed bytes and rejects changed bytes', async () => {
  const secret = 'isolated-webhook-test-secret-not-production'
  const raw = new TextEncoder().encode('{"event":"payment.success","data":{"amount":125,"currency":"KES"}}')
  const signature = await signatureFor(raw, secret)
  const hex = Array.from(signature, (byte) => byte.toString(16).padStart(2, '0')).join('')
  const parsed = fromHex(hex)
  if (!parsed || !constantTimeEqual(parsed, signature)) throw new Error('valid raw-body HMAC rejected')
  const changed = new TextEncoder().encode('{"event":"payment.success","data":{"amount":126,"currency":"KES"}}')
  const changedSignature = await signatureFor(changed, secret)
  if (constantTimeEqual(changedSignature, signature)) throw new Error('modified body retained the signature')
  if (fromHex('not-a-signature') !== null) throw new Error('malformed signature accepted')
  if (constantTimeEqual(new Uint8Array([1, 2]), new Uint8Array([1]))) throw new Error('different-length signature accepted')
})
