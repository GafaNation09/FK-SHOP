import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import vm from 'node:vm';

const root = resolve(new URL('..', import.meta.url).pathname);
const source = await readFile(resolve(root, 'MultiShop/js/catalog-render.js'), 'utf8');
const api = {
  escapeHtml(value) { return String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;'); },
  formatKes(value) { return 'KES ' + Number(value).toLocaleString('en-KE'); },
  safeImageUrl(value) { return value || ''; },
  isPublished(product) { return product.status === 'published'; },
  productUrl(slug) { return '/multishop/product/' + slug; }
};
const window = { KCBF: api };
vm.runInContext(source, vm.createContext({ window, Array, Number, String, Set, encodeURIComponent }));

const product = { id: 'p1', slug: 'dress', name: 'Dress', status: 'published', priceKes: 420, availability: 'contact_for_availability' };
const card = api.renderProductCard(product);
assert.equal(api.availabilityLabel(product), 'Contact to confirm availability');
assert.match(card, /Contact to confirm availability/);
assert.match(card, /<a class="d-block" href="\/multishop\/product\/dress"/, 'the primary product image must open its exact detail route');
assert.match(card, /class="kcbf-product-card-main[^\"]*" href="\/multishop\/product\/dress"/, 'the main product content must be a semantic detail link');
assert.match(card, /data-commerce-action="cart"/, 'the cart action remains a separate control outside the product link');
assert.match(card, /data-commerce-action="wishlist"/, 'the wishlist action remains a separate control outside the product link');
assert.doesNotMatch(card, /contact_for_availability/);
assert.equal(api.availabilityLabel({ availability_status: 'limited_stock' }), 'Limited stock');
assert.equal(api.availabilityLabel({ availability_status: 'made_to_order' }), 'Made to order');
const madeToOrder = { id: 'mto-1', slug: 'custom-bag', name: 'Custom bag', status: 'published', priceKes: 450, stockQuantity: 0, availability_status: 'made_to_order', ordering_modes: ['made_to_order'] };
assert.match(api.renderProductCard(madeToOrder), /Made to order/);
assert.doesNotMatch(api.renderProductCard(madeToOrder), /data-commerce-action="cart"[^>]*disabled/, 'eligible made-to-order product may be added without ready-made stock');
const zeroReadyMade = { ...madeToOrder, availability_status: 'available', ordering_modes: ['ready_made'] };
assert.match(api.renderProductCard(zeroReadyMade), /data-commerce-action="cart"[^>]*disabled/, 'a ready-made product with zero stock must not be purchasable');
assert.equal(api.availabilityLabel({ availability_status: 'new_status_value' }), 'new status value');
assert.equal(api.availabilityLabel({}), 'Availability to be confirmed');
assert.equal(product.availability, 'contact_for_availability', 'public labels must not rewrite stored enum values');

console.log('PASS: customer-readable availability labels preserve raw database values');
