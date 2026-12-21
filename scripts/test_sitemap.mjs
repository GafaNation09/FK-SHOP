import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const root = resolve(new URL('..', import.meta.url).pathname);
const sitemapModule = await import(pathToFileURL(resolve(root, 'netlify/functions/sitemap.mjs')).href);
const pagesModule = await import(pathToFileURL(resolve(root, 'netlify/functions/sitemap-pages.mjs')).href);
const productsModule = await import(pathToFileURL(resolve(root, 'netlify/functions/sitemap-products.mjs')).href);
assert.equal(sitemapModule.config.path, '/sitemap.xml');
assert.equal(pagesModule.config.path, '/sitemap-pages.xml');
assert.equal(productsModule.config.path, '/sitemap-products-:page.xml');

const originalFetch = globalThis.fetch;
let catalogue = [];
const configResponse = () => new Response(JSON.stringify({
  supabaseUrl: 'https://project.example',
  supabasePublishableKey: 'sb_publishable_test'
}), { status: 200 });
function productRows() {
  return catalogue;
}
try {
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    if (url.pathname === '/multishop/data/runtime-config.json') return configResponse();
    assert.equal(url.hostname, 'project.example');
    assert.equal(url.pathname, '/rest/v1/products');
    assert.equal(url.searchParams.get('status'), 'eq.published');
    assert.equal(url.searchParams.get('product_categories.is_active'), 'eq.true');
    assert.match(url.searchParams.get('select'), /^slug,attributes,/);
    const offset = Number(url.searchParams.get('offset') || 0);
    const limit = Number(url.searchParams.get('limit') || 1000);
    const published = productRows().filter((row) => !row.status || row.status === 'published');
    return new Response(JSON.stringify(published.slice(offset, offset + limit)), { status: 200 });
  };

  catalogue = [
    { slug: 'published-crochet-bag', attributes: {} },
    { slug: 'out-of-stock-hat', attributes: { availability: 'out_of_stock' } },
    { slug: 'published-crochet-bag', attributes: {} },
    { slug: 'not-indexed-item', attributes: { noindex: true } },
    { slug: 'bad slug', attributes: {} },
    { slug: 'draft-item', status: 'draft', attributes: {} }
  ];
  let response = await sitemapModule.default(new Request('https://knitcrochetbyfaith.co.ke/sitemap.xml'));
  assert.equal(response.status, 200);
  let xml = await response.text();
  assert.match(xml, /sitemap-pages\.xml/);
  assert.match(xml, /sitemap-products-1\.xml/);
  assert.doesNotMatch(xml, /sitemap-products-2\.xml/);
  response = await productsModule.default(new Request('https://knitcrochetbyfaith.co.ke/sitemap-products-1.xml'), { params: { page: '1' } });
  xml = await response.text();
  assert.equal(response.status, 200);
  assert.match(xml, /product\/published-crochet-bag/);
  assert.match(xml, /product\/out-of-stock-hat/);
  assert.doesNotMatch(xml, /not-indexed-item|bad%20slug|draft-item/);

  for (const count of [200, 2000]) {
    catalogue = Array.from({ length: count }, (_, index) => ({ slug: `catalogue-item-${index + 1}`, attributes: {} }));
    response = await sitemapModule.default(new Request('https://knitcrochetbyfaith.co.ke/sitemap.xml'));
    xml = await response.text();
    assert.equal(response.status, 200);
    assert.equal((xml.match(/<sitemap>/g) || []).length, 2, `${count} products should fit in one product sitemap`);
    response = await productsModule.default(new Request('https://knitcrochetbyfaith.co.ke/sitemap-products-1.xml'), { params: { page: '1' } });
    xml = await response.text();
    assert.equal((xml.match(/<url>/g) || []).length, count);
  }

  catalogue = Array.from({ length: 50001 }, (_, index) => ({ slug: `large-catalogue-item-${index + 1}`, attributes: {} }));
  response = await sitemapModule.default(new Request('https://knitcrochetbyfaith.co.ke/sitemap.xml'));
  xml = await response.text();
  assert.equal(response.status, 200);
  assert.equal((xml.match(/<sitemap>/g) || []).length, 7, '50,001 products should split into six product sitemaps plus public pages');
  assert.match(xml, /sitemap-products-6\.xml/);
  assert.doesNotMatch(xml, /sitemap-products-7\.xml/);

  response = await productsModule.default(new Request('https://knitcrochetbyfaith.co.ke/sitemap-products-1.xml'), { params: { page: '1' } });
  xml = await response.text();
  assert.equal((xml.match(/<url>/g) || []).length, 10000);
  response = await productsModule.default(new Request('https://knitcrochetbyfaith.co.ke/sitemap-products-6.xml'), { params: { page: '6' } });
  xml = await response.text();
  assert.equal((xml.match(/<url>/g) || []).length, 1);

  response = await pagesModule.default(new Request('https://knitcrochetbyfaith.co.ke/sitemap-pages.xml'));
  xml = await response.text();
  assert.equal((xml.match(/<url>/g) || []).length, 7);
  assert.doesNotMatch(xml, /account|cart|checkout|wishlist|admin/);

  const denied = await sitemapModule.default(new Request('https://knitcrochetbyfaith.co.ke/sitemap.xml', { method: 'POST' }));
  assert.equal(denied.status, 405);
} finally {
  globalThis.fetch = originalFetch;
}

const staticSitemap = await readFile(resolve(root, 'sitemap.xml'), 'utf8');
assert.match(staticSitemap, /<sitemapindex/);
assert.match(staticSitemap, /sitemap-pages\.xml/);
assert.match(staticSitemap, /sitemap-products-1\.xml/);
assert.doesNotMatch(staticSitemap, /detail\.html\?product=/, 'static sitemap must not retain legacy query product URLs');
console.log('PASS: scalable sitemap index, chunked product sitemaps, eligibility filters, and 50,001-product split simulation');
