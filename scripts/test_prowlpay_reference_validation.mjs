import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';

const root = resolve(new URL('..', import.meta.url).pathname);
const source = await readFile(resolve(root, 'supabase/functions/prowlpay-checkout/index.ts'), 'utf8');
const start = source.indexOf('function usableProviderReference(');
assert.ok(start >= 0, 'checkout must define a dedicated provider-reference validator');
const openBrace = source.indexOf('{', start);
let depth = 0;
let end = -1;
for (let index = openBrace; index < source.length; index += 1) {
  if (source[index] === '{') depth += 1;
  if (source[index] === '}') {
    depth -= 1;
    if (depth === 0) { end = index + 1; break; }
  }
}
assert.ok(end > openBrace, 'provider reference validator must be a complete function');
const functionSource = source.slice(start, end)
  .replace('function usableProviderReference(value: unknown): string | null', 'function usableProviderReference(value)');
const usableProviderReference = runInNewContext(functionSource + '\nusableProviderReference');

assert.equal(usableProviderReference('12345678'), '12345678', 'numeric provider references must be accepted even though diagnostics must not log them');
assert.equal(usableProviderReference('PWL-AB12_34.XY:9'), 'PWL-AB12_34.XY:9', 'path-safe alphanumeric references with supported punctuation must be accepted');
assert.equal(usableProviderReference('  REF-2026-0001  '), 'REF-2026-0001', 'valid references may be trimmed before storage');
assert.equal(usableProviderReference('a'.repeat(200)), 'a'.repeat(200), 'the maximum bounded reference length must be accepted');
for (const value of [undefined, null, 123, '', '   ', '/', '../etc/passwd', 'REF/123', 'two words', 'x'.repeat(201), 'ref?x=1', 'ref#fragment', '\u0000']) {
  assert.equal(usableProviderReference(value), null, 'unsafe or unusable reference must not be accepted: ' + String(value).slice(0, 32));
}
assert.match(source, /if \(response\.ok && payload\?\.success === true && acceptedProviderReference\)/, 'HTTP success must not be treated as accepted without a validated provider reference');
assert.match(source, /p_provider_reference: acceptedProviderReference/, 'only the canonical validated provider reference may be persisted');
assert.match(source, /provider_reference: safeProviderReference\(details\.provider_reference\)/, 'diagnostic logs must keep using their separate redacting validator');

console.log('PASS: isolated ProwlPay provider-reference validation accepts bounded numeric/alphanumeric references and rejects missing, blank, unsafe, and oversized values');
