/* Checkout UI: totals shown here are previews; the server recalculates all chargeable values. */
(function (window, document) {
    'use strict';
    const api = window.KCBF = window.KCBF || {};
    const form = document.querySelector('[data-checkout-form]');
    if (!form) return;
    const submitButton = form.querySelector('[data-checkout-submit]');
    const errorBox = form.querySelector('[data-checkout-error]');
    const messageBox = form.querySelector('[data-checkout-message]');
    const statusKey = 'kcbf.checkout.last-order.v1';
    const guestKey = 'kcbf.checkout.guest-token.v1';
    let supabase = null;
    let availability = null;
    let busy = false;
    let lastOrder = null;

    function money(value) {
        const amount = Number(value);
        if (!Number.isFinite(amount)) return 'KES —';
        return 'KES ' + new Intl.NumberFormat('en-KE', { maximumFractionDigits: 0 }).format(amount);
    }
    function setMessage(text) { if (messageBox) messageBox.textContent = text || ''; }
    function showError(text) {
        if (!errorBox) return;
        errorBox.textContent = text || '';
        errorBox.hidden = !text;
    }
    function cartItems() {
        if (!api.commerce || typeof api.commerce.getCheckoutItems !== 'function') return [];
        return api.commerce.getCheckoutItems().filter(function (entry) {
            return entry.product && entry.product.status === 'published' && Number.isFinite(Number(entry.quantity)) && entry.quantity > 0;
        });
    }
    function renderCart() {
        const target = document.querySelector('[data-checkout-items]');
        const items = cartItems();
        if (!target) return items;
        target.replaceChildren();
        if (!items.length) {
            const p = document.createElement('p');
            p.className = 'mb-3'; p.textContent = 'Your cart is empty or no longer contains purchasable published items.';
            target.appendChild(p);
            setSummary(0, null);
            updateButton();
            return [];
        }
        let subtotal = 0;
        const list = document.createElement('div');
        list.className = 'mb-3';
        items.forEach(function (entry) {
            const product = entry.product;
            const price = Number(product.base_price_kes !== undefined ? product.base_price_kes : product.priceKes);
            const row = document.createElement('div');
            row.className = 'd-flex justify-content-between align-items-start border-bottom py-2';
            const label = document.createElement('span');
            label.textContent = String(product.name || 'Product') + ' × ' + entry.quantity;
            const amount = document.createElement('strong');
            amount.textContent = money(price * entry.quantity);
            row.append(label, amount); list.appendChild(row);
            if (Number.isSafeInteger(price) && price >= 0) subtotal += price * entry.quantity;
        });
        target.appendChild(list);
        setSummary(subtotal, availability && availability.delivery_configured ? Number(availability.delivery_fee_kes) : null);
        updateButton();
        return items;
    }
    function setSummary(subtotal, delivery) {
        const subtotalNode = document.querySelector('[data-checkout-subtotal]');
        const deliveryNode = document.querySelector('[data-checkout-delivery]');
        const totalNode = document.querySelector('[data-checkout-total]');
        if (subtotalNode) subtotalNode.textContent = money(subtotal);
        if (deliveryNode) deliveryNode.textContent = delivery === null ? 'Not configured' : money(delivery);
        if (totalNode) totalNode.textContent = delivery === null ? 'Unavailable' : money(subtotal + delivery);
    }
    function updateButton() {
        const canSubmit = Boolean(availability && availability.ready && cartItems().length && !busy);
        if (submitButton) {
            submitButton.disabled = !canSubmit;
            submitButton.setAttribute('aria-disabled', String(!canSubmit));
        }
        const radio = document.querySelector('#mpesa');
        if (radio) radio.disabled = !canSubmit;
        if (!availability) setMessage('Checking checkout configuration…');
        else if (!availability.delivery_configured) setMessage('Checkout is blocked because the shop has not configured its delivery fee. No order or payment will be created. Please contact the store.');
        else if (!availability.payments_enabled) setMessage('Delivery fee is configured, but live M-Pesa checkout is not enabled. No order or payment will be created.');
        else if (!availability.ready) setMessage('Checkout is unavailable. Please contact the store.');
        else setMessage('Review the server-validated amount and confirm the M-Pesa prompt on your phone.');
    }
    function readForm() {
        const get = function (name) { const node = form.querySelector('[data-checkout-field="' + name + '"]'); return node ? String(node.value || '').trim() : ''; };
        const shippingDifferent = Boolean(document.querySelector('#shipto')?.checked);
        const ship = function (name) { const node = document.querySelector('[data-shipping-field="' + name + '"]'); return node ? String(node.value || '').trim() : ''; };
        const address = shippingDifferent ? {
            recipient_name: [ship('first_name'), ship('last_name')].filter(Boolean).join(' '),
            address_line_1: ship('address_line_1'), address_line_2: ship('address_line_2'),
            country: ship('country'), city: ship('city'), county: ship('county'), postal_code: ship('postal_code')
        } : {
            address_line_1: get('address_line_1'), address_line_2: get('address_line_2'),
            country: get('country'), city: get('city'), county: get('county'), postal_code: get('postal_code')
        };
        if (!shippingDifferent) address.delivery_instructions = get('delivery_instructions');
        return { customer_name: [get('first_name'), get('last_name')].filter(Boolean).join(' '), customer_email: get('email'), phone: get('phone'), shipping_address: address };
    }
    function idempotencyKey() {
        let value = '';
        try { value = window.sessionStorage.getItem('kcbf.checkout.idempotency.v1') || ''; } catch (_) {}
        if (!/^[0-9a-f-]{36}$/i.test(value)) {
            value = window.crypto.randomUUID();
            try { window.sessionStorage.setItem('kcbf.checkout.idempotency.v1', value); } catch (_) {}
        }
        return value;
    }
    function guestAccessToken() {
        let value = '';
        try { value = window.sessionStorage.getItem(guestKey) || ''; } catch (_) {}
        if (!/^[0-9a-f]{64}$/i.test(value)) {
            const bytes = window.crypto.getRandomValues(new Uint8Array(32));
            value = Array.from(bytes, function (byte) { return byte.toString(16).padStart(2, '0'); }).join('');
            try { window.sessionStorage.setItem(guestKey, value); } catch (_) {}
        }
        return value;
    }
    async function invoke(body) {
        if (!supabase || !supabase.functions) throw new Error('Secure checkout service is not available. Refresh the page or contact the store.');
        const result = await supabase.functions.invoke('prowlpay-checkout', { body: body });
        if (result.error) {
            const context = result.error.context;
            if (context && typeof context.json === 'function') {
                try { const payload = await context.json(); if (payload && payload.error) throw new Error(payload.error); } catch (error) { if (error instanceof Error && error.message) throw error; }
            }
            throw new Error('Secure checkout is temporarily unavailable. No payment status was changed.');
        }
        return result.data || {};
    }
    async function loadAvailability() {
        try {
            availability = await invoke({ action: 'availability' });
        } catch (_) {
            availability = { ready: false, delivery_configured: false, payments_enabled: false };
        }
        if (availability.delivery_configured) {
            const cart = cartItems();
            const subtotal = cart.reduce(function (sum, entry) {
                const price = Number(entry.product.base_price_kes !== undefined ? entry.product.base_price_kes : entry.product.priceKes);
                return sum + (Number.isSafeInteger(price) && price >= 0 ? price * entry.quantity : 0);
            }, 0);
            setSummary(subtotal, Number(availability.delivery_fee_kes));
        } else setSummary(0, null);
        updateButton();
    }
    async function submit(event) {
        event.preventDefault();
        showError('');
        if (busy) return;
        if (!form.reportValidity()) return;
        const items = cartItems();
        if (!items.length) { showError('Your cart is empty or contains products that cannot be purchased.'); return; }
        const detail = readForm();
        if (!detail.customer_name || !detail.shipping_address.address_line_1 || !detail.shipping_address.city || !detail.shipping_address.county || detail.shipping_address.country !== 'KE') {
            showError('Enter the required customer and Kenya delivery details.'); return;
        }
        if (!availability || !availability.ready) {
            showError(!availability || !availability.delivery_configured ? 'Delivery pricing is not configured, so no order or payment can be created.' : 'Live M-Pesa checkout is not enabled. No order or payment can be created.');
            return;
        }
        busy = true; updateButton();
        const details = detail;
        const body = {
            action: 'start', idempotency_key: idempotencyKey(), guest_access_token: guestAccessToken(), ...details,
            items: items.map(function (entry) { return { product_id: entry.id, quantity: entry.quantity }; })
        };
        try {
            const result = await invoke(body);
            const order = result.order || {};
            if (order.guest_access_token) {
                try { window.sessionStorage.setItem(guestKey, order.guest_access_token); } catch (_) {}
            }
            if (order.order_id && order.transaction_id) {
                lastOrder = { order_id: order.order_id, transaction_id: order.transaction_id };
                try { window.sessionStorage.setItem(statusKey, JSON.stringify(lastOrder)); } catch (_) {}
            }
            setMessage(result.message || 'Checkout request recorded. Payment is not complete until ProwlPay confirms it.');
            if (result.error) showError(result.error);
            else if (order.payment_status === 'requires_action') showError('An M-Pesa prompt was requested. Confirm on your phone. Your order will show paid only after verified provider confirmation.');
        } catch (error) {
            showError(error && error.message ? error.message : 'Checkout could not be completed. No payment was confirmed.');
        } finally {
            busy = false; updateButton();
        }
    }
    async function refreshStatus() {
        if (!lastOrder) {
            try { lastOrder = JSON.parse(window.sessionStorage.getItem(statusKey) || 'null'); } catch (_) { lastOrder = null; }
        }
        if (!lastOrder) { showError('No recent order is available in this browser session.'); return; }
        showError('');
        try {
            const token = window.sessionStorage.getItem(guestKey) || '';
            const result = await invoke({ action: 'status', order_id: lastOrder.order_id, transaction_id: lastOrder.transaction_id, guest_access_token: token });
            const order = result.order || {};
            const payment = (order.payment_transactions || []).find(function (item) { return item.id === lastOrder.transaction_id; }) || {};
            setMessage('Order ' + String(order.order_reference || '') + ': payment ' + String(payment.status || order.payment_status || 'unknown') + '; fulfilment ' + String(order.order_status || 'pending') + '.');
            if (payment.mpesa_receipt) setMessage('Order ' + String(order.order_reference || '') + ': payment ' + String(payment.status || '') + '; M-Pesa receipt ' + String(payment.mpesa_receipt) + '; fulfilment ' + String(order.order_status || 'pending') + '.');
            if (payment.status === 'failed') {
                showError('The recorded payment status is failed. If money was deducted, contact the store with your order reference; do not repeat payment until checked.');
                try { window.sessionStorage.removeItem('kcbf.checkout.idempotency.v1'); } catch (_) {}
            } else if (payment.status === 'paid') {
                showError('Payment is confirmed by the provider. Your fulfilment status is shown separately above.');
                try { window.sessionStorage.removeItem('kcbf.checkout.idempotency.v1'); } catch (_) {}
            }
        } catch (error) { showError(error && error.message ? error.message : 'Order status could not be refreshed.'); }
    }
    form.addEventListener('submit', submit);
    const check = document.querySelector('[data-checkout-status-refresh]');
    if (check) check.addEventListener('click', refreshStatus);
    api.ready.then(function () { renderCart(); }).catch(function () { renderCart(); });
    Promise.resolve(api.backendReady).then(function (client) {
        supabase = client;
        if (!supabase) throw new Error('Secure checkout is not available.');
        return loadAvailability();
    }).catch(function () {
        availability = { ready: false, delivery_configured: false, payments_enabled: false };
        setSummary(0, null); updateButton();
    });
}(window, document));
