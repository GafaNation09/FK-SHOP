'use strict';

import { PUBLIC_PATHS, SITE_ORIGIN, urlSet, xmlResponse } from './lib/sitemap-catalog.mjs';

export const config = { path: '/sitemap-pages.xml', method: 'GET' };

export default function sitemapPages(request) {
  if (request.method !== 'GET') return xmlResponse(405, '<?xml version="1.0"?><error>Method not allowed</error>');
  return xmlResponse(200, urlSet(PUBLIC_PATHS.map((path) => SITE_ORIGIN + path)));
}
