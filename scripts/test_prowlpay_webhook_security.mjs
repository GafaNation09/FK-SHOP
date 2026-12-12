import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { constantTimeEqual, fromHex, signatureFor } from '../supabase/functions/prowlpay-webhook/signature.ts';

const secret = 'isolated-webhook-test-secret-not-production';
const raw = new TextEncoder().encode('{"event":"payment.success","data":{"reference":"KCBFTEST01","amount":125,"currency":"KES","status":"SUCCESS","id":"PROVIDER-TEST-1"}}');
const signature = await signatureFor(raw, secret);
const hex = Array.from(signature, (byte) => byte.toString(16).padStart(2, '0')).join('');
const parsed = fromHex(hex);
assert.ok(parsed && constantTimeEqual(parsed, signature), 'exact raw request bytes with correct HMAC must pass');
assert.equal(fromHex('bad-signature'), null, 'malformed signatures must fail parsing');
const modified = new TextEncoder().encode('{"event":"payment.success","data":{"reference":"KCBFTEST01","amount":126,"currency":"KES","status":"SUCCESS","id":"PROVIDER-TEST-1"}}');
assert.equal(constantTimeEqual(signature, await signatureFor(modified, secret)), false, 'changed event bytes must not reuse the original signature');
assert.equal(constantTimeEqual(signature, await signatureFor(raw, 'wrong-secret')), false, 'a wrong signing key must fail');
assert.equal(constantTimeEqual(new Uint8Array([1]), new Uint8Array([1, 0])), false, 'different-length values must not compare equal');

const source = await readFile(new URL('../supabase/functions/prowlpay-webhook/index.ts', import.meta.url), 'utf8');
assert.ok(source.indexOf('signatureFor(raw, signingSecret)') < source.indexOf("JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))"), 'signature must be checked against raw bytes before parsing');
assert.match(source, /!constantTimeEqual\(supplied, expected\)[\s\S]*?return json\(401/, 'invalid signature must receive HTTP 401');
assert.match(source, /Number\.isSafeInteger\(amount\)[\s\S]*?currency !== 'KES'/, 'event amounts and KES currency must be validated');
assert.match(source, /record_prowlpay_event/, 'webhook must use the existing idempotent payment transition RPC');
assert.doesNotMatch(source, /\.from\('orders'\)\.update\(\{\s*payment_status/, 'webhook must not bypass the existing payment state machine');
console.log('PASS: webhook raw-body HMAC valid/invalid signatures, wrong secret, modified body, amount/currency guards and existing transition RPC');
