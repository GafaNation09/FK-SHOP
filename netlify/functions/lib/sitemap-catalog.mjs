'use strict';

export const SITE_ORIGIN = 'https://knitcrochetbyfaith.co.ke';
export const PRODUCT_CHUNK_SIZE = 10000;
export const PUBLIC_PATHS = [
  '/',
  '/multishop/shop.html',
  '/multishop/contact.html',
  '/multishop/faq.html',
  '/multishop/help.html',
  '/multishop/privacy.html',
  '/multishop/terms.html'
];

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function xmlEscape(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[character]);
}

export function xmlResponse(status, body) {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': status === 200 ? 'public, max-age=0, s-maxage=300, stale-while-revalidate=300' : 'no-store'
    }
  });
}

function explicitNoindex(attributes) {
  if (!attributes || typeof attributes !== 'object' || Array.isArray(attributes)) return false;
  return attributes.noindex === true || attributes.noIndex === true || attributes.indexable === false ||
    String(attributes.robots || '').toLowerCase().split(',').map((value) => value.trim()).includes('noindex');
}

async function publicConfig() {
  const response = await fetch(new URL('/multishop/data/runtime-config.json', SITE_ORIGIN));
  if (!response.ok) throw new Error('Public catalog configuration unavailable');
  const config = await response.json();
  const supabaseUrl = new URL(String(config.supabaseUrl || ''));
  const publishableKey = String(config.supabasePublishableKey || '');
  if (supabaseUrl.protocol !== 'https:' || !publishableKey) throw new Error('Public catalog configuration invalid');
  return { supabaseUrl, publishableKey };
}

export async function publishedProductUrls() {
  const { supabaseUrl, publishableKey } = await publicConfig();
  const urls = [];
  const seenSlugs = new Set();
  const pageSize = 1000;
  for (let offset = 0; ; offset += pageSize) {
    const query = new URLSearchParams({
      select: 'slug,attributes,product_categories!inner(is_active)',
      status: 'eq.published',
      'product_categories.is_active': 'eq.true',
      order: 'slug.asc',
      limit: String(pageSize),
      offset: String(offset)
    });
    const response = await fetch(new URL('/rest/v1/products?' + query.toString(), supabaseUrl), {
      headers: { apikey: publishableKey, Authorization: 'Bearer ' + publishableKey, Accept: 'application/json' }
    });
    if (!response.ok) throw new Error('Published product sitemap lookup failed');
    const rows = await response.json();
    if (!Array.isArray(rows)) throw new Error('Published product response invalid');
    for (const row of rows) {
      const slug = typeof row.slug === 'string' ? row.slug.trim() : '';
      if (!SLUG_PATTERN.test(slug) || seenSlugs.has(slug) || explicitNoindex(row.attributes)) continue;
      seenSlugs.add(slug);
      urls.push(SITE_ORIGIN + '/multishop/product/' + encodeURIComponent(slug));
    }
    if (rows.length < pageSize) break;
  }
  return urls;
}

export function urlSet(urls) {
  return '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    urls.map((url) => '  <url><loc>' + xmlEscape(url) + '</loc></url>').join('\n') +
    '\n</urlset>\n';
}

export function sitemapIndex(locations) {
  return '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    locations.map((url) => '  <sitemap><loc>' + xmlEscape(url) + '</loc></sitemap>').join('\n') +
    '\n</sitemapindex>\n';
}
