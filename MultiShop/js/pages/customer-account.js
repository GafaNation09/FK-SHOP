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
    const dashboardName = document.querySelector('[data-account-name]');
    const dashboardOrders = document.querySelector('[data-account-metric="orders"]');
    const dashboardUnpaid = document.querySelector('[data-account-metric="unpaid"]');
    const dashboardNotifications = document.querySelector('[data-account-metric="notifications"]');
    const dashboardAddress = document.querySelector('[data-account-metric="address"]');
    const mobileName = document.querySelector('[data-account-mobile-name]');
    const mobileEmail = document.querySelector('[data-account-mobile-email]');
    const mobilePhone = document.querySelector('[data-account-mobile-phone]');
    const mobileAvatar = document.querySelector('[data-account-avatar]');
    const referenceName = document.querySelector('[data-account-reference-name]');
    const referenceNameSecondary = document.querySelector('[data-account-reference-name-secondary]');
    const referenceEmail = document.querySelector('[data-account-reference-email]');
    const referencePhone = document.querySelector('[data-account-reference-phone]');
    const referencePhoneRow = document.querySelector('[data-account-reference-phone-row]');
    const referencePhoneRowTwo = document.querySelector('[data-account-reference-phone-row-two]');
    const referenceEmailRow = document.querySelector('[data-account-reference-email-row]');
    const referenceInitials = document.querySelector('[data-account-reference-initials]');
    const referenceAddress = document.querySelector('[data-reference-address]');
    const referenceOrders = document.querySelector('[data-reference-orders]');
    const referenceOrdersCount = document.querySelector('[data-reference-orders-count]');
    const referenceShell = document.querySelector('.kcbf-reference-shell');
    const profileCard = document.querySelector('#profile[data-auth-session]');
    const referenceSettings = document.querySelector('[data-reference-settings]');
    const referenceDashboard = document.querySelector('[data-reference-dashboard]');
    const referenceDashboardLink = document.querySelector('[data-reference-dashboard-link]');
    const referenceOrderRows = document.querySelector('[data-reference-order-rows]');
    const recommendationMount = document.querySelector('[data-account-recommendations]');
    const mobileUnpaid = document.querySelector('[data-mobile-unpaid]');
    const mobileUnpaidMessage = document.querySelector('[data-mobile-unpaid-message]');
    const mobileUnpaidActions = document.querySelector('[data-mobile-unpaid-actions]');
    const PAGE_SIZE = 25;
    const ORDER_COLUMNS = 'id,order_reference,order_status,payment_status,currency_code,subtotal_kes,delivery_fee_kes,total_kes,customer_name,customer_email,customer_telephone,shipping_address,created_at,order_items(id,product_id,product_name,product_slug,photo_url,quantity,unit_price_kes,line_total_kes,selected_options),payment_transactions(id,status,amount_kes,provider,provider_reference,provider_transaction_id,mpesa_receipt,created_at,updated_at),order_status_history(id,previous_status,new_status,created_at)';
    const sectionNames = ['personal', 'orders', 'address', 'payment', 'password', 'notifications'];
    let supabase = null;
    let activeUser = null;
    let loadVersion = 0;
    let orderOffset = 0;
    let ordersLoading = false;
    let orderButtonsEnabled = true;
    let latestOrders = [];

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

    function setDashboardMetric(target, value) {
        if (target) target.textContent = value === null || value === undefined ? '—' : String(value);
    }

    function setNotificationCount(count) {
        if (!notificationCounts || !notificationCounts.length) return;
        const unread = Number.isSafeInteger(Number(count)) ? Math.max(0, Number(count)) : 0;
        notificationCounts.forEach(function (badge) {
            badge.textContent = unread > 99 ? '99+' : String(unread);
            badge.hidden = unread === 0;
            badge.setAttribute('aria-label', unread + ' unread notification' + (unread === 1 ? '' : 's'));
        });
        setDashboardMetric(dashboardNotifications, unread);
    }

    async function loadAccountNotifications() {
        if (!notificationList || !notificationStatus) return;
        if (!supabase || !activeUser) {
            notificationList.replaceChildren();
            notificationStatus.textContent = 'Sign in to view notifications for your account.';
            setNotificationCount(0);
            setDashboardMetric(dashboardOrders, null);
            setDashboardMetric(dashboardUnpaid, null);
            setDashboardMetric(dashboardNotifications, 0);
            if (dashboardName) dashboardName.textContent = '';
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
        const settings = String(name || '').toLowerCase() === 'settings';
        const selected = sectionNames.indexOf(name) >= 0 ? name : 'personal';
        document.querySelectorAll('[data-account-navigation] [data-account-section]').forEach(function (button) {
            const active = !settings && button.getAttribute('data-account-section') === selected;
            button.classList.toggle('active', active);
            button.setAttribute('aria-selected', String(active));
        });
        document.querySelectorAll('[data-account-panel]').forEach(function (panel) {
            panel.hidden = settings || panel.getAttribute('data-account-panel') !== selected;
        });
        if (referenceSettings) referenceSettings.hidden = !settings;
        if (referenceDashboard) referenceDashboard.hidden = settings;
        if (referenceShell) referenceShell.hidden = !settings && sectionNames.indexOf(name) >= 0;
        if (profileCard) profileCard.hidden = settings || sectionNames.indexOf(name) < 0;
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

    function paidReceiptTransaction(order) {
        if (!order || String(order.payment_status || '').toLowerCase() !== 'paid') return null;
        const payments = Array.isArray(order.payment_transactions) ? order.payment_transactions : [];
        return payments.find(function (payment) {
            return payment && String(payment.status || '').toLowerCase() === 'paid' &&
                Boolean(String(payment.provider_transaction_id || '').trim() || String(payment.mpesa_receipt || '').trim());
        }) || null;
    }

    function latestPayment(order) {
        const payments = Array.isArray(order && order.payment_transactions) ? order.payment_transactions.slice() : [];
        payments.sort(function (a, b) { return new Date(b && (b.created_at || b.updated_at) || 0).getTime() - new Date(a && (a.created_at || a.updated_at) || 0).getTime(); });
        return payments[0] || null;
    }

    function retryEligible(order) {
        const orderPayment = String(order && order.payment_status || '').toLowerCase();
        const attemptStatus = String(latestPayment(order) && latestPayment(order).status || '').toLowerCase();
        return Boolean(order && order.id && ['failed', 'cancelled'].includes(orderPayment) &&
            ['failed', 'cancelled'].includes(attemptStatus) &&
            !['cancelled', 'revoked', 'delivered'].includes(String(order.order_status || '').toLowerCase()));
    }

    function retryIdempotencyKey() {
        if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
        if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
            const bytes = new Uint8Array(16); window.crypto.getRandomValues(bytes);
            bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
            return Array.from(bytes).map(function (byte, index) { return ([4, 6, 8, 10].includes(index) ? '-' : '') + byte.toString(16).padStart(2, '0'); }).join('');
        }
        return String(Date.now()) + '-retry';
    }

    async function invokeRetry(order) {
        if (!supabase || !supabase.functions || !retryEligible(order)) throw new Error('This order is not eligible for payment retry.');
        const address = order.shipping_address && typeof order.shipping_address === 'object' && !Array.isArray(order.shipping_address) ? order.shipping_address : null;
        const items = Array.isArray(order.order_items) ? order.order_items.map(function (item) {
            const payload = { product_id: item.product_id, quantity: Number(item.quantity) };
            if (item.selected_options && typeof item.selected_options === 'object' && !Array.isArray(item.selected_options)) payload.selected_options = item.selected_options;
            return payload;
        }).filter(function (item) { return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(item.product_id || '')) && Number.isInteger(item.quantity) && item.quantity > 0; }) : [];
        if (!address || !order.customer_name || !order.customer_email || !order.customer_telephone || !items.length) throw new Error('The saved order details are incomplete. Please contact the store for help with this payment.');
        const result = await supabase.functions.invoke('paystack-checkout', { body: {
            action: 'retry', order_id: order.id, idempotency_key: retryIdempotencyKey(),
            phone: order.customer_telephone, customer_name: order.customer_name, customer_email: order.customer_email,
            shipping_address: address, items: items
        }});
        if (!result || result.error) {
            const context = result && result.error && result.error.context;
            if (context && typeof context.json === 'function') { const payload = await context.json().catch(function () { return null; }); if (payload && payload.error) throw new Error(payload.error); }
            throw new Error('Payment retry could not be started. No new payment attempt was confirmed.');
        }
        return result.data || {};
    }

    async function retryOrder(order, button, retryStatus) {
        if (!retryEligible(order) || !button || button.disabled) return;
        button.disabled = true; button.setAttribute('aria-busy', 'true');
        status(retryStatus, 'Submitting a new payment attempt…', 'muted');
        try {
            const response = await invokeRetry(order);
            status(retryStatus, response.message || 'Payment retry accepted. The new payment attempt is pending confirmation.', 'success');
            await openOrder(order.id, activeUser, loadVersion);
            if (orderDetail) orderDetail.appendChild(node('p', response.message || 'Payment retry accepted. The new payment attempt is pending confirmation. Check this order again for the provider result.', 'small text-success mt-3'));
        } catch (error) {
            status(retryStatus, errorText(error), 'error');
            button.disabled = false; button.removeAttribute('aria-busy');
        }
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
        const paidPayment = paidReceiptTransaction(order);
        if (paidPayment) {
            const receipt = node('a', 'View verified receipt', 'btn btn-sm btn-primary mb-3 ml-2');
            receipt.href = 'receipt.html?order=' + encodeURIComponent(String(order.id || order.order_reference || ''));
            receipt.setAttribute('rel', 'nofollow');
            header.appendChild(receipt);
        }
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
        if (retryEligible(order)) {
            const retryButton = node('button', 'Retry payment', 'btn btn-primary mt-2');
            retryButton.type = 'button';
            retryButton.setAttribute('data-order-retry', String(order.id));
            const retryStatus = node('p', 'The previous payment attempt failed or was cancelled. This reuses the existing order and does not create another order.', 'small text-muted mt-2 mb-0');
            retryStatus.setAttribute('role', 'status'); retryStatus.setAttribute('aria-live', 'polite');
            retryButton.addEventListener('click', function () { retryOrder(order, retryButton, retryStatus); });
            paymentSection.append(retryButton, retryStatus);
        }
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

    function renderReferenceOrderRows(orders) {
        if (!referenceOrderRows) return;
        referenceOrderRows.replaceChildren();
        if (!orders.length) {
            const empty = document.createElement('tr');
            const cell = document.createElement('td'); cell.colSpan = 6; cell.textContent = 'No orders have been placed from this account yet.'; empty.appendChild(cell); referenceOrderRows.appendChild(empty); return;
        }
        orders.slice(0, 5).forEach(function (order) {
            const row = document.createElement('tr');
            const itemNames = Array.isArray(order.order_items) && order.order_items.length ? order.order_items.map(function (item) { return item.product_name || 'Item'; }).join(', ') : 'Order items';
            const status = String(order.payment_status || order.order_status || 'pending').toLowerCase();
            const values = [order.order_reference || order.id, dateText(order.created_at), money(order.total_kes, order.currency_code || 'KES'), humanizeStatus(order.payment_status || 'Pending'), humanizeStatus(order.order_status || 'Processing')];
            values.forEach(function (value, index) { const cell = document.createElement('td'); cell.textContent = index === 0 ? String(value) : value; if (index === 3) { const badge = document.createElement('span'); badge.className = 'ref-status' + (status.includes('pending') || status.includes('failed') || status.includes('cancel') ? ' pending' : ''); badge.textContent = String(value); cell.replaceChildren(badge); } row.appendChild(cell); });
            const action = document.createElement('td'); const button = document.createElement('button'); button.type = 'button'; button.className = 'ref-action'; button.textContent = 'View Details'; button.addEventListener('click', function () { openOrder(order.id, activeUser, loadVersion); }); action.appendChild(button); row.appendChild(action); referenceOrderRows.appendChild(row);
            row.title = itemNames;
        });
        if (referenceOrdersCount) referenceOrdersCount.textContent = '(' + orders.length + ')';
    }

    function renderRecommendations() {
        if (!recommendationMount) return;
        const data = api.data || {};
        const products = Array.isArray(data.products) ? data.products.filter(function (product) {
            if (!product || String(product.status || '').toLowerCase() !== 'published') return false;
            if (typeof api.isPublished === 'function' && !api.isPublished(product)) return false;
            return true;
        }).slice(0, 4) : [];
        recommendationMount.replaceChildren();
        if (!products.length) {
            recommendationMount.appendChild(node('p', api.dataError ? 'Recommendations are unavailable right now. Please visit the shop to browse published products.' : 'No published products are available right now.', 'kcbf-recommendations-state'));
            return;
        }
        products.forEach(function (product) {
            const card = node('a', null, 'kcbf-live-product-card');
            card.href = typeof api.productUrl === 'function' ? api.productUrl(product) : 'shop.html';
            card.setAttribute('aria-label', 'View ' + String(product.name || 'product'));
            const images = Array.isArray(product.images) ? product.images : [];
            const image = images.find(function (item) { return item && (item.isMain || item.is_main); }) || images[0];
            const imageUrl = typeof api.safeImageUrl === 'function' ? api.safeImageUrl(image && (image.url || image.image_url) || image || '') : '';
            if (imageUrl) { const img = node('img'); img.src = imageUrl; img.alt = String(product.name || 'Published product'); img.loading = 'lazy'; img.decoding = 'async'; card.appendChild(img); }
            card.appendChild(node('strong', product.name || 'Published product'));
            card.appendChild(node('span', typeof api.formatKes === 'function' ? api.formatKes(product.priceKes) : money(product.priceKes, 'KES')));
            if (api.commerce && typeof api.commerce.canAddToCart === 'function' && api.commerce.canAddToCart(product)) {
                const add = node('button', 'Add to Cart', 'kcbf-live-product-add'); add.type = 'button'; add.setAttribute('data-commerce-action', 'cart'); add.setAttribute('data-product-id', String(product.id || product.slug || '')); add.addEventListener('click', function (event) { event.preventDefault(); event.stopPropagation(); }); card.appendChild(add);
            } else card.appendChild(node('small', 'View product details', 'kcbf-live-product-add kcbf-live-product-add--disabled'));
            recommendationMount.appendChild(card);
        });
    }

    function renderMobileUnpaid(orders) {
        if (!mobileUnpaid) return;
        const order = (orders || []).find(function (item) { return item && !['paid','succeeded','completed'].includes(String(item.payment_status || '').toLowerCase()) && !['cancelled','revoked','delivered'].includes(String(item.order_status || '').toLowerCase()); });
        mobileUnpaid.hidden = !order;
        if (!order) return;
        const payment = latestPayment(order);
        const paymentStatus = String(order.payment_status || '').toLowerCase();
        const pending = ['pending','processing','requires_action','initiated'].includes(paymentStatus) || ['pending','processing','requires_action','initiated'].includes(String(payment && payment.status || '').toLowerCase());
        mobileUnpaidMessage.textContent = pending ? 'This order is awaiting M-Pesa confirmation. We will not start another charge while the current attempt is pending.' : retryEligible(order) ? 'The previous payment failed or was cancelled. Open the order to retry securely without creating another order.' : 'This order is not currently payable. Open the order for the latest payment and order status.';
        mobileUnpaidActions.replaceChildren();
        const details = node('button', pending ? 'View payment status' : retryEligible(order) ? 'View details & retry' : 'View order details', ''); details.type='button'; details.addEventListener('click', function(){ openOrder(order.id, activeUser, loadVersion); }); mobileUnpaidActions.appendChild(details);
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
            if (!append) { latestOrders = orders; renderReferenceOrderRows(orders); renderMobileUnpaid(orders); }
            if (!append) {
                setDashboardMetric(dashboardOrders, orders.length);
                setDashboardMetric(dashboardUnpaid, orders.filter(function (order) { return !['paid', 'succeeded', 'completed'].includes(String(order.payment_status || '').toLowerCase()); }).length);
                if (referenceOrders) referenceOrders.textContent = String(orders.length);
                const spent = orders.filter(function (order) { return ['paid', 'succeeded', 'completed'].includes(String(order.payment_status || '').toLowerCase()); }).reduce(function (sum, order) { return sum + Number(order.total_kes || 0); }, 0);
                const spentNode = document.querySelector('[data-reference-spent]'); if (spentNode) spentNode.textContent = money(spent, 'KES');
            } else if (dashboardOrders) {
                setDashboardMetric(dashboardOrders, Number(dashboardOrders.textContent) + orders.length);
            }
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
            latestOrders = [];
            if (mobileUnpaid) mobileUnpaid.hidden = true;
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
            const fullName = profile.full_name || (activeUser.user_metadata && activeUser.user_metadata.full_name) || '';
            if (nameInput) nameInput.value = fullName;
            if (dashboardName) dashboardName.textContent = fullName ? ' ' + fullName.split(/\s+/)[0] : '';
            if (telephoneInput) telephoneInput.value = profile.telephone || '';
            if (mobileName) mobileName.textContent = fullName || 'Knit&Crochet customer';
            if (mobileEmail) mobileEmail.textContent = activeUser.email || '';
            if (mobilePhone) mobilePhone.textContent = profile.telephone || 'M-Pesa number not added';
            if (mobileAvatar) mobileAvatar.textContent = (fullName || activeUser.email || 'K').trim().charAt(0).toUpperCase();
            const displayName = fullName || 'Knit&Crochet customer';
            if (referenceName) referenceName.textContent = displayName.split(/\s+/)[0];
            if (referenceNameSecondary) referenceNameSecondary.textContent = displayName;
            if (referenceEmail) referenceEmail.textContent = activeUser.email || '';
            if (referenceEmailRow) referenceEmailRow.textContent = activeUser.email || 'Not available';
            if (referencePhone) referencePhone.textContent = profile.telephone || 'M-Pesa number not added';
            if (referencePhoneRow) referencePhoneRow.textContent = profile.telephone || 'Not added';
            if (referencePhoneRowTwo) referencePhoneRowTwo.textContent = profile.telephone || 'Not added';
            if (referenceInitials) referenceInitials.textContent = displayName.split(/\s+/).map(function (part) { return part.charAt(0); }).join('').slice(0, 2).toUpperCase();
            if (referenceAddress) referenceAddress.textContent = profile.checkout_shipping_address ? '1' : '0';
            const requestedSection = new URLSearchParams(window.location.search || '').get('section');
            if (referenceSettings) referenceSettings.hidden = requestedSection !== 'settings';
            if (referenceDashboard) referenceDashboard.hidden = requestedSection === 'settings';
            referenceDashboardLink?.addEventListener('click', function () { window.location.href = 'account.html'; });
            fillAddress(profile.checkout_shipping_address || null);
            setDashboardMetric(dashboardAddress, profile.checkout_shipping_address ? 1 : 0);
            status(profileStatus, 'Your details are ready.', 'success');
            status(addressStatus, profile.checkout_shipping_address ? 'Your saved delivery address is ready to edit.' : 'Add a delivery address to reuse it at checkout.', 'info');
            const params = new URLSearchParams(window.location.search || '');
            const requested = params.get('section');
            if (requested === 'settings' || sectionNames.includes(requested) || params.has('order')) selectSection(requested === 'settings' || sectionNames.includes(requested) ? requested : 'orders');
            if (api.ready && typeof api.ready.then === 'function') api.ready.then(renderRecommendations).catch(renderRecommendations);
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
