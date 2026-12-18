(function (window, document) {
  'use strict';
  const api = window.KCBF || {};
  const form = document.querySelector('[data-contact-form]');
  const status = document.querySelector('[data-contact-status]');
  if (!form) return;
  function setStatus(message, kind) {
    if (!status) return;
    status.hidden = !message;
    status.textContent = message;
    status.className = 'alert ' + (kind === 'success' ? 'alert-success' : kind === 'error' ? 'alert-danger' : 'alert-info');
  }
  form.addEventListener('submit', async function (event) {
    event.preventDefault();
    if (!form.reportValidity()) return;
    const submit = form.querySelector('button[type="submit"]');
    if (submit) { submit.disabled = true; submit.setAttribute('aria-busy', 'true'); }
    setStatus('Sending your message…', 'info');
    try {
      const client = api.supabase || (api.getSupabase && await api.getSupabase());
      if (!client) throw new Error('Contact service is unavailable.');
      const values = Object.fromEntries(new FormData(form).entries());
      const result = await client.from('contact_submissions').insert({
        full_name: String(values.full_name || '').trim(),
        email: String(values.email || '').trim().toLowerCase(),
        telephone: String(values.telephone || '').trim() || null,
        enquiry_type: String(values.enquiry_type || 'general'),
        message: String(values.message || '').trim(),
        status: 'new'
      });
      if (result.error) throw result.error;
      form.reset();
      setStatus('Message received successfully. The store team will review your enquiry.', 'success');
    } catch (_) {
      setStatus('Submission failed; please try again or use the email and phone links shown on this page.', 'error');
    } finally {
      if (submit) { submit.disabled = false; submit.removeAttribute('aria-busy'); }
    }
  });
})(window, document);
