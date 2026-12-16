/* Customer account sections, saved Kenya delivery address, and owner-scoped order details/tracking. */
(function (window, document) {
    'use strict';

    const api = window.KCBF = window.KCBF || {};
    const profileForm = document.querySelector('[data-customer-profile-form]');
    const emailForm = document.querySelector('[data-customer-email-form]');
    const addressForm = document.querySelector('[data-customer-address-form]');
    const passwordForm = document.querySelector('[data-customer-password-form]');
    const orderRegion = document.querySelector('[data-order-history]');
    const orderDetail = document.querySelector('[data-order-detail]');
    const orderMore = document.querySelector('[data-order-load-more]');
    const notificationList = document.querySelector('[data-account-notification-list]');
    const notificationStatus = document.querySelector('[data-account-notifications-status]');
    const notificationCounts = document.querySelectorAll('[data-account-notification-count]');
    const notificationDeleteAll = document.querySelector('[data-account-notifications-delete-all]');
    const profileStatus = document.querySelector('[data-profile-status]');
    const emailStatus = document.querySelector('[data-email-status]');
    const addressStatus = document.querySelector('[data-address-status]');
    const passwordStatus = document.querySelector('[data-password-status]');
    const nameInput = document.querySelector('#customer-full-name');
    const telephoneInput = document.querySelector('#customer-telephone');
    const currentEmailInput = document.querySelector('#customer-current-email');
    const accountNavigation = document.querySelector('[data-account-navigation]');
    const accountMenuToggle = document.querySelector('[data-account-menu-toggle]');
    const notificationShortcut = document.querySelector('[data-account-notifications-open]');
    const accountFeatureImage = document.querySelector('[data-account-feature-image]');
    const PAGE_SIZE = 25;
    const ORDER_COLUMNS = 'id,order_reference,order_status,payment_status,currency_code,subtotal_kes,delivery_fee_kes,total_kes,shipping_address,created_at,order_items(id,product_id,product_name,product_slug,photo_url,quantity,unit_price_kes,line_total_kes,selected_options),payment_transactions(id,status,amount_kes,provider,provider_reference,provider_transaction_id,mpesa_receipt,created_at,updated_at),order_status_history(id,previous_status,new_status,created_at)';
    const sectionNames = ['personal', 'orders', 'address', 'payment', 'password', 'notifications'];
    let supabase = null;
    let activeUser = null;
    let loadVersion = 0;
    let orderOffset = 0;
    let ordersLoading = false;
    let orderButtonsEnabled = true;

    function setAccountMenuOpen(open) {
        if (!accountNavigation || !accountMenuToggle) return;
        const isOpen = Boolean(open);
        accountNavigation.classList.toggle('is-open', isOpen);
        accountMenuToggle.setAttribute('aria-expanded', String(isOpen));
        accountMenuToggle.setAttribute('aria-label', isOpen ? 'Close account sections' : 'Open account sections');
    }

    if (accountMenuToggle) accountMenuToggle.addEventListener('click', function () {
        setAccountMenuOpen(accountMenuToggle.getAttribute('aria-expanded') !== 'true');
    });
    document.addEventListener('keydown', function (event) {
        if (event.key === 'Escape' && accountNavigation && accountNavigation.classList.contains('is-open')) {
            setAccountMenuOpen(false);
            accountMenuToggle.focus();
        }
    });
    window.addEventListener('resize', function () {
        if (window.matchMedia && window.matchMedia('(min-width: 768px)').matches) setAccountMenuOpen(false);
    });
    if (accountFeatureImage) accountFeatureImage.addEventListener('error', function () {
        const feature = accountFeatureImage.closest('.kcbf-account-feature');
        if (feature) feature.classList.add('kcbf-account-feature--image-fallback');
        accountFeatureImage.hidden = true;
    }, { once: true });

    function status(target, message, kind) {
        if (!target) return;
        target.textContent = message || '';
        target.className = 'small mt-2 mb-0 ' + (kind === 'error' ? 'text-danger' : kind === 'success' ? 'text-success' : 'text-muted');
    }

    function busy(form, value) {
        if (!form) return;
        form.querySelectorAll('button[type="submit"]').forEach(function (button) {
            button.disabled = value;
            button.setAttribute('aria-busy', String(value));
        });
    }

    function errorText(error) {
        return error && error.message ? String(error.message) : 'The request could not be completed. Please try again.';
    }

    function node(tag, text, className) {
        const element = document.createElement(tag);
        if (text !== undefined && text !== null) element.textContent = String(text);
        if (className) element.className = className;
        return element;
    }

    function money(value, currency) {
        const amount = Number(value);
        if (!Number.isFinite(amount)) return 'KES —';
        const code = currency || 'KES';
        try { return new Intl.NumberFormat(undefined, { style: 'currency', currency: code, maximumFractionDigits: 0 }).format(amount); }
        catch (_) { return code + ' ' + amount.toFixed(0); }
    }

    function dateText(value) {
        if (!value) return 'Date unavailable';
        const date = new Date(value);
        return Number.isNaN(date.getTime()) ? 'Date unavailable' : date.toLocaleString();
    }

    function humanizeStatus(value) {
        const labels = {
            pending: 'Pending', confirmed: 'Accepted', processing: 'In progress', in_production: 'In production',
            ready_for_dispatch: 'Ready for dispatch or collection', dispatched: 'On the way', delivered: 'Delivered',
            cancelled: 'Cancelled', revoked: 'Cancelled', requires_action: 'Awaiting M-Pesa confirmation',
            paid: 'Paid', failed: 'Failed', refunded: 'Refunded', partially_refunded: 'Partially refunded'
        };
        return labels[String(value || '').trim().toLowerCase()] || 'Status being checked';
    }

    function setNotificationCount(count) {
        if (!notificationCounts || !notificationCounts.length) return;
        const unread = Number.isSafeInteger(Number(count)) ? Math.max(0, Number(count)) : 0;
        notificationCounts.forEach(function (badge) {
            badge.textContent = unread > 99 ? '99+' : String(unread);
            badge.hidden = unread === 0;
            badge.setAttribute('aria-label', unread + ' unread notification' + (unread === 1 ? '' : 's'));
        });
    }

    async function loadAccountNotifications() {
        if (!notificationList || !notificationStatus) return;
        if (!supabase || !activeUser) {
            notificationList.replaceChildren();
            notificationStatus.textContent = 'Sign in to view notifications for your account.';
            setNotificationCount(0);
            if (notificationDeleteAll) notificationDeleteAll.disabled = true;
            return;
        }
        const userId = activeUser.id;
        notificationStatus.textContent = 'Loading your notifications…';
        try {
            const badge = await supabase.from('user_notifications').select('id', { count: 'exact', head: true })
                .eq('recipient_user_id', userId).is('read_at', null).is('deleted_at', null);
            if (badge.error) throw badge.error;
            if (!activeUser || activeUser.id !== userId) return;
            setNotificationCount(badge.count || 0);
            const result = await supabase.from('user_notifications')
                .select('id,notification_type,title,message,link,delivery_status,delivered_at,read_at,created_at')
                .eq('recipient_user_id', userId).is('deleted_at', null)
                .order('created_at', { ascending: false }).limit(100);
            if (result.error) throw result.error;
            if (!activeUser || activeUser.id !== userId) return;
            const records = Array.isArray(result.data) ? result.data : [];
            notificationList.replaceChildren();
            notificationStatus.textContent = records.length ? 'Showing your latest ' + records.length + ' notification' + (records.length === 1 ? '' : 's') + '.' : 'You’re all caught up. No notifications yet.';
            if (notificationDeleteAll) notificationDeleteAll.disabled = records.length === 0;
            records.forEach(function (record) {
                const article = node('article', null, 'kcbf-notification-card' + (record.read_at ? '' : ' is-unread'));
                article.setAttribute('data-notification-id', String(record.id));
                const heading = node('h4', record.title || 'Store update', 'h6 mb-2');
                article.appendChild(heading);
                article.appendChild(node('p', record.message || '', 'mb-2 text-break'));
                const received = record.created_at || record.delivered_at;
                const time = node('time', dateText(received), 'small text-muted d-block mb-2');
                if (received) time.setAttribute('datetime', String(received));
                article.appendChild(time);
                if (typeof record.link === 'string') {
                    try {
                        const link = new URL(record.link, window.location.origin);
                        if (link.origin === window.location.origin && link.pathname.startsWith('/multishop/')) {
                            const anchor = node('a', 'Open related details', 'btn btn-sm btn-outline-primary mr-2 mb-1');
                            anchor.href = link.pathname + link.search + link.hash;
                            article.appendChild(anchor);
                        }
                    } catch (_) { /* An invalid stored destination is not rendered as a link. */ }
                }
                const read = node('button', record.read_at ? 'Read' : 'Mark as read', 'btn btn-sm btn-outline-secondary mr-2 mb-1');
                read.type = 'button'; read.disabled = Boolean(record.read_at); read.setAttribute('data-notification-read', String(record.id));
                article.appendChild(read);
                const remove = node('button', 'Delete', 'btn btn-sm btn-outline-danger mb-1');
                remove.type = 'button'; remove.setAttribute('data-notification-delete', String(record.id));
                article.appendChild(remove);
                notificationList.appendChild(article);
            });
        } catch (_) {
            if (!activeUser || activeUser.id !== userId) return;
            notificationStatus.textContent = 'Notifications could not be loaded. Refresh and try again.';
            notificationList.replaceChildren();
            if (notificationDeleteAll) notificationDeleteAll.disabled = true;
        }
    }

    function appendLabelValue(parent, label, value) {
        const p = node('p', null, 'mb-1');
        p.appendChild(node('strong', label + ': '));
        p.appendChild(document.createTextNode(value === null || value === undefined || value === '' ? '—' : String(value)));
        parent.appendChild(p);
    }

    function selectSection(name) {
        const selected = sectionNames.indexOf(name) >= 0 ? name : 'personal';
        document.querySelectorAll('[data-account-navigation] [data-account-section]').forEach(function (button) {
            const active = button.getAttribute('data-account-section') === selected;
            button.classList.toggle('active', active);
            button.setAttribute('aria-selected', String(active));
        });
        document.querySelectorAll('[data-account-panel]').forEach(function (panel) {
            panel.hidden = panel.getAttribute('data-account-panel') !== selected;
        });
        setAccountMenuOpen(false);
        if (selected === 'notifications') loadAccountNotifications();
    }

    if (notificationShortcut) notificationShortcut.addEventListener('click', function () {
        if (activeUser) selectSection('notifications');
    });

    document.querySelectorAll('[data-account-section]').forEach(function (button) {
        button.addEventListener('click', function () {
            selectSection(button.getAttribute('data-account-section'));
        });
    });

    function clearOrderViews() {
        orderOffset = 0;
        ordersLoading = false;
        if (orderRegion) orderRegion.replaceChildren();
        if (orderDetail) { orderDetail.replaceChildren(); orderDetail.hidden = true; }
        if (orderMore) orderMore.hidden = true;
    }

    function updateOrderLink(orderId) {
        if (!window.history || typeof window.history.replaceState !== 'function' || !window.location || !window.location.href) return;
        try {
            const url = new URL(window.location.href);
            if (orderId) url.searchParams.set('order', orderId);
            else url.searchParams.delete('order');
            window.history.replaceState({}, document.title || '', url.toString());
        } catch (_) { /* Keep the current page if URL state cannot be updated. */ }
    }

    function imageUrl(value) {
        if (typeof value !== 'string' || !value.trim()) return '';
        try {
            const url = new URL(value, window.location.href);
            if (url.protocol !== 'https:' && url.origin !== window.location.origin) return '';
            if (url.protocol === 'http:' && url.origin !== window.location.origin) return '';
            return url.toString();
        } catch (_) { return ''; }
    }

    function renderOrderCard(order) {
        const card = node('article', null, 'kcbf-order-card kcbf-order-summary');
        const open = node('button', null, 'kcbf-order-open');
        open.type = 'button';
        open.setAttribute('data-order-open', String(order.id || ''));
        open.setAttribute('aria-expanded', 'false');
        open.appendChild(node('span', order.order_reference ? 'Order ' + order.order_reference : 'Order details', 'kcbf-order-reference'));
        open.appendChild(node('span', humanizeStatus(order.order_status), 'kcbf-order-summary-status'));
        open.addEventListener('click', function () { openOrder(order.id, activeUser, loadVersion); });
        card.appendChild(open);
        appendLabelValue(card, 'Order status', humanizeStatus(order.order_status));
        appendLabelValue(card, 'Payment status', humanizeStatus(order.payment_status));
        appendLabelValue(card, 'Total', money(order.total_kes, order.currency_code || 'KES'));
        appendLabelValue(card, 'Placed', dateText(order.created_at));
        const items = Array.isArray(order.order_items) ? order.order_items : [];
        card.appendChild(node('p', items.length + ' product' + (items.length === 1 ? '' : 's'), 'small text-muted mb-2'));
        if (items.length) {
            const preview = node('ul', null, 'kcbf-order-items small mb-3');
            items.slice(0, 3).forEach(function (item) {
                const quantity = Number(item.quantity);
                preview.appendChild(node('li', (Number.isFinite(quantity) ? quantity + ' × ' : '') + String(item.product_name || 'Item') + ' — ' + money(item.line_total_kes, order.currency_code || 'KES')));
            });
            if (items.length > 3) preview.appendChild(node('li', 'And ' + (items.length - 3) + ' more item' + (items.length - 3 === 1 ? '' : 's')));
            card.appendChild(preview);
        }
        const track = node('button', 'View order details & tracking', 'btn btn-outline-primary kcbf-order-track-button');
        track.type = 'button';
        track.setAttribute('data-order-open', String(order.id || ''));
        track.setAttribute('aria-expanded', 'false');
        track.addEventListener('click', function () { openOrder(order.id, activeUser, loadVersion); });
        card.appendChild(track);
        return card;
    }

    function renderAddress(address) {
        const preview = document.querySelector('[data-address-preview]');
        if (!preview) return;
        preview.replaceChildren();
        if (!address || typeof address !== 'object' || Array.isArray(address) || !address.address_line_1) {
            preview.appendChild(node('p', 'No saved delivery address yet.', 'text-muted mb-0'));
            return;
        }
        const rows = [
            ['Recipient', address.recipient_name], ['Address', address.address_line_1], ['Address line 2', address.address_line_2],
            ['Town / city', address.city], ['County', address.county], ['Postal code', address.postal_code],
            ['Delivery instructions', address.delivery_instructions], ['Country', 'Kenya']
        ];
        rows.forEach(function (row) { if (row[1]) appendLabelValue(preview, row[0], row[1]); });
    }

    function addressField(name) {
        return addressForm ? addressForm.querySelector('[data-address-field="' + name + '"]') : null;
    }

    function fillAddress(address) {
        const safe = address && typeof address === 'object' && !Array.isArray(address) ? address : {};
        ['recipient_name', 'address_line_1', 'address_line_2', 'city', 'county', 'postal_code', 'delivery_instructions'].forEach(function (name) {
            const field = addressField(name);
            if (field) field.value = safe[name] || '';
        });
        const country = addressField('country');
        if (country) country.value = 'KE';
        renderAddress(safe);
    }

    function makeTimeline(order) {
        const timeline = node('ol', null, 'kcbf-order-timeline');
        const placed = node('li', null, 'kcbf-order-timeline-event');
        placed.appendChild(node('strong', 'Order placed'));
        const placedTime = node('time', dateText(order.created_at), 'small text-muted');
        if (order.created_at) placedTime.setAttribute('datetime', String(order.created_at));
        placed.appendChild(placedTime);
        timeline.appendChild(placed);
        const history = Array.isArray(order.order_status_history) ? order.order_status_history.slice() : [];
        history.sort(function (a, b) { return new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime(); });
        history.forEach(function (entry) {
            const li = node('li', null, 'kcbf-order-timeline-event');
            const title = 'Status updated: ' + humanizeStatus(entry.new_status);
            li.appendChild(node('strong', title));
            if (entry.previous_status) li.appendChild(node('span', humanizeStatus(entry.previous_status) + ' → ' + humanizeStatus(entry.new_status), 'small'));
            const time = node('time', dateText(entry.created_at), 'small text-muted');
            if (entry.created_at) time.setAttribute('datetime', String(entry.created_at));
            li.appendChild(time);
            timeline.appendChild(li);
        });
        return timeline;
    }

    function renderOrderDetails(order) {
        if (!orderDetail) return;
        orderDetail.replaceChildren();
        orderDetail.hidden = false;
        const header = node('div', null, 'kcbf-order-detail-header');
        const title = order.order_reference ? 'Order ' + order.order_reference : 'Order details';
        header.appendChild(node('h3', title, 'h4 mb-2'));
        appendLabelValue(header, 'Current order status', humanizeStatus(order.order_status));
        appendLabelValue(header, 'Payment status', humanizeStatus(order.payment_status));
        appendLabelValue(header, 'Order date', dateText(order.created_at));
        const back = node('button', 'Back to my orders', 'btn btn-sm btn-outline-secondary mb-3');
        back.type = 'button';
        back.setAttribute('data-order-back', 'true');
        back.addEventListener('click', function () { orderDetail.hidden = true; updateOrderLink(''); });
        orderDetail.append(header, back);

        const progress = node('section', null, 'kcbf-order-detail-section');
        progress.appendChild(node('h4', 'Order progress', 'h5'));
        const history = Array.isArray(order.order_status_history) ? order.order_status_history : [];
        if (!history.length) progress.appendChild(node('p', 'No order-status changes have been recorded yet. Only the order placement is shown until an administrator or authorised system records a progress update.', 'small text-muted'));
        progress.appendChild(makeTimeline(order));
        orderDetail.appendChild(progress);

        const products = node('section', null, 'kcbf-order-detail-section');
        products.appendChild(node('h4', 'Products', 'h5'));
        const items = Array.isArray(order.order_items) ? order.order_items : [];
        if (!items.length) products.appendChild(node('p', 'No product line items are recorded for this order.', 'text-muted'));
        items.forEach(function (item) {
            const row = node('article', null, 'kcbf-tracking-product');
            const url = imageUrl(item.photo_url);
            if (url) {
                const image = node('img'); image.src = url; image.alt = String(item.product_name || 'Ordered product');
                image.loading = 'lazy'; image.decoding = 'async';
                row.appendChild(image);
            } else row.appendChild(node('span', 'Handmade item', 'kcbf-tracking-product-placeholder'));
            const copy = node('div', null, 'kcbf-tracking-product-copy');
            const productName = node('h5', item.product_name || 'Item', 'h6 mb-1');
            const slug = String(item.product_slug || '');
            if (/^[a-z0-9][a-z0-9-]{0,199}$/i.test(slug)) {
                const link = node('a', item.product_name || 'Item');
                link.href = '/multishop/detail.html?product=' + encodeURIComponent(slug);
                link.setAttribute('aria-label', 'View ' + String(item.product_name || 'product'));
                productName.replaceChildren(link);
            }
            copy.appendChild(productName);
            appendLabelValue(copy, 'Quantity', Number(item.quantity) || 0);
            appendLabelValue(copy, 'Unit price', money(item.unit_price_kes, order.currency_code || 'KES'));
            appendLabelValue(copy, 'Item subtotal', money(item.line_total_kes, order.currency_code || 'KES'));
            const options = item.selected_options && typeof item.selected_options === 'object' && !Array.isArray(item.selected_options) ? item.selected_options : {};
            const availability = String(options.availability_type || options.ordering_mode || '');
            if (availability === 'made_to_order' || availability === 'ready_made') appendLabelValue(copy, 'Availability at order time', availability === 'made_to_order' ? 'Made to order' : 'Ready-made');
            row.appendChild(copy);
            products.appendChild(row);
        });
        orderDetail.appendChild(products);

        const delivery = order.shipping_address && typeof order.shipping_address === 'object' && !Array.isArray(order.shipping_address) ? order.shipping_address : {};
        const deliverySection = node('section', null, 'kcbf-order-detail-section');
        deliverySection.appendChild(node('h4', 'Delivery information', 'h5'));
        [['Recipient', delivery.recipient_name], ['Address', delivery.address_line_1], ['Address line 2', delivery.address_line_2],
            ['Town / city', delivery.city], ['County', delivery.county], ['Postal code', delivery.postal_code],
            ['Delivery instructions', delivery.delivery_instructions], ['Country', delivery.country]].forEach(function (row) {
            if (row[1]) appendLabelValue(deliverySection, row[0], row[1]);
        });
        if (!Object.keys(delivery).length) deliverySection.appendChild(node('p', 'No delivery address is recorded on this order.', 'text-muted'));
        orderDetail.appendChild(deliverySection);

        const totals = node('section', null, 'kcbf-order-detail-section kcbf-order-totals');
        totals.appendChild(node('h4', 'Order total', 'h5'));
        appendLabelValue(totals, 'Product subtotal', money(order.subtotal_kes, order.currency_code || 'KES'));
        appendLabelValue(totals, 'Delivery fee', money(order.delivery_fee_kes, order.currency_code || 'KES'));
        appendLabelValue(totals, 'Final total', money(order.total_kes, order.currency_code || 'KES'));
        orderDetail.appendChild(totals);

        const payments = Array.isArray(order.payment_transactions) ? order.payment_transactions : [];
        const paymentSection = node('section', null, 'kcbf-order-detail-section');
        paymentSection.appendChild(node('h4', 'Payment information', 'h5'));
        if (!payments.length) paymentSection.appendChild(node('p', 'No payment transaction is recorded for this order.', 'text-muted'));
        payments.forEach(function (payment) {
            const block = node('div', null, 'kcbf-payment-event');
            appendLabelValue(block, 'Method', payment.provider || 'Payment provider');
            appendLabelValue(block, 'Status', humanizeStatus(payment.status));
            appendLabelValue(block, 'Amount', money(payment.amount_kes, order.currency_code || 'KES'));
            if (payment.provider_reference) appendLabelValue(block, 'Provider reference', payment.provider_reference);
            if (payment.provider_transaction_id) appendLabelValue(block, 'Provider transaction', payment.provider_transaction_id);
            if (payment.mpesa_receipt) appendLabelValue(block, 'M-Pesa receipt', payment.mpesa_receipt);
            appendLabelValue(block, 'Last recorded', dateText(payment.updated_at || payment.created_at));
            paymentSection.appendChild(block);
        });
        orderDetail.appendChild(paymentSection);
    }

    async function openOrder(identifier, user, version) {
        if (!supabase || !user || !identifier || !orderDetail || orderButtonsEnabled === false) return;
        orderButtonsEnabled = false;
        selectSection('orders');
        orderDetail.hidden = false;
        orderDetail.replaceChildren(node('p', 'Loading this order…', 'text-muted'));
        try {
            const isId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(identifier));
            let query = supabase.from('orders').select(ORDER_COLUMNS).eq('user_id', user.id);
            query = query.eq(isId ? 'id' : 'order_reference', String(identifier).slice(0, 200));
            const result = await query.maybeSingle();
            if (version !== loadVersion || !activeUser || activeUser.id !== user.id) return;
            if (result.error) throw result.error;
            if (!result.data) {
                orderDetail.replaceChildren(node('p', 'That order could not be found in your account.', 'text-danger'));
                return;
            }
            renderOrderDetails(result.data);
            updateOrderLink(result.data.id);
        } catch (_) {
            if (version === loadVersion) orderDetail.replaceChildren(node('p', 'Order details could not be loaded. Please refresh and try again.', 'text-danger'));
        } finally {
            orderButtonsEnabled = true;
        }
    }

    async function loadOrders(user, version, append) {
        if (!orderRegion || !supabase || !user || ordersLoading) return;
        ordersLoading = true;
        if (!append) {
            orderOffset = 0;
            clearOrderViews();
            orderRegion.appendChild(node('p', 'Loading your orders…', 'text-muted mb-0'));
        } else if (orderMore) {
            orderMore.disabled = true;
            orderMore.textContent = 'Loading…';
        }
        try {
            const result = await supabase.from('orders')
                .select(ORDER_COLUMNS)
                .eq('user_id', user.id)
                .order('created_at', { ascending: false })
                .range(orderOffset, orderOffset + PAGE_SIZE - 1);
            if (result.error) throw result.error;
            if (version !== loadVersion || !activeUser || activeUser.id !== user.id) return;
            const orders = Array.isArray(result.data) ? result.data : [];
            if (!append) orderRegion.replaceChildren();
            if (!orders.length && !append) orderRegion.appendChild(node('p', 'No orders have been placed from this account yet.', 'text-muted mb-0'));
            orders.forEach(function (order) { orderRegion.appendChild(renderOrderCard(order)); });
            orderOffset += orders.length;
            if (orderMore) {
                orderMore.hidden = orders.length < PAGE_SIZE;
                orderMore.disabled = false;
                orderMore.textContent = 'Load older orders';
            }
            const params = new URLSearchParams(window.location.search || '');
            const requestedOrder = params.get('order');
            if (requestedOrder && !append) await openOrder(requestedOrder, user, version);
            const requestedSection = params.get('section');
            if (requestedSection && sectionNames.includes(requestedSection)) selectSection(requestedSection);
        } catch (error) {
            if (version === loadVersion) {
                if (!append) orderRegion.replaceChildren();
                orderRegion.appendChild(node('p', 'Could not load your orders. Please refresh and try again.', 'text-danger mb-0'));
            }
        } finally {
            ordersLoading = false;
            if (orderMore && orderMore.textContent === 'Loading…') { orderMore.disabled = false; orderMore.textContent = 'Load older orders'; }
        }
    }

    if (orderMore) orderMore.addEventListener('click', function () {
        if (activeUser) loadOrders(activeUser, loadVersion, true);
    });

    if (notificationList) notificationList.addEventListener('click', async function (event) {
        const button = event.target && event.target.closest ? event.target.closest('[data-notification-read], [data-notification-delete]') : null;
        if (!button || !activeUser || !supabase) return;
        const id = button.getAttribute('data-notification-read') || button.getAttribute('data-notification-delete') || '';
        if (!/^[0-9a-f-]{36}$/i.test(id)) return;
        button.disabled = true;
        try {
            const result = button.hasAttribute('data-notification-read')
                ? await supabase.from('user_notifications').update({ read_at: new Date().toISOString() })
                    .eq('id', id).eq('recipient_user_id', activeUser.id).is('deleted_at', null)
                : await supabase.rpc('soft_delete_user_notifications', { p_notification_id: id });
            if (result.error) throw result.error;
            await loadAccountNotifications();
        } catch (_) {
            notificationStatus.textContent = 'That notification could not be updated. Refresh and try again.';
            button.disabled = false;
        }
    });

    if (notificationDeleteAll) notificationDeleteAll.addEventListener('click', async function () {
        if (!activeUser || !supabase || notificationDeleteAll.disabled) return;
        notificationDeleteAll.disabled = true;
        try {
            const result = await supabase.rpc('soft_delete_user_notifications', { p_notification_id: null });
            if (result.error) throw result.error;
            await loadAccountNotifications();
        } catch (_) {
            notificationStatus.textContent = 'Your notifications could not be deleted. Refresh and try again.';
            notificationDeleteAll.disabled = false;
        }
    });
    document.querySelector('[data-account-notifications-refresh]')?.addEventListener('click', loadAccountNotifications);

    async function loadUserData(user) {
        const version = ++loadVersion;
        activeUser = user || null;
        if (notificationShortcut) notificationShortcut.hidden = !activeUser;
        orderButtonsEnabled = true;
        if (!activeUser) {
            if (nameInput) nameInput.value = '';
            if (telephoneInput) telephoneInput.value = '';
            if (currentEmailInput) currentEmailInput.value = '';
            fillAddress(null);
            status(profileStatus, 'Sign in to view and update your account details.', 'info');
            status(addressStatus, 'Sign in to manage your saved delivery address.', 'info');
            status(passwordStatus, 'Sign in to change your password.', 'info');
            if (orderRegion) orderRegion.replaceChildren(node('p', 'Sign in to view your order history.', 'text-muted mb-0'));
            if (orderDetail) { orderDetail.replaceChildren(); orderDetail.hidden = true; }
            if (orderMore) orderMore.hidden = true;
            if (notificationList) notificationList.replaceChildren();
            if (notificationStatus) notificationStatus.textContent = 'Sign in to view notifications for your account.';
            setNotificationCount(0);
            if (notificationDeleteAll) notificationDeleteAll.disabled = true;
            return;
        }
        if (currentEmailInput) currentEmailInput.value = activeUser.email || '';
        status(profileStatus, 'Loading your saved details…', 'info');
        try {
            const profileResult = await supabase.from('customer_profiles')
                .select('full_name,telephone,checkout_shipping_address')
                .eq('user_id', activeUser.id)
                .maybeSingle();
            if (profileResult.error) throw profileResult.error;
            if (version !== loadVersion) return;
            const profile = profileResult.data || {};
            if (nameInput) nameInput.value = profile.full_name || (activeUser.user_metadata && activeUser.user_metadata.full_name) || '';
            if (telephoneInput) telephoneInput.value = profile.telephone || '';
            fillAddress(profile.checkout_shipping_address || null);
            status(profileStatus, 'Your details are ready.', 'success');
            status(addressStatus, profile.checkout_shipping_address ? 'Your saved delivery address is ready to edit.' : 'Add a delivery address to reuse it at checkout.', 'info');
            const params = new URLSearchParams(window.location.search || '');
            selectSection(sectionNames.includes(params.get('section')) ? params.get('section') : params.has('order') ? 'orders' : 'personal');
            await loadOrders(activeUser, version, false);
            await loadAccountNotifications();
        } catch (error) {
            if (version !== loadVersion) return;
            status(profileStatus, 'Could not load your saved details: ' + errorText(error), 'error');
            if (orderRegion) orderRegion.replaceChildren(node('p', 'Could not load your order history. Please refresh and try again.', 'text-danger mb-0'));
        }
    }

    async function initialize(client) {
        supabase = client;
        if (!supabase) {
            status(profileStatus, 'Account services are not connected. Your details were not loaded or saved.', 'error');
            if (orderRegion) orderRegion.replaceChildren(node('p', 'Order history is not available because account services are not connected.', 'text-danger mb-0'));
            return;
        }
        try {
            const result = await supabase.auth.getSession();
            if (result.error) throw result.error;
            const session = result.data && result.data.session;
            await loadUserData(session && session.user);
            if (supabase.auth.onAuthStateChange) supabase.auth.onAuthStateChange(function (event, nextSession) {
                if (event === 'SIGNED_IN' || event === 'SIGNED_OUT' || event === 'TOKEN_REFRESHED' || event === 'USER_UPDATED') {
                    if (event === 'SIGNED_OUT') setAccountMenuOpen(false);
                    window.setTimeout(function () { loadUserData(nextSession && nextSession.user); }, 0);
                }
            });
            window.setInterval(function () {
                if (activeUser && document.visibilityState === 'visible') loadAccountNotifications();
            }, 45000);
        } catch (error) {
            status(profileStatus, 'Could not load your saved details: ' + errorText(error), 'error');
            if (orderRegion) orderRegion.replaceChildren(node('p', 'Could not load your order history. Please refresh and try again.', 'text-danger mb-0'));
        }
    }

    if (profileForm) profileForm.addEventListener('submit', async function (event) {
        event.preventDefault();
        if (!activeUser || !supabase) { status(profileStatus, 'Sign in before saving your details.', 'error'); return; }
        if (!profileForm.reportValidity()) return;
        const fullName = String(nameInput && nameInput.value || '').trim();
        const telephone = String(telephoneInput && telephoneInput.value || '').trim();
        if (!fullName || fullName.length > 160 || telephone.length > 40) {
            status(profileStatus, 'Enter your name (up to 160 characters) and a telephone number (up to 40 characters).', 'error');
            if (nameInput) nameInput.focus();
            return;
        }
        busy(profileForm, true);
        status(profileStatus, 'Saving your details…', 'info');
        try {
            const result = await supabase.from('customer_profiles').upsert({ user_id: activeUser.id, full_name: fullName, telephone: telephone }, { onConflict: 'user_id' });
            if (result.error) throw result.error;
            status(profileStatus, 'Your details were saved.', 'success');
        } catch (error) { status(profileStatus, 'Could not save your details: ' + errorText(error), 'error'); }
        finally { busy(profileForm, false); }
    });

    if (emailForm) emailForm.addEventListener('submit', async function (event) {
        event.preventDefault();
        if (!activeUser || !supabase) { status(emailStatus, 'Sign in before requesting an email change.', 'error'); return; }
        if (!emailForm.reportValidity()) return;
        const email = String(new FormData(emailForm).get('email') || '').trim();
        if (!email || email.length > 320) return;
        busy(emailForm, true);
        status(emailStatus, 'Requesting email change…', 'info');
        try {
            const result = await supabase.auth.updateUser({ email: email });
            if (result.error) throw result.error;
            status(emailStatus, 'Email-change request submitted. Check the new address for Supabase Auth’s verification link; the current sign-in email remains active until verification.', 'success');
        } catch (error) { status(emailStatus, 'Could not request the email change: ' + errorText(error), 'error'); }
        finally { busy(emailForm, false); }
    });

    if (addressForm) addressForm.addEventListener('submit', async function (event) {
        event.preventDefault();
        if (!activeUser || !supabase) { status(addressStatus, 'Sign in before saving a delivery address.', 'error'); return; }
        if (!addressForm.reportValidity()) return;
        const read = function (name) { const field = addressField(name); return String(field && field.value || '').trim(); };
        const address = {
            country: 'KE', address_line_1: read('address_line_1'), address_line_2: read('address_line_2'),
            city: read('city'), county: read('county'), postal_code: read('postal_code'),
            delivery_instructions: read('delivery_instructions'), recipient_name: read('recipient_name')
        };
        if (!address.address_line_1 || !address.city || !address.county || address.address_line_1.length > 160 || address.city.length > 160 || address.county.length > 160 || address.address_line_2.length > 160 || address.postal_code.length > 24 || address.delivery_instructions.length > 500 || address.recipient_name.length > 160) {
            status(addressStatus, 'Complete the required Kenya delivery address and keep each field within its stated limit.', 'error');
            return;
        }
        Object.keys(address).forEach(function (key) { if (!address[key]) delete address[key]; });
        address.country = 'KE';
        busy(addressForm, true);
        status(addressStatus, 'Saving your address to your account…', 'info');
        try {
            const profileName = String(nameInput && nameInput.value || (activeUser.user_metadata && activeUser.user_metadata.full_name) || '').trim();
            const telephone = String(telephoneInput && telephoneInput.value || '').trim();
            const profileUpdate = { user_id: activeUser.id, checkout_shipping_address: address };
            if (profileName) profileUpdate.full_name = profileName;
            if (telephone) profileUpdate.telephone = telephone;
            const result = await supabase.from('customer_profiles').upsert(profileUpdate, { onConflict: 'user_id' });
            if (result.error) throw result.error;
            fillAddress(address);
            status(addressStatus, 'Your address was saved securely to your account and is available at checkout.', 'success');
        } catch (error) { status(addressStatus, 'Could not save your address: ' + errorText(error), 'error'); }
        finally { busy(addressForm, false); }
    });

    if (passwordForm) passwordForm.addEventListener('submit', async function (event) {
        event.preventDefault();
        if (!activeUser || !supabase) { status(passwordStatus, 'Sign in before changing your password.', 'error'); return; }
        if (!passwordForm.reportValidity()) return;
        const password = String(passwordForm.querySelector('[data-password-new]')?.value || '');
        const confirm = String(passwordForm.querySelector('[data-password-confirm]')?.value || '');
        if (password.length < 10) { status(passwordStatus, 'Use at least 10 characters for your new password.', 'error'); return; }
        if (password !== confirm) { status(passwordStatus, 'The passwords do not match.', 'error'); return; }
        busy(passwordForm, true);
        status(passwordStatus, 'Updating your password securely…', 'info');
        try {
            const result = await supabase.auth.updateUser({ password: password });
            if (result.error) throw result.error;
            passwordForm.reset();
            status(passwordStatus, 'Your password was updated. The store never stores or displays a readable copy.', 'success');
        } catch (error) { status(passwordStatus, 'Could not update your password: ' + errorText(error), 'error'); }
        finally { busy(passwordForm, false); }
    });

    if (api.backendReady && typeof api.backendReady.then === 'function') {
        api.backendReady.then(initialize).catch(function () {
            status(profileStatus, 'Account services could not be initialized. Please refresh and try again.', 'error');
            if (orderRegion) orderRegion.replaceChildren(node('p', 'Order history could not be initialized. Please refresh and try again.', 'text-danger mb-0'));
        });
    } else initialize(null);
}(window, document));
