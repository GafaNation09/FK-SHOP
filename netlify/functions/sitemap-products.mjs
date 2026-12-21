'use strict';

import {
  PRODUCT_CHUNK_SIZE,
  publishedProductUrls,
  urlSet,
  xmlResponse
} from './lib/sitemap-catalog.mjs';

export const config = { path: '/sitemap-products-:page.xml', method: 'GET' };

export default async function sitemapProducts(request, context) {
  if (request.method !== 'GET') return xmlResponse(405, '<?xml version="1.0"?><error>Method not allowed</error>');
  const rawPage = String(context?.params?.page || new URL(request.url).searchParams.get('page') || '');
  if (!/^\d+$/.test(rawPage) || Number(rawPage) < 1) {
    return xmlResponse(400, '<?xml version="1.0"?><error>Invalid sitemap page</error>');
  }
  try {
    const page = Number(rawPage);
    const productUrls = await publishedProductUrls();
    const start = (page - 1) * PRODUCT_CHUNK_SIZE;
    if (start >= productUrls.length && !(page === 1 && productUrls.length === 0)) {
      return xmlResponse(404, '<?xml version="1.0"?><error>Sitemap page not found</error>');
    }
    return xmlResponse(200, urlSet(productUrls.slice(start, start + PRODUCT_CHUNK_SIZE)));
  } catch (error) {
    console.error('Product sitemap generation failed:', error);
    return xmlResponse(503, '<?xml version="1.0" encoding="UTF-8"?><error>Sitemap temporarily unavailable</error>');
  }
}
