/* Authenticated paid-order receipt. This page never renders order data before ownership and payment checks. */
(function (window, document) {
    'use strict';

    const api = window.KCBF = window.KCBF || {};
    const statusBox = document.querySelector('[data-receipt-status]');
    const paper = document.querySelector('[data-receipt-paper]');
    const ORDER_COLUMNS = 'id,order_reference,order_status,payment_status,currency_code,subtotal_kes,delivery_fee_kes,total_kes,shipping_address,created_at,order_items(id,product_id,product_name,product_slug,photo_url,quantity,unit_price_kes,line_total_kes,selected_options),payment_transactions(id,status,amount_kes,provider,provider_reference,provider_transaction_id,mpesa_receipt,created_at,updated_at)';

    function setStatus(message, kind) {
        if (!statusBox) return;
        statusBox.hidden = !message;
        statusBox.textContent = message || '';
        statusBox.className = 'receipt-status alert ' + (kind === 'error' ? 'alert-danger' : kind === 'success' ? 'alert-success' : 'alert-info');
    }
    function text(selector, value) { const target = document.querySelector(selector); if (target) target.textContent = value == null ? '' : String(value); }
    function money(value, currency) {
        const amount = Number(value);
        if (!Number.isFinite(amount)) return '—';
        const code = currency || 'KES';
        try { return new Intl.NumberFormat('en-KE', { style: 'currency', currency: code, maximumFractionDigits: 0 }).format(amount); }
        catch (_) { return code + ' ' + amount.toFixed(0); }
    }
    function dateText(value) {
        const date = new Date(value || '');
        return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
    }
    function detail(parent, label, value) {
        if (value === null || value === undefined || String(value).trim() === '') return;
        const row = document.createElement('div');
        row.className = 'receipt-detail-row';
        const strong = document.createElement('strong');
        strong.textContent = label;
        row.append(strong, document.createTextNode(String(value)));
        parent.appendChild(row);
    }
    function qualify(order) {
        if (!order || String(order.payment_status || '').toLowerCase() !== 'paid') return null;
        const payments = Array.isArray(order.payment_transactions) ? order.payment_transactions : [];
        return payments.find(function (payment) {
            return payment && String(payment.status || '').toLowerCase() === 'paid' && Boolean(String(payment.provider_transaction_id || '').trim() || String(payment.mpesa_receipt || '').trim());
        }) || null;
    }
    function redirectToSignIn() {
        const returnTo = new URL(window.location.href);
        const account = new URL('/multishop/account.html', window.location.origin);
        account.searchParams.set('returnTo', returnTo.toString());
        window.location.replace(account.toString());
    }
    function orderQuery(client, userId, identifier) {
        const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(identifier);
        let query = client.from('orders').select(ORDER_COLUMNS).eq('user_id', userId);
        return query.eq(uuid ? 'id' : 'order_reference', identifier.slice(0, 200)).maybeSingle();
    }
    function render(order, payment, user, profile) {
        const currency = order.currency_code || 'KES';
        const customerName = profile && profile.full_name || (user.user_metadata && user.user_metadata.full_name) || user.email || '';
        text('[data-receipt-order-reference]', order.order_reference || order.id);
        text('[data-receipt-order-date]', dateText(order.created_at));
        text('[data-receipt-customer-name]', customerName);
        text('[data-receipt-customer-email]', user.email || '');
        text('[data-receipt-customer-telephone]', profile && profile.telephone || '');
        const itemBody = document.querySelector('[data-receipt-items]');
        const items = Array.isArray(order.order_items) ? order.order_items : [];
        if (itemBody) {
            itemBody.replaceChildren();
            items.forEach(function (item) {
                const row = document.createElement('tr');
                const product = document.createElement('td'); product.textContent = item.product_name || '—';
                const quantity = document.createElement('td'); quantity.className = 'text-center'; quantity.textContent = item.quantity == null ? '—' : String(item.quantity);
                const unit = document.createElement('td'); unit.className = 'text-right'; unit.textContent = money(item.unit_price_kes, currency);
                const amount = document.createElement('td'); amount.className = 'text-right'; amount.textContent = money(item.line_total_kes, currency);
                row.append(product, quantity, unit, amount); itemBody.appendChild(row);
            });
        }
        const addressBox = document.querySelector('[data-receipt-address]');
        if (addressBox) {
            addressBox.replaceChildren();
            const address = order.shipping_address && typeof order.shipping_address === 'object' ? order.shipping_address : {};
            [['Recipient', address.recipient_name], ['Address', address.address_line_1], ['Address line 2', address.address_line_2], ['Town / city', address.city], ['County', address.county], ['Postal code', address.postal_code], ['Country', address.country]].forEach(function (entry) { detail(addressBox, entry[0], entry[1]); });
        }
        const paymentBox = document.querySelector('[data-receipt-payment]');
        if (paymentBox) {
            paymentBox.replaceChildren();
            detail(paymentBox, 'Method', payment.provider);
            detail(paymentBox, 'Status', 'Paid');
            detail(paymentBox, 'Amount', money(payment.amount_kes, currency));
            detail(paymentBox, 'Provider reference', payment.provider_reference);
            detail(paymentBox, 'Provider transaction', payment.provider_transaction_id);
            detail(paymentBox, 'M-Pesa receipt', payment.mpesa_receipt);
            detail(paymentBox, 'Recorded', dateText(payment.updated_at || payment.created_at));
        }
        text('[data-receipt-subtotal]', money(order.subtotal_kes, currency));
        text('[data-receipt-delivery]', money(order.delivery_fee_kes, currency));
        text('[data-receipt-total]', money(order.total_kes, currency));
        if (paper) paper.hidden = false;
        setStatus('', 'success');
    }
    function printReceipt() {
        if (!paper) return window.print();
        const popup = window.open('', '_blank', 'noopener,noreferrer');
        if (!popup) { window.print(); return; }
        const css = Array.from(document.querySelectorAll('link[rel="stylesheet"]')).map(function (link) { return '<link rel="stylesheet" href="' + link.href + '">'; }).join('');
        popup.document.write('<!doctype html><html><head><meta charset="utf-8"><title>' + document.title + '</title>' + css + '</head><body><main class="container receipt-page py-5"><article class="receipt-paper">' + paper.innerHTML + '</article></main></body></html>');
        popup.document.close();
        popup.onload = function () { popup.focus(); popup.print(); };
    }
    document.querySelector('[data-receipt-print]')?.addEventListener('click', printReceipt);
    document.querySelector('[data-receipt-download]')?.addEventListener('click', printReceipt);

    async function initialize(client) {
        if (!client) { setStatus('Receipt services are not available. Please try again later.', 'error'); return; }
        const requested = new URLSearchParams(window.location.search).get('order');
        if (!requested || !requested.trim()) { setStatus('Choose a receipt from your account orders.', 'error'); return; }
        try {
            const sessionResult = await client.auth.getSession();
            if (sessionResult.error) throw sessionResult.error;
            const user = sessionResult.data && sessionResult.data.session && sessionResult.data.session.user;
            if (!user) { redirectToSignIn(); return; }
            const result = await orderQuery(client, user.id, requested.trim());
            if (result.error) throw result.error;
            if (!result.data) { setStatus('That order could not be found in your account.', 'error'); return; }
            const payment = qualify(result.data);
            if (!payment) { setStatus('A receipt is available only after the order and its payment transaction are confirmed as paid.', 'error'); return; }
            const profileResult = await client.from('customer_profiles').select('full_name,telephone').eq('user_id', user.id).maybeSingle();
            if (profileResult.error) throw profileResult.error;
            render(result.data, payment, user, profileResult.data || {});
        } catch (_) { setStatus('This receipt could not be loaded. Please return to your account and try again.', 'error'); }
    }
    if (api.backendReady && typeof api.backendReady.then === 'function') api.backendReady.then(initialize).catch(function () { setStatus('Receipt services could not be initialized. Please try again.', 'error'); });
    else initialize(null);
}(window, document));
