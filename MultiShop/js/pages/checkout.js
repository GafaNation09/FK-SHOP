/* Checkout UI: totals shown here are previews; the server recalculates all chargeable values. */
(function (window, document) {
    'use strict';
    const api = window.KCBF = window.KCBF || {};
    const form = document.querySelector('[data-checkout-form]');
    if (!form) return;
    const submitButton = form.querySelector('[data-checkout-submit]');
    const errorBox = form.querySelector('[data-checkout-error]');
    const messageBox = form.querySelector('[data-checkout-message]');
    const fieldsPanel = form.querySelector('[data-checkout-fields]');
    const savedPanel = form.querySelector('[data-checkout-saved-summary]');
    const savedContent = form.querySelector('[data-checkout-saved-content]');
    const savedStatus = form.querySelector('[data-checkout-saved-status]');
    const profileStatus = form.querySelector('[data-checkout-profile-status]');
    const confirmation = form.querySelector('[data-order-confirmation]');
    const saveButton = form.querySelector('[data-checkout-save]');
    const editButton = form.querySelector('[data-checkout-edit]');
    const statusButton = form.querySelector('[data-checkout-status-refresh]');
    const pendingPanel = form.querySelector('[data-checkout-pending]');
    const pendingHeading = form.querySelector('[data-checkout-pending-heading]');
    const pendingMessage = form.querySelector('[data-checkout-pending-message]');
    const pendingSpinner = form.querySelector('[data-checkout-pending-spinner]');
    const statusKey = 'kcbf.checkout.last-order.v1';
    const guestKey = 'kcbf.checkout.guest-token.v1';
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    let supabase = null;
    let availability = null;
    let busy = false;
    let lastOrder = null;
    let profileUser = null;
    let profileLoadVersion = 0;
    let statusPollTimer = 0;
    let statusPollStartedAt = 0;
    let statusPollAttempt = 0;
    const submitLabel = submitButton ? submitButton.textContent : 'Place order with M-Pesa';
    const statusPollDelays = [6000, 10000, 15000, 20000, 30000, 45000, 60000, 90000, 120000, 150000, 180000];

    function money(value) {
        const amount = Number(value);
        if (!Number.isFinite(amount)) return 'KES —';
        return 'KES ' + new Intl.NumberFormat('en-KE', { maximumFractionDigits: 0 }).format(amount);
    }
    function setMessage(text) { if (messageBox) messageBox.textContent = text || ''; }
    const knownStatuses = {
        pending: 'Pending', confirmed: 'Confirmed', processing: 'Processing', in_production: 'In production',
        ready_for_dispatch: 'Ready for dispatch', dispatched: 'Dispatched', delivered: 'Delivered',
        cancelled: 'Cancelled', revoked: 'Revoked', requires_action: 'Awaiting M-Pesa confirmation',
        paid: 'Paid', failed: 'Failed', refunded: 'Refunded', partially_refunded: 'Partially refunded'
    };
    function customerStatus(value) {
        const key = String(value || '').trim().toLowerCase();
        return knownStatuses[key] || 'Status being checked';
    }
    function syncPendingPanel(paymentStatus, instructions) {
        if (!pendingPanel) return;
        const status = String(paymentStatus || '').trim().toLowerCase();
        const pending = ['pending', 'processing', 'requires_action', 'reconciliation_required', 'awaiting_payment'].includes(status);
        pendingPanel.hidden = !pending;
        if (!pending) return;
        const initiated = ['requires_action', 'processing'].includes(status);
        if (pendingHeading) pendingHeading.textContent = initiated ? 'STK Push Sent — Check Your Phone' : 'Payment pending — status being checked';
        const safeInstructions = typeof instructions === 'string' ? instructions.trim().slice(0, 300) : '';
        if (pendingMessage) pendingMessage.textContent = [
            safeInstructions || (initiated ? 'An M-Pesa payment request has been initiated for your order. Follow the authorization instructions on your phone.' : 'Your order is recorded while Paystack checks the payment result.'),
            'Do not enter your M-Pesa PIN on this website. Use the official M-Pesa prompt on your phone.'
        ].join(' ');
        if (pendingSpinner) pendingSpinner.hidden = false;
    }
    function showOrderConfirmation(order, paymentStatus, items, instructions) {
        if (!confirmation || !order || (!order.order_id && !order.id)) return;
        const reference = confirmation.querySelector('[data-order-reference]');
        const payment = confirmation.querySelector('[data-order-payment-status]');
        const fulfilment = confirmation.querySelector('[data-order-fulfilment-status]');
        const total = confirmation.querySelector('[data-order-total]');
        const itemList = confirmation.querySelector('[data-order-items]');
        const heading = confirmation.querySelector('[data-order-heading]');
        const nextStep = confirmation.querySelector('[data-order-next-step]');
        const paymentValue = paymentStatus || order.payment_status;
        const fulfillmentValue = order.order_status;
        if (heading) heading.textContent = 'Order received';
        if (reference) reference.textContent = String(order.order_reference || '');
        if (payment) payment.textContent = customerStatus(paymentValue);
        if (fulfilment) fulfilment.textContent = customerStatus(fulfillmentValue);
        const amount = order.total_kes !== undefined ? order.total_kes : order.amount_kes;
        if (total) total.textContent = Number.isSafeInteger(Number(amount)) && Number(amount) >= 0 ? money(Number(amount)) : 'Being confirmed';
        if (itemList && Array.isArray(items)) {
            itemList.replaceChildren();
            items.forEach(function (item) {
                if (!item || typeof item.name !== 'string' || !Number.isSafeInteger(Number(item.quantity)) || Number(item.quantity) < 1) return;
                const row = document.createElement('li');
                row.textContent = item.name + ' × ' + Number(item.quantity);
                itemList.appendChild(row);
            });
        }
        if (nextStep) {
            nextStep.textContent = String(paymentValue || '').toLowerCase() === 'paid'
                ? 'Payment is confirmed. Order progress will update here and in your account.'
                : String(paymentValue || '').toLowerCase() === 'failed'
                    ? 'Payment was not confirmed. If money was deducted, contact the store with your order reference before trying again.'
                    : 'Your order has been received. Payment is not complete until confirmed by the provider. Check status for updates.';
        }
        syncPendingPanel(paymentValue, instructions);
        confirmation.hidden = false;
        confirmation.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
    function showError(text) {
        if (!errorBox) return;
        errorBox.textContent = text || '';
        errorBox.hidden = !text;
    }
    function syncStatusButton(paymentStatus) {
        if (!statusButton) return;
        const hasValidOrder = Boolean(lastOrder && UUID_RE.test(String(lastOrder.order_id || ''))
            && UUID_RE.test(String(lastOrder.transaction_id || '')));
        const status = String(paymentStatus || lastOrder && lastOrder.payment_status || '').trim().toLowerCase();
        const pending = !status || ['pending', 'processing', 'requires_action', 'reconciliation_required', 'awaiting_payment'].includes(status);
        statusButton.hidden = !hasValidOrder || !pending;
    }
    function cartItems() {
        if (!api.commerce || typeof api.commerce.getCheckoutItems !== 'function') return [];
        const entries = api.commerce.getCheckoutItems();
        if (!Array.isArray(entries) || entries.length < 1 || entries.length > 50) return [];
        const seen = new Set();
        const valid = entries.every(function (entry) {
            const product = entry && entry.product;
            const id = String(entry && entry.id || '');
            const quantity = entry && entry.quantity;
            const price = Number(product && (product.base_price_kes !== undefined ? product.base_price_kes : product.priceKes));
            const modes = product && (product.ordering_modes || product.orderingModes);
            const availabilityStatus = product && (product.availability_status || product.availability);
            const madeToOrder = Array.isArray(modes) && modes.includes('made_to_order') && availabilityStatus === 'made_to_order';
            const readyMade = Array.isArray(modes) && modes.includes('ready_made') && ['available', 'limited_stock'].includes(availabilityStatus);
            const stock = product && (product.stock_quantity !== undefined ? product.stock_quantity : product.stockQuantity);
            const readyMadeStockValid = stock === null || stock === undefined ||
                (Number.isSafeInteger(Number(stock)) && Number(stock) >= quantity);
            if (!product || product.status !== 'published' || !UUID_RE.test(id) || seen.has(id)
                || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 99
                || !Number.isSafeInteger(price) || price < 1 || price > 100000000
                || (!madeToOrder && !readyMade) || (readyMade && !readyMadeStockValid)
                || product.requires_quote || product.requiresQuote) return false;
            seen.add(id);
            return true;
        });
        return valid ? entries : [];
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
        const subtotalNode = form.querySelector('[data-checkout-subtotal]');
        const deliveryNode = form.querySelector('[data-checkout-delivery]');
        const totalNode = form.querySelector('[data-checkout-total]');
        if (subtotalNode) subtotalNode.textContent = money(subtotal);
        if (deliveryNode) deliveryNode.textContent = delivery === null ? 'Not configured' : money(delivery);
        if (totalNode) totalNode.textContent = delivery === null ? 'Unavailable' : money(subtotal + delivery);
    }
    function normalizeKenyanMpesaPhone(value) {
        if (typeof value !== 'string') return null;
        let digits = value.trim().replace(/[\s()+-]/g, '');
        if (digits.startsWith('0')) digits = '254' + digits.slice(1);
        return /^254[17]\d{8}$/.test(digits) ? digits : null;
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
    function setProfileStatus(text, withSignIn) {
        if (!profileStatus) return;
        profileStatus.replaceChildren(document.createTextNode(text || ''));
        if (withSignIn) {
            const link = document.createElement('a');
            link.href = '/multishop/account.html?returnTo=%2Fmultishop%2Fcheckout.html';
            link.textContent = 'Sign in';
            profileStatus.append(document.createTextNode(' '), link);
        }
    }
    function setField(name, value) {
        const field = form.querySelector('[data-checkout-field="' + name + '"]');
        if (field) field.value = value == null ? '' : String(value);
    }
    function showEditDetails() {
        if (fieldsPanel) fieldsPanel.hidden = false;
        if (savedPanel) savedPanel.hidden = true;
    }
    function showSavedDetails(detail) {
        const address = detail.shipping_address || {};
        const addressParts = [
            address.address_line_1, address.address_line_2,
            [address.city, address.county].filter(Boolean).join(', '),
            address.postal_code, address.country
        ].filter(Boolean);
        const rows = [
            ['Name', detail.customer_name],
            ['Email', detail.customer_email],
            ['M-Pesa number', detail.phone],
            ['Delivery address', addressParts.join(', ')],
            ['Delivery instructions', address.delivery_instructions]
        ].filter(function (row) { return Boolean(row[1]); });
        if (savedContent) {
            savedContent.replaceChildren();
            rows.forEach(function (row) {
                const paragraph = document.createElement('p');
                paragraph.className = 'mb-1';
                const label = document.createElement('strong');
                label.textContent = row[0] + ': ';
                paragraph.append(label, document.createTextNode(String(row[1])));
                savedContent.appendChild(paragraph);
            });
        }
        if (savedStatus) savedStatus.textContent = 'Saved to your account. Select Edit details if you need to change them.';
        if (fieldsPanel) fieldsPanel.hidden = true;
        if (savedPanel) savedPanel.hidden = false;
    }
    function syncShippingRequirements() {
        const useAlternate = Boolean(document.querySelector('#shipto')?.checked);
        ['address_line_1', 'city', 'county', 'country'].forEach(function (name) {
            const primary = form.querySelector('[data-checkout-field="' + name + '"]');
            const alternate = form.querySelector('[data-shipping-field="' + name + '"]');
            if (primary) primary.required = !useAlternate;
            if (alternate) alternate.required = useAlternate;
        });
    }
    function clearProfileFields() {
        form.querySelectorAll('[data-checkout-field], [data-shipping-field]').forEach(function (field) { field.value = ''; });
        setField('country', 'KE');
        const differentAddress = document.querySelector('#shipto');
        if (differentAddress) differentAddress.checked = false;
        const alternateAddress = document.querySelector('#shipping-address');
        if (alternateAddress) alternateAddress.classList.remove('show');
        syncShippingRequirements();
        showEditDetails();
    }
    async function loadCustomerProfile(session) {
        const version = ++profileLoadVersion;
        const user = session && session.user ? session.user : null;
        if (!user) {
            if (profileUser) clearProfileFields();
            profileUser = null;
            setProfileStatus('Sign in to save details to your account. Guests can continue without saving.', true);
            return;
        }
        if (profileUser && profileUser.id !== user.id) clearProfileFields();
        profileUser = user;
        setProfileStatus('Your details are private to your account. Save after editing to update them.', false);
        let result;
        try {
            result = await supabase.from('customer_profiles')
                .select('full_name,telephone,checkout_shipping_address')
                .eq('user_id', user.id)
                .maybeSingle();
        } catch (_) {
            setProfileStatus('Saved details could not be loaded. You can still enter details for this checkout.', false);
            return;
        }
        if (version !== profileLoadVersion || !profileUser || profileUser.id !== user.id) return;
        if (result.error) {
            setProfileStatus('Saved details could not be loaded. You can still enter details for this checkout.', false);
            return;
        }
        const profile = result.data || {};
        const metadataName = user.user_metadata && typeof user.user_metadata.full_name === 'string' ? user.user_metadata.full_name : '';
        const fullName = String(profile.full_name || metadataName).trim();
        const nameParts = fullName.split(/\s+/).filter(Boolean);
        setField('first_name', nameParts.shift() || '');
        setField('last_name', nameParts.join(' '));
        setField('email', user.email || '');
        setField('phone', profile.telephone || '');
        const address = profile.checkout_shipping_address && typeof profile.checkout_shipping_address === 'object' && !Array.isArray(profile.checkout_shipping_address)
            ? profile.checkout_shipping_address : null;
        if (address) {
            setField('address_line_1', address.address_line_1);
            setField('address_line_2', address.address_line_2);
            setField('country', address.country || 'KE');
            setField('city', address.city);
            setField('county', address.county);
            setField('postal_code', address.postal_code);
            setField('delivery_instructions', address.delivery_instructions);
        }
        const detail = readForm();
        const addressReady = detail.shipping_address.country === 'KE' && Boolean(detail.shipping_address.address_line_1 && detail.shipping_address.city && detail.shipping_address.county);
        if (fullName && detail.customer_email && detail.phone && addressReady) showSavedDetails(detail);
        else {
            showEditDetails();
            setProfileStatus('Complete your delivery details, then select Save delivery details to store them securely in your account.', false);
        }
    }
    async function saveCustomerProfile() {
        if (!supabase || !supabase.auth) {
            setProfileStatus('Account services are not available. Your details have not been saved.', false);
            return;
        }
        let sessionResult;
        try { sessionResult = await supabase.auth.getSession(); }
        catch (_) {
            setProfileStatus('Your account session could not be verified. Refresh and try again.', false);
            return;
        }
        if (sessionResult.error) {
            setProfileStatus('Your account session could not be verified. Refresh and try again.', false);
            return;
        }
        const user = sessionResult.data && sessionResult.data.session && sessionResult.data.session.user;
        if (!user) {
            setProfileStatus('Sign in before saving details to your account. Guests can continue without saving.', true);
            return;
        }
        if (!user.email_confirmed_at) {
            setProfileStatus('Confirm your email before saving account details.', true);
            return;
        }
        syncShippingRequirements();
        if (!form.reportValidity()) return;
        const detail = readForm();
        const address = detail.shipping_address;
        if (!detail.customer_name || !detail.customer_email || !detail.phone || !address.address_line_1 || !address.city || !address.county || address.country !== 'KE') {
            setProfileStatus('Complete your name, email, phone, and Kenya delivery address before saving.', false);
            return;
        }
        if (saveButton) saveButton.disabled = true;
        setProfileStatus('Saving your details to your account…', false);
        try {
            const result = await supabase.from('customer_profiles').upsert({
                user_id: user.id,
                full_name: detail.customer_name,
                telephone: detail.phone,
                checkout_shipping_address: address
            }, { onConflict: 'user_id' });
            if (result.error) throw result.error;
            const activeSession = await supabase.auth.getSession();
            if (activeSession.error || !activeSession.data.session || activeSession.data.session.user.id !== user.id || !profileUser || profileUser.id !== user.id) return;
            showSavedDetails(detail);
        } catch (_) {
            setProfileStatus('Could not save your details. The form is still available; please try again.', false);
        } finally {
            if (saveButton) saveButton.disabled = false;
        }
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
        try {
            const value = window.sessionStorage.getItem(guestKey) || '';
            if (!/^[0-9a-f]{10,16}\.[0-9a-f]{64}\.[0-9a-f]{64}$/i.test(value)) return '';
            const issuedAt = Number.parseInt(value.split('.')[0], 16);
            return Number.isSafeInteger(issuedAt) && Date.now() - issuedAt <= 29 * 24 * 60 * 60 * 1000 ? value : '';
        } catch (_) { return ''; }
    }
    async function ensureGuestAccessToken() {
        if (supabase && supabase.auth && typeof supabase.auth.getSession === 'function') {
            const result = await supabase.auth.getSession();
            if (result && result.data && result.data.session && result.data.session.user) return '';
        }
        const existing = guestAccessToken();
        if (existing) return existing;
        const result = await invoke({ action: 'guest-session' });
        const token = result && typeof result.guest_access_token === 'string' ? result.guest_access_token : '';
        if (!/^[0-9a-f]{10,16}\.[0-9a-f]{64}\.[0-9a-f]{64}$/i.test(token)) {
            throw new Error('Secure checkout could not create a guest session. Please refresh and try again.');
        }
        try { window.sessionStorage.setItem(guestKey, token); } catch (_) {}
        return token;
    }
    async function invoke(body) {
        if (!supabase || !supabase.functions) throw new Error('Secure checkout service is not available. Refresh the page or contact the store.');
        const result = await supabase.functions.invoke('paystack-checkout', { body: body });
        if (result.error) {
            const context = result.error.context;
            if (context && typeof context.json === 'function') {
                try {
                    const payload = await context.json();
                    if (payload && payload.error) {
                        const failure = new Error(payload.error);
                        failure.checkoutPayload = payload;
                        throw failure;
                    }
                } catch (error) { if (error instanceof Error && error.message) throw error; }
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
        syncShippingRequirements();
        if (!form.reportValidity()) return;
        const items = cartItems();
        if (!items.length) { showError('Your cart is empty or contains products that cannot be purchased.'); return; }
        const detail = readForm();
        const normalizedPhone = normalizeKenyanMpesaPhone(detail.phone);
        if (!normalizedPhone) {
            showError('Enter a valid Kenyan M-Pesa phone number, for example 07XXXXXXXX or 01XXXXXXXX.');
            return;
        }
        detail.phone = normalizedPhone;
        if (!detail.customer_name || !detail.shipping_address.address_line_1 || !detail.shipping_address.city || !detail.shipping_address.county || detail.shipping_address.country !== 'KE') {
            showError('Enter the required customer and Kenya delivery details.'); return;
        }
        if (!availability || !availability.ready) {
            showError(!availability || !availability.delivery_configured ? 'Delivery pricing is not configured, so no order or payment can be created.' : 'Live M-Pesa checkout is not enabled. No order or payment can be created.');
            return;
        }
        busy = true; updateButton();
        if (submitButton) {
            submitButton.textContent = 'Starting secure M-Pesa payment…';
            submitButton.setAttribute('aria-busy', 'true');
        }
        setMessage('Starting secure M-Pesa payment… Do not close this page.');
        const details = detail;
        try {
            const token = await ensureGuestAccessToken();
            const body = {
                action: 'start', idempotency_key: idempotencyKey(), guest_access_token: token, ...details,
                items: items.map(function (entry) { return { product_id: entry.id, quantity: entry.quantity }; })
            };
            const result = await invoke(body);
            const order = result.order || {};
            if (order.guest_access_token) {
                try { window.sessionStorage.setItem(guestKey, order.guest_access_token); } catch (_) {}
            }
            const orderItems = items.map(function (entry) { return { name: String(entry.product.name || 'Product'), quantity: entry.quantity }; });
            if (order.order_id && order.transaction_id) {
                lastOrder = { order_id: order.order_id, transaction_id: order.transaction_id, guest_access_token: order.guest_access_token || token, items: orderItems, payment_status: order.payment_status || 'pending', customer_instructions: result.customer_instructions || '' };
                try { window.sessionStorage.setItem(statusKey, JSON.stringify(lastOrder)); } catch (_) {}
                syncStatusButton(lastOrder.payment_status);
            }
            if (order.order_id) showOrderConfirmation(order, order.payment_status || 'pending', orderItems, result.customer_instructions);
            if (order.order_id && api.commerce && typeof api.commerce.clearCart === 'function') api.commerce.clearCart();
            setMessage([result.message, result.customer_instructions].filter(Boolean).join(' ')
                || 'Checkout request recorded. Payment is not complete until Paystack independently verifies it.');
            if (result.error) showError(result.error);
            else if (order.payment_status === 'requires_action') showError('An M-Pesa prompt was requested. Confirm on your phone. Your order will show paid only after verified provider confirmation.');
            if (order.order_id) await refreshStatus();
        } catch (error) {
            const order = error && error.checkoutPayload && error.checkoutPayload.order;
            if (order && order.order_id) {
                const token = order.guest_access_token || '';
                lastOrder = { order_id: order.order_id, transaction_id: order.transaction_id, guest_access_token: token, items: cartItems().map(function (entry) { return { name: String(entry.product.name || 'Product'), quantity: entry.quantity }; }), payment_status: order.payment_status || 'pending', customer_instructions: '' };
                try { window.sessionStorage.setItem(statusKey, JSON.stringify(lastOrder)); } catch (_) {}
                syncStatusButton(lastOrder.payment_status);
                showOrderConfirmation(order, order.payment_status || 'pending', lastOrder.items, lastOrder.customer_instructions);
                showError('The order was created, but payment needs checking. No successful payment is confirmed.');
                await refreshStatus();
            } else showError(error && error.message ? error.message : 'Checkout could not be completed. No payment was confirmed.');
        } finally {
            busy = false;
            if (submitButton) {
                submitButton.textContent = submitLabel;
                submitButton.removeAttribute('aria-busy');
            }
            updateButton();
        }
    }
    async function refreshStatus() {
        if (!lastOrder) {
            try { lastOrder = JSON.parse(window.sessionStorage.getItem(statusKey) || 'null'); } catch (_) { lastOrder = null; }
        }
        if (!lastOrder || !UUID_RE.test(String(lastOrder.order_id || '')) || !UUID_RE.test(String(lastOrder.transaction_id || ''))) {
            syncStatusButton();
            stopStatusPolling();
            return;
        }
        syncStatusButton();
        if (!statusPollStartedAt) statusPollStartedAt = Date.now();
        showError('');
        try {
            const token = lastOrder.guest_access_token || window.sessionStorage.getItem(guestKey) || '';
            const result = await invoke({ action: 'status', order_id: lastOrder.order_id, transaction_id: lastOrder.transaction_id, guest_access_token: token });
            const order = result.order || {};
            const payment = (order.payment_transactions || []).find(function (item) { return item.id === lastOrder.transaction_id; }) || {};
            lastOrder.payment_status = payment.status || order.payment_status || lastOrder.payment_status || 'pending';
            try { window.sessionStorage.setItem(statusKey, JSON.stringify(lastOrder)); } catch (_) {}
            syncStatusButton(lastOrder.payment_status);
            showOrderConfirmation(order, payment.status || order.payment_status, lastOrder.items, lastOrder.customer_instructions);
            setMessage('Order ' + String(order.order_reference || '') + ': payment ' + customerStatus(payment.status || order.payment_status) + '; order progress ' + customerStatus(order.order_status) + '.');
            if (payment.mpesa_receipt) setMessage('Order ' + String(order.order_reference || '') + ': payment ' + customerStatus(payment.status || order.payment_status) + '; M-Pesa receipt ' + String(payment.mpesa_receipt) + '; order progress ' + customerStatus(order.order_status) + '.');
            if (payment.status === 'failed') {
                showError('The recorded payment status is failed. If money was deducted, contact the store with your order reference; do not repeat payment until checked.');
                try { window.sessionStorage.removeItem('kcbf.checkout.idempotency.v1'); } catch (_) {}
            } else if (payment.status === 'paid') {
                showError('Payment is confirmed by the provider. Your fulfilment status is shown separately above.');
                try { window.sessionStorage.removeItem('kcbf.checkout.idempotency.v1'); } catch (_) {}
            }
            const currentStatus = String(payment.status || order.payment_status || '').toLowerCase();
            if (currentStatus === 'paid' || currentStatus === 'failed' || currentStatus === 'cancelled' || currentStatus === 'refunded') {
                stopStatusPolling();
            } else scheduleStatusPoll();
        } catch (error) {
            if (error && error.message === 'Order status was not found.') {
                clearUnavailableCheckoutState();
                showError('This checkout session is no longer available. Start a new checkout if you still need to place an order.');
                return;
            }
            showError(error && error.message ? error.message : 'Order status could not be refreshed.');
            scheduleStatusPoll();
        }
    }
    function stopStatusPolling() {
        if (statusPollTimer) window.clearTimeout(statusPollTimer);
        statusPollTimer = 0;
        statusPollStartedAt = 0;
        statusPollAttempt = 0;
    }
    function clearUnavailableCheckoutState() {
        stopStatusPolling();
        lastOrder = null;
        try { window.sessionStorage.removeItem(statusKey); } catch (_) {}
        syncStatusButton();
    }
    function startStatusPolling() {
        if (!statusPollStartedAt) statusPollStartedAt = Date.now();
        scheduleStatusPoll();
    }
    function scheduleStatusPoll() {
        if (!lastOrder || statusPollTimer || !statusPollStartedAt) return;
        const elapsed = Date.now() - statusPollStartedAt;
        if (elapsed >= 4 * 60 * 1000 || statusPollAttempt >= statusPollDelays.length) {
            setMessage('Payment is still being checked. It will update here or in your account when Paystack confirms the result. Do not submit another payment.');
            return;
        }
        const delay = statusPollDelays[statusPollAttempt++];
        statusPollTimer = window.setTimeout(function () {
            statusPollTimer = 0;
            refreshStatus();
        }, delay);
    }
    form.addEventListener('submit', submit);
    const differentAddress = document.querySelector('#shipto');
    if (differentAddress) differentAddress.addEventListener('change', syncShippingRequirements);
    syncShippingRequirements();
    if (saveButton) saveButton.addEventListener('click', saveCustomerProfile);
    if (editButton) editButton.addEventListener('click', function () {
        showEditDetails();
        setProfileStatus('Edit your details, then save again to update your account.', false);
        const firstName = form.querySelector('[data-checkout-field="first_name"]');
        if (firstName) firstName.focus();
    });
    if (statusButton) statusButton.addEventListener('click', function () {
        if (!lastOrder || !UUID_RE.test(String(lastOrder.order_id || '')) || !UUID_RE.test(String(lastOrder.transaction_id || ''))) {
            syncStatusButton();
            return;
        }
        if (!statusPollStartedAt) startStatusPolling();
        refreshStatus();
    });
    api.ready.then(function () { renderCart(); }).catch(function () { renderCart(); });
    Promise.resolve(api.backendReady).then(async function (client) {
        supabase = client;
        if (!supabase) throw new Error('Secure checkout is not available.');
        try {
            const sessionResult = await supabase.auth.getSession();
            if (sessionResult.error) setProfileStatus('Your account session could not be verified. You can still enter details for this checkout.', false);
            else await loadCustomerProfile(sessionResult.data && sessionResult.data.session);
        } catch (_) {
            setProfileStatus('Your account session could not be verified. You can still enter details for this checkout.', false);
        }
        if (supabase.auth.onAuthStateChange) {
            supabase.auth.onAuthStateChange(function (event, session) {
                if (event === 'SIGNED_IN' || event === 'SIGNED_OUT' || event === 'USER_UPDATED') {
                    window.setTimeout(function () { loadCustomerProfile(session); }, 0);
                }
            });
        }
        await loadAvailability();
        try { lastOrder = JSON.parse(window.sessionStorage.getItem(statusKey) || 'null'); } catch (_) { lastOrder = null; }
        syncStatusButton();
        if (lastOrder && UUID_RE.test(String(lastOrder.order_id || '')) && UUID_RE.test(String(lastOrder.transaction_id || ''))) {
            startStatusPolling();
            await refreshStatus();
        }
    }).catch(function () {
        availability = { ready: false, delivery_configured: false, payments_enabled: false };
        setProfileStatus('Account services are unavailable. You can still enter details for this checkout.', false);
        setSummary(0, null); updateButton();
    });
}(window, document));
