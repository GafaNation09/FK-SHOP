/* Knit&Crochet by Faith — product detail lookup using the public approved catalog only. */
(function (window, document) {
    'use strict';

    const api = window.KCBF;
    if (!api) return;

    function text(product, camel, snake) {
        return product[camel] || product[snake] || '';
    }

    function setMeta(selector, value) {
        const element = document.querySelector(selector);
        if (element) element.setAttribute('content', value || '');
    }

    function setRobots(value) {
        const element = document.querySelector('#product-robots');
        if (element) element.setAttribute('content', value);
    }

    function updateProductMetadata(product) {
        setRobots('index,follow');
        const slug = String(product.slug || product.id || '');
        const route = typeof api.productUrl === 'function' ? api.productUrl(slug) : 'detail.html?product=' + encodeURIComponent(slug);
        const canonical = new URL(route, window.location.origin).toString();
        const title = (product.name || 'Product') + ' | Knit&Crochet by Faith';
        const description = String(product.shortDescription || product.short_description || product.description ||
            'View this handmade product from Knit&Crochet by Faith.').replace(/\s+/g, ' ').trim().slice(0, 300);
        document.title = title;
        setMeta('#product-meta-description', description);
        setMeta('#product-og-title', title);
        setMeta('#product-og-description', description);
        setMeta('#product-og-url', canonical);
        setMeta('#product-twitter-title', title);
        setMeta('#product-twitter-description', description);
        const canonicalLink = document.querySelector('#product-canonical');
        if (canonicalLink) canonicalLink.href = canonical;

        const photos = Array.isArray(product.images) ? product.images : [];
        const primary = photos.find(function (image) { return image && typeof image === 'object' && (image.isMain === true || image.is_main === true); }) || photos[0];
        const imageRecord = typeof primary === 'string' ? { url: primary } : (primary || {});
        const imageSource = imageRecord.url || imageRecord.image_url || imageRecord.imageUrl || '';
        const safeImage = api.safeImageUrl(imageSource);
        const absoluteImage = safeImage ? new URL(safeImage, document.baseURI).toString() : '';
        if (absoluteImage && new URL(absoluteImage).protocol === 'https:') {
            setMeta('#product-og-image', absoluteImage);
            setMeta('#product-twitter-image', absoluteImage);
        }

        const jsonLd = {
            '@context': 'https://schema.org',
            '@type': 'Product',
            name: String(product.name || 'Product'),
            description: description,
            image: absoluteImage ? [absoluteImage] : undefined,
            category: product.categoryName || product.category_name || undefined,
            brand: { '@type': 'Brand', name: 'Knit&Crochet by Faith' },
            url: canonical
        };
        const price = product.priceKes !== undefined ? product.priceKes : product.base_price_kes;
        if (price !== null && price !== undefined && price !== '' && Number.isFinite(Number(price)) && Number(price) >= 0 &&
            !(product.requiresQuote === true || product.requires_quote === true)) {
            jsonLd.offers = {
                '@type': 'Offer',
                priceCurrency: 'KES',
                price: Number(price).toFixed(2),
                url: canonical
            };
        }
        const stock = product.stockQuantity !== undefined ? product.stockQuantity : product.stock_quantity;
        const availability = product.availability || product.availability_status || '';
        if (availability === 'out_of_stock' || (stock !== null && stock !== undefined && Number(stock) === 0)) {
            if (jsonLd.offers) jsonLd.offers.availability = 'https://schema.org/OutOfStock';
        } else if (availability === 'available' || availability === 'in_stock' ||
            (stock !== null && stock !== undefined && Number(stock) > 0)) {
            if (jsonLd.offers) jsonLd.offers.availability = 'https://schema.org/InStock';
        }
        let jsonLdNode = document.querySelector('#product-jsonld');
        if (!jsonLdNode) {
            jsonLdNode = document.createElement('script');
            jsonLdNode.id = 'product-jsonld';
            jsonLdNode.type = 'application/ld+json';
            document.head.appendChild(jsonLdNode);
        }
        jsonLdNode.textContent = JSON.stringify(jsonLd, function (key, value) { return value === undefined ? undefined : value; })
            .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
        return canonical;
    }

    function bindProductSharing(product, canonicalUrl, panel) {
        const shareStatus = panel.querySelector('[data-detail-share-status]');
        const shareTitle = String(product.name || 'Handmade crochet product');
        const whatsapp = panel.querySelector('[data-detail-share-whatsapp]');
        if (whatsapp) whatsapp.href = 'https://wa.me/?text=' + encodeURIComponent(shareTitle + ' — ' + canonicalUrl);
        const nativeButton = panel.querySelector('[data-detail-native-share]');
        if (nativeButton && typeof navigator.share === 'function') nativeButton.hidden = false;
        const copyButton = panel.querySelector('[data-detail-copy-link]');
        if (copyButton) copyButton.addEventListener('click', async function () {
            try {
                if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(canonicalUrl);
                else {
                    const input = document.createElement('textarea');
                    input.value = canonicalUrl;
                    input.setAttribute('readonly', '');
                    input.style.position = 'fixed';
                    input.style.opacity = '0';
                    document.body.appendChild(input);
                    input.select();
                    const copied = document.execCommand('copy');
                    input.remove();
                    if (!copied) throw new Error('Clipboard unavailable');
                }
                if (shareStatus) shareStatus.textContent = 'Product link copied.';
            } catch (error) {
                if (shareStatus) shareStatus.textContent = 'Could not copy the link. Please copy the address from your browser.';
            }
        });
        if (nativeButton) nativeButton.addEventListener('click', async function () {
            if (typeof navigator.share !== 'function') return;
            try {
                await navigator.share({ title: shareTitle, text: 'View this handmade product from Knit&Crochet by Faith.', url: canonicalUrl });
                if (shareStatus) shareStatus.textContent = 'Product shared.';
            } catch (error) {
                if (error && error.name !== 'AbortError' && shareStatus) shareStatus.textContent = 'The product could not be shared from this device.';
            }
        });
    }

    function listText(value) {
        if (Array.isArray(value)) return value.filter(Boolean).join(', ');
        return typeof value === 'string' ? value.trim() : '';
    }

    function productImage(product) {
        const photos = Array.isArray(product.images) ? product.images : [];
        const primaryEntry = photos.find(function (image) {
            return image && typeof image === 'object' && (image.isMain === true || image.is_main === true);
        }) || photos[0] || {};
        const primary = typeof primaryEntry === 'string' ? { url: primaryEntry } : primaryEntry;
        const source = product.mainImage || product.main_image_url || product.imageUrl || product.image_url ||
            primary.url || primary.imageUrl || primary.image_url || primary.storagePath || primary.storage_path || '';
        const url = api.safeImageUrl(source);
        if (url) {
            return '<img class="img-fluid w-100" data-detail-main-image src="' + api.escapeHtml(url) + '" alt="' +
                api.escapeHtml(product.mainImageAlt || product.main_image_alt || primary.altText || primary.alt_text || product.name || 'Handmade crochet item') + '" loading="lazy">';
        }
        return '<div class="kcbf-photo-placeholder kcbf-photo-placeholder--product" role="img" aria-label="Approved product photograph not yet supplied">' +
            '<i class="far fa-image" aria-hidden="true"></i><small>Approved product photo to be added</small></div>';
    }

    function safeVideoUrl(value) {
        if (typeof value !== 'string' || !value.trim()) return '';
        try {
            const parsed = new URL(value.trim(), window.location.href);
            if (parsed.username || parsed.password) return '';
            if (parsed.protocol === 'http:') {
                parsed.protocol = 'https:';
                if (parsed.port === '80') parsed.port = '';
            }
            if (parsed.protocol !== 'https:') return '';
            return parsed.href;
        } catch (error) { return ''; }
    }

    function renderPublicAttributes(list, wrapper, attributes) {
        if (!list || !wrapper) return;
        list.replaceChildren();
        const entries = attributes && typeof attributes === 'object' && !Array.isArray(attributes)
            ? Object.entries(attributes)
            : [];
        entries.forEach(function (entry) {
            const key = String(entry[0] || '').trim();
            const raw = entry[1];
            let value = '';
            if (Array.isArray(raw)) {
                value = raw.filter(function (item) {
                    return typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean';
                }).map(String).join(', ');
            } else if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') {
                value = String(raw);
            }
            if (!key || !value) return;
            const term = document.createElement('dt');
            term.className = 'col-sm-4';
            term.textContent = key.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
            const description = document.createElement('dd');
            description.className = 'col-sm-8';
            description.textContent = value;
            list.append(term, description);
        });
        wrapper.hidden = !list.childElementCount;
    }

    function renderRelatedProducts(product, products) {
        const section = document.querySelector('[data-related-products]');
        const grid = document.querySelector('[data-related-products-grid]');
        if (!section || !grid || typeof api.renderProductCard !== 'function') return;
        const currentId = String(product.id || '');
        const currentSlug = String(product.slug || '');
        const categorySlug = api.productCategorySlug ? api.productCategorySlug(product) : (product.categorySlug || product.category_slug || '');
        function eligible(item) {
            const availability = item.availability || item.availability_status || '';
            const stock = item.stockQuantity !== undefined ? item.stockQuantity : item.stock_quantity;
            return String(item.id || '') !== currentId && String(item.slug || '') !== currentSlug &&
                availability !== 'out_of_stock' && !(stock !== null && stock !== undefined && Number(stock) <= 0);
        }
        function order(items) {
            return items.sort(function (a, b) {
            return Number(Boolean(b.featured || b.is_featured)) - Number(Boolean(a.featured || a.is_featured)) ||
                new Date(b.createdAt || b.created_at || 0) - new Date(a.createdAt || a.created_at || 0);
            });
        }
        const others = products.filter(eligible);
        const sameCategory = order(others.filter(function (item) {
            return categorySlug && (api.productCategorySlug ? api.productCategorySlug(item) : (item.categorySlug || item.category_slug || '')) === categorySlug;
        }));
        const sameCategoryIds = new Set(sameCategory.map(function (item) { return String(item.id || item.slug || ''); }));
        const alternatives = order(others.filter(function (item) { return !sameCategoryIds.has(String(item.id || item.slug || '')); }));
        const related = sameCategory.concat(alternatives).slice(0, 4);
        grid.innerHTML = related.map(function (item) {
            return api.renderProductCard(item, 'col-6 col-lg-3 col-md-4 pb-1');
        }).join('');
        section.hidden = related.length === 0;
    }

    api.ready.then(function (data) {
        const params = new URLSearchParams(window.location.search);
        const routeMatch = window.location.pathname.match(/\/product\/([^/]+)\/?$/);
        let pathSlug = '';
        try { pathSlug = routeMatch ? decodeURIComponent(routeMatch[1]) : ''; } catch (error) { pathSlug = ''; }
        const requested = params.get('product') || params.get('id') || pathSlug;
        const products = api.availableProducts(data);
        const product = products.find(function (item) {
            return String(item.slug || '') === requested || String(item.id || '') === requested ||
                (Array.isArray(item.previousSlugs) && item.previousSlugs.includes(requested));
        });
        const empty = document.querySelector('[data-detail-empty]');
        const panel = document.querySelector('[data-detail-content]');
        if (!product || !panel) {
            setRobots('noindex,nofollow');
            if (empty) empty.hidden = false;
            return;
        }

        if (empty) empty.hidden = true;
        panel.hidden = false;
        if (routeMatch && product.slug && product.slug !== requested && typeof api.productUrl === 'function') {
            window.history.replaceState(window.history.state, '', api.productUrl(product.slug));
        }
        const canonicalUrl = updateProductMetadata(product);
        const productCrumb = document.querySelector('[data-detail-breadcrumb-product]');
        if (productCrumb) productCrumb.textContent = product.name || 'Product';
        const categoryCrumb = document.querySelector('[data-detail-breadcrumb-category]');
        const categorySlug = api.productCategorySlug ? api.productCategorySlug(product) : (product.categorySlug || product.category_slug || '');
        const categoryName = product.categoryName || product.category_name || '';
        if (categoryCrumb && categorySlug && categoryName) {
            categoryCrumb.textContent = categoryName;
            categoryCrumb.href = 'shop.html?category=' + encodeURIComponent(categorySlug);
            categoryCrumb.hidden = false;
        }
        renderRelatedProducts(product, products);
        bindProductSharing(product, canonicalUrl, panel);
        const imageContainer = document.querySelector('[data-detail-image]');
        if (imageContainer) imageContainer.innerHTML = productImage(product);
        panel.querySelector('[data-detail-name]').textContent = product.name || 'Product name to be added';
        let rawPrice = product.priceKes;
        if (rawPrice === undefined) rawPrice = product.price_kes;
        if (rawPrice === undefined) rawPrice = product.base_price_kes;
        let originalPrice = product.originalPriceKes;
        if (originalPrice === undefined) originalPrice = product.original_price_kes;
        const requiresQuote = product.requiresQuote === true || product.requires_quote === true;
        const priceNode = panel.querySelector('[data-detail-price]');
        const hasPrice = rawPrice !== null && rawPrice !== undefined && rawPrice !== '' && Number.isFinite(Number(rawPrice)) && Number(rawPrice) >= 0;
        if (hasPrice && !requiresQuote) {
            priceNode.setAttribute('data-price-kes', String(Number(rawPrice)));
            priceNode.textContent = typeof api.formatMoney === 'function' ? api.formatMoney(rawPrice) : api.formatKes(rawPrice);
        } else {
            priceNode.removeAttribute('data-price-kes');
            priceNode.textContent = requiresQuote ? 'Price by quotation' : 'Price to be confirmed';
        }
        const originalNode = panel.querySelector('[data-detail-original-price]');
        if (originalNode) {
            const currentAmount = Number(rawPrice);
            const originalAmount = Number(originalPrice);
            const hasDiscount = rawPrice !== null && rawPrice !== undefined && rawPrice !== '' &&
                originalPrice !== null && originalPrice !== undefined && originalPrice !== '' &&
                Number.isFinite(currentAmount) && Number.isFinite(originalAmount) && originalAmount > currentAmount;
            if (hasDiscount) {
                originalNode.setAttribute('data-price-kes', String(originalAmount));
                originalNode.textContent = typeof api.formatMoney === 'function' ? api.formatMoney(originalPrice) : api.formatKes(originalPrice);
            } else {
                originalNode.removeAttribute('data-price-kes');
                originalNode.textContent = '';
            }
            originalNode.hidden = !hasDiscount;
        }
        panel.querySelector('[data-detail-description]').textContent = text(product, 'description', 'description') || 'Product description to be added.';
        panel.querySelector('[data-detail-category]').textContent = product.categoryName || product.category_name || product.categorySlug || product.category_slug || 'Category details to be confirmed';
        panel.querySelector('[data-detail-availability]').textContent = api.availabilityLabel
            ? api.availabilityLabel(product)
            : (product.availability || product.availability_status || 'Availability to be confirmed');
        const productionDays = product.productionTimeDays !== undefined ? product.productionTimeDays : product.production_time_days;
        panel.querySelector('[data-detail-production]').textContent = Number(productionDays) > 0
            ? Number(productionDays) + (Number(productionDays) === 1 ? ' day' : ' days')
            : product.productionTime || product.production_time || 'Production time to be confirmed';
        panel.querySelector('[data-detail-materials]').textContent = product.materials || 'Materials to be confirmed';
        panel.querySelector('[data-detail-care]').textContent = product.careInstructions || product.care_instructions || 'Care instructions to be confirmed';
        const optionalValues = {
            colors: listText(product.colors),
            sizes: listText(product.sizes),
            patterns: listText(product.patterns),
            personalization: listText(product.personalizationOptions || product.personalization_options),
            measurements: product.measurements || '',
            weight: (product.weightGrams !== undefined ? product.weightGrams : product.weight_grams) !== undefined &&
                (product.weightGrams !== undefined ? product.weightGrams : product.weight_grams) !== null
                ? (product.weightGrams !== undefined ? product.weightGrams : product.weight_grams) + ' g' : '',
            shipping: product.shippingInformation || product.shipping_information || ''
        };
        Object.keys(optionalValues).forEach(function (field) {
            const value = optionalValues[field];
            const node = panel.querySelector('[data-detail-' + field + ']');
            if (node) {
                node.textContent = value || 'Not specified';
                const row = node.closest('[data-detail-optional]');
                if (row) row.hidden = !value;
            }
        });
        renderPublicAttributes(
            panel.querySelector('[data-detail-attributes]'),
            panel.querySelector('[data-detail-attributes-container]'),
            product.attributes
        );
        const stock = product.stockQuantity !== undefined ? product.stockQuantity : product.stock_quantity;
        const quantity = panel.querySelector('[data-detail-quantity]');
        const addCart = panel.querySelector('[data-detail-cart]');
        const addWishlist = panel.querySelector('[data-detail-wishlist]');
        const identifier = String(product.id || product.slug || '');
        if (quantity) {
            quantity.disabled = false;
            if (stock !== null && stock !== undefined) quantity.setAttribute('max', String(stock));
        }
        if (addCart) {
            addCart.setAttribute('data-product-id', identifier);
            const available = product.availability || product.availability_status || '';
            const cartPrice = Number(rawPrice);
            const stockAvailable = stock === null || stock === undefined || Number(stock) > 0;
            const canOrder = rawPrice !== null && rawPrice !== undefined && rawPrice !== '' && Number.isFinite(cartPrice) && cartPrice >= 0 &&
                !(product.requiresQuote === true || product.requires_quote === true) && available !== 'out_of_stock' && stockAvailable;
            addCart.disabled = !canOrder;
            if (!canOrder) addCart.title = 'A verified price and available stock are required before adding this item to the cart.';
            else addCart.removeAttribute('title');
        }
        if (addWishlist) {
            addWishlist.setAttribute('data-product-id', identifier);
            addWishlist.setAttribute('data-product-name', product.name || 'product');
            addWishlist.disabled = false;
            const saved = Boolean(api.commerce && api.commerce.isWishlisted && api.commerce.isWishlisted(identifier));
            addWishlist.setAttribute('aria-pressed', String(saved));
            addWishlist.innerHTML = '<i class="' + (saved ? 'fas' : 'far') + ' fa-heart mr-1" aria-hidden="true"></i>' + (saved ? 'Saved to favourites' : 'Add to favourites');
        }
        panel.querySelector('[data-detail-quote]').href = 'contact.html?product=' + encodeURIComponent(product.slug || product.id);

        const photos = Array.isArray(product.images) ? product.images : [];
        const gallery = document.querySelector('[data-detail-gallery]');
        if (gallery && photos.length) {
            const primary = photos.find(function (image) {
                return image && typeof image === 'object' && (image.isMain === true || image.is_main === true);
            }) || photos[0];
            gallery.innerHTML = photos.filter(function (image) { return image !== primary; }).map(function (image) {
                const item = typeof image === 'string' ? { url: image } : image;
                const src = api.safeImageUrl(item.url || item.imageUrl || item.image_url || item.storagePath || item.storage_path || '');
                if (!src) return '';
                const index = photos.indexOf(image);
                const alt = api.escapeHtml(item.altText || item.alt_text || product.name || 'Product image');
                return '<div class="col-3 mb-2"><button class="btn btn-link p-0 w-100" type="button" data-detail-photo-index="' + index + '" aria-label="View product photo ' + (index + 1) + ': ' + alt + '"><img class="img-fluid border" src="' + api.escapeHtml(src) + '" alt="" loading="lazy"></button><small class="d-block text-muted text-truncate">' + alt + '</small></div>';
            }).join('');
            gallery.addEventListener('click', function (event) {
                const button = event.target.closest('[data-detail-photo-index]');
                if (!button) return;
                const item = photos[Number(button.getAttribute('data-detail-photo-index'))];
                if (!item) return;
                const photo = typeof item === 'string' ? { url: item } : item;
                const src = api.safeImageUrl(photo.url || photo.imageUrl || photo.image_url || photo.storagePath || photo.storage_path || '');
                const mainImage = imageContainer && imageContainer.querySelector('[data-detail-main-image]');
                if (!src || !mainImage) return;
                mainImage.src = src;
                mainImage.alt = photo.altText || photo.alt_text || product.name || 'Product image';
            });
        }
        const videos = Array.isArray(product.videos) ? product.videos : [];
        const videoContainer = document.querySelector('[data-detail-videos]');
        if (videoContainer) {
            videoContainer.replaceChildren();
            videos.forEach(function (item, index) {
                const source = safeVideoUrl(item && (item.url || item.video_url));
                if (!source) return;
                const figure = document.createElement('figure');
                figure.className = 'mb-3';
                const player = document.createElement('video');
                player.className = 'w-100';
                player.controls = true;
                player.preload = 'metadata';
                player.playsInline = true;
                player.setAttribute('aria-label', item.caption || ('Product video ' + (index + 1)));
                const media = document.createElement('source');
                media.src = source;
                media.type = item.mimeType || item.mime_type || 'video/mp4';
                player.appendChild(media);
                figure.appendChild(player);
                if (item.caption) {
                    const caption = document.createElement('figcaption');
                    caption.className = 'small text-muted mt-1';
                    caption.textContent = item.caption;
                    figure.appendChild(caption);
                }
                videoContainer.appendChild(figure);
            });
            videoContainer.hidden = !videoContainer.childElementCount;
        }
    });
}(window, document));
