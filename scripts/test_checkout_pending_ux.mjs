import assert from 'node:assert/strict'
import fs from 'node:fs'

const html = fs.readFileSync(new URL('../MultiShop/checkout.html', import.meta.url), 'utf8')
const js = fs.readFileSync(new URL('../MultiShop/js/pages/checkout.js', import.meta.url), 'utf8')
const css = fs.readFileSync(new URL('../MultiShop/css/brand-foundation.css', import.meta.url), 'utf8')

assert.match(html, /data-checkout-pending/, 'checkout must include a dedicated pending-payment panel')
assert.match(html, /data-checkout-pending-heading>Payment pending/, 'pending panel must have an accessible heading')
assert.match(html, /data-checkout-status-refresh/, 'checkout must retain a manual status refresh control')
assert.match(js, /STK Push Sent — Check Your Phone/, 'initiated payments must clearly tell customers to check their phone')
assert.match(js, /Starting secure M-Pesa payment/, 'checkout must give immediate initiation feedback')
assert.match(js, /Do not enter your M-Pesa PIN on this website/, 'the website must explicitly keep PIN entry on the handset')
assert.match(js, /customer_instructions/, 'provider instructions must be carried into the pending state')
assert.match(js, /if \(busy\) return/, 'simultaneous submissions must remain blocked')
assert.match(js, /normalizeKenyanMpesaPhone/, 'checkout must normalize and validate the customer M-Pesa number before submission')
assert.match(js, /valid Kenyan M-Pesa phone number/, 'invalid M-Pesa numbers must receive a clear client-side error')
assert.match(html, /M-Pesa phone number for payment/, 'the phone field must identify the payment destination')
assert.match(html, /data-checkout-status-refresh/, 'manual status recovery must remain available')
assert.match(css, /\.kcbf-payment-pending/, 'pending panel must have dedicated responsive-safe styling')
console.log('PASS: pending STK UX has explicit handset instructions, immediate feedback, manual recovery, and duplicate-submit protection')
