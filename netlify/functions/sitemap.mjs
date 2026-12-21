'use strict';

import {
  PRODUCT_CHUNK_SIZE,
  SITE_ORIGIN,
  sitemapIndex,
  publishedProductUrls,
  xmlResponse
} from './lib/sitemap-catalog.mjs';

export const config = { path: '/sitemap.xml', method: 'GET' };

export default async function sitemap(request) {
  if (request.method !== 'GET') return xmlResponse(405, '<?xml version="1.0"?><error>Method not allowed</error>');
  try {
    const productUrls = await publishedProductUrls();
    const productSitemaps = Math.max(1, Math.ceil(productUrls.length / PRODUCT_CHUNK_SIZE));
    const locations = [SITE_ORIGIN + '/sitemap-pages.xml'];
    for (let page = 1; page <= productSitemaps; page += 1) {
      locations.push(SITE_ORIGIN + '/sitemap-products-' + page + '.xml');
    }
    return xmlResponse(200, sitemapIndex(locations));
  } catch (error) {
    console.error('Sitemap index generation failed:', error);
    return xmlResponse(503, '<?xml version="1.0" encoding="UTF-8"?><error>Sitemap temporarily unavailable</error>');
  }
}
