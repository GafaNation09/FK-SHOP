/* Knit&Crochet by Faith — page-level settings placeholders and truthful form feedback. */
(function (window, document) {
    'use strict';

    const api = window.KCBF;
    if (!api) return;

    function phoneHref(value) {
        const source = String(value || '').trim();
        const digits = source.replace(/\D/g, '');
        if (digits.length === 10 && digits.charAt(0) === '0') return 'tel:+254' + digits.slice(1);
        if (digits.length === 12 && digits.slice(0, 3) === '254') return 'tel:+' + digits;
        if (source.charAt(0) === '+' && digits.length >= 8 && digits.length <= 15) return 'tel:+' + digits;
        return digits.length >= 7 && digits.length <= 15 ? 'tel:' + digits : '';
    }

    api.ready.then(function (data) {
        if (!data.settings) return;
        const settings = data.settings;
        const fields = {
            telephone: settings.contact && settings.contact.telephone,
            email: settings.contact && settings.contact.email,
            physicalAddress: settings.contact && settings.contact.physical_address
        };
        document.querySelectorAll('[data-business-field]').forEach(function (element) {
            const value = fields[element.getAttribute('data-business-field')];
            if (typeof value === 'string' && value.trim()) {
                element.textContent = value;
                element.removeAttribute('data-placeholder');
                if (element.getAttribute('data-business-field') === 'email' && element.tagName === 'A') {
                    element.setAttribute('href', 'mailto:' + value.trim());
                }
            }
        });
        const telephoneHref = phoneHref(fields.telephone);
        if (telephoneHref) document.querySelectorAll('[data-business-phone-link]').forEach(function (element) {
            element.setAttribute('href', telephoneHref);
        });
    });

    document.querySelectorAll('[data-not-connected-form]').forEach(function (form) {
        form.addEventListener('submit', function (event) {
            event.preventDefault();
            const status = form.querySelector('[data-form-status]');
            if (status) {
                status.hidden = false;
                status.textContent = form.getAttribute('data-not-connected-form') ||
                    'This form is not connected yet. No information was sent or saved.';
            }
        });
    });

    document.querySelectorAll('[data-unconfigured-social], [data-disabled-feature]').forEach(function (link) {
        link.addEventListener('click', function (event) {
            event.preventDefault();
        });
        link.setAttribute('aria-disabled', 'true');
        link.setAttribute('tabindex', '-1');
    });
}(window, document));
