import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
const root = resolve(new URL('..', import.meta.url).pathname);
const publicPages = ['index.html', 'shop.html', 'contact.html', 'faq.html', 'help.html'];
const expected = new Map([
  ['index.html', '/multishop/'], ['shop.html', '/multishop/shop.html'],
  ['contact.html', '/multishop/contact.html'], ['faq.html', '/multishop/faq.html'], ['help.html', '/multishop/help.html']
]);
for (const name of publicPages) {
  const html = await readFile(resolve(root, 'MultiShop', name), 'utf8');
  assert.match(html, /<title>[^<]{30,60}<\/title>/, `${name} should have a useful title`);
  assert.match(html, /<meta name="description" content="[^\"]{50,160}">/, `${name} should have a 50–160 character description`);
  assert.match(html, /<link rel="canonical" href="https:\/\/knitcrochetbyfaith\.co\.ke/);
  assert.match(html, /property="og:title"/);
  assert.match(html, /property="og:description"/);
  assert.match(html, /property="og:image"/);
  assert.match(html, /name="twitter:image"/);
  assert.match(html, /name="twitter:card" content="summary_large_image"/);
  assert.equal((html.match(/<h1\b/gi) || []).length, 1, `${name} should have one H1`);
  assert.ok(html.includes(expected.get(name)), `${name} canonical should use the intended route`);
}
for (const name of ['account.html', 'cart.html', 'checkout.html', 'wishlist.html', 'admin/index.html']) {
  const html = await readFile(resolve(root, 'MultiShop', name), 'utf8');
  assert.match(html, /<meta[^>]+name="robots"[^>]+content="noindex,nofollow"/i, `${name} should be noindex`);
}
const detail = await readFile(resolve(root, 'MultiShop/detail.html'), 'utf8');
assert.match(detail, /<meta id="product-robots" name="robots" content="index,follow">/i, 'public product details should be indexable by default');
const detailJs = await readFile(resolve(root, 'MultiShop/js/pages/detail.js'), 'utf8');
assert.match(detailJs, /setRobots\('index,follow'\)/, 'published product details stay indexable after metadata rendering');
assert.match(detailJs, /setRobots\('noindex,nofollow'\)/, 'missing product details are excluded from indexing');
assert.match(detailJs, /new URL\('\/multishop\/product\//, 'runtime product metadata uses clean product canonicals');
assert.match(detailJs, /loading="eager" fetchpriority="high"/, 'primary product imagery is not lazy-loaded');
const home = await readFile(resolve(root, 'MultiShop/index.html'), 'utf8');
assert.doesNotMatch(home, /vendor-carousel|vendor-[1-8]\.jpg/,'unrelated template logos must not imply partnerships');
assert.doesNotMatch(home, /offer-[12]\.jpg/,'campaign panels must use the verified crochet imagery rather than fashion photos');
assert.match(home, /<source type="image\/webp"/, 'homepage uses optimized WebP sources with JPEG fallback');
const schemas = [...home.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
assert.equal(schemas.length, 1);
const graph = JSON.parse(schemas[0][1]);
assert.deepEqual(graph['@graph'].map((item) => item['@type']), ['Organization', 'WebSite']);
const redirects = await readFile(resolve(root, '_redirects'), 'utf8');
assert.match(redirects, /^\/multishop\/index\.html \/ 301!$/m);
assert.match(redirects, /^\/multishop\/faq \/multishop\/faq\.html 301!$/m);
assert.match(redirects, /^\/multishop\/faq\/ \/multishop\/faq\.html 301!$/m);
assert.doesNotMatch(redirects, /^\/multishop \/multishop\//m, 'a slash-normalized destination must not redirect to itself');
for (const name of publicPages) {
  const html = await readFile(resolve(root, 'MultiShop', name), 'utf8');
  for (const [, href] of html.matchAll(/href="([^"]*faq[^"]*)"/gi)) {
    assert.ok(href.endsWith('/multishop/faq.html') || href === '#faq', `${name} has a broken FAQ link: ${href}`);
  }
}
async function storefrontHtmlFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const found = await Promise.all(entries.map(async (entry) => {
    const path = resolve(directory, entry.name);
    return entry.isDirectory() ? storefrontHtmlFiles(path) : entry.name.endsWith('.html') ? [path] : [];
  }));
  return found.flat();
}
const allHtml = [resolve(root, 'index.html'), ...(await storefrontHtmlFiles(resolve(root, 'MultiShop')))];
for (const file of allHtml) {
  const html = await readFile(file, 'utf8');
  const footer = html.match(/<footer\b[\s\S]*?<\/footer>/i);
  assert.ok(footer, `${file} should retain its existing footer`);
  assert.match(footer[0], /https:\/\/knitcrochetbyfaith\.co\.ke\/#about/, `${file} footer should link to the real About section`);
  assert.doesNotMatch(footer[0], /href=["']\s*(?:#|javascript:)/i, `${file} footer must not contain inert placeholder links`);
  assert.doesNotMatch(footer[0], /data-unconfigured-social|knit&crotchetbyfaith\.co\.ke/i, `${file} footer must not contain dead social/credit links`);
  const footerLinks = [...footer[0].matchAll(/<a\b[^>]*href="([^"]*)"/gi)];
  assert.ok(footerLinks.length > 0, `${file} footer should contain navigation links`);
  for (const [, href] of footerLinks) assert.doesNotThrow(() => new URL(href, 'https://knitcrochetbyfaith.co.ke/'), `${file} has an invalid footer URL: ${href}`);
  for (const [, href] of html.matchAll(/href="([^"]*faq[^"]*)"/gi)) {
    assert.ok(href.endsWith('/multishop/faq.html') || href === '#faq', `${file} has a broken FAQ link: ${href}`);
  }
}
const robots = await readFile(resolve(root, 'robots.txt'), 'utf8');
assert.match(robots, /Sitemap: https:\/\/knitcrochetbyfaith\.co\.ke\/sitemap\.xml/);
assert.match(robots, /Disallow: \/multishop\/account\.html/);
assert.match(robots, /Disallow: \/multishop\/detail\.html/);
console.log('PASS: unique public SEO metadata, single H1, private noindex, basic identity schema and sitemap discovery');
