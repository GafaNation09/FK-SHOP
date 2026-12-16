import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import vm from 'node:vm';

const root = resolve(new URL('..', import.meta.url).pathname);
const source = await readFile(resolve(root, 'MultiShop/js/pages/account.js'), 'utf8');
const accountHtml = await readFile(resolve(root, 'MultiShop/account.html'), 'utf8');

function createElement(attributes = {}) {
    return {
        hidden: Boolean(attributes.hidden),
        disabled: false,
        textContent: '',
        className: '',
        values: {},
        listeners: {},
        attributes: { ...attributes },
        children: {},
        classList: { toggle() {} },
        querySelector(selector) { return this.children[selector] || null; },
        getAttribute(name) { return this.attributes[name] ?? null; },
        setAttribute(name, value) { this.attributes[name] = String(value); },
        addEventListener(name, handler) { this.listeners[name] = handler; },
        querySelectorAll(selector) { return selector === 'button[type="submit"]' ? [this.submitButton].filter(Boolean) : []; },
        reportValidity() { return true; }
    };
}

async function loadAccount({ session = null, membership = null, membershipError = null, loginSession = null, search = '', googleEnabled = false, signUpError = null, recoveryError = null, initialProfiles = [] } = {}) {
    const forms = Object.fromEntries(['signin', 'signup', 'recovery', 'update-password'].map((kind) => {
        const submitButton = createElement();
        const form = createElement({ 'data-auth-form': kind });
        form.submitButton = submitButton;
        form.values = kind === 'signin' ? { email: 'customer@example.test', password: 'correct horse battery staple' } : {};
        return [kind, form];
    }));
    const panels = ['signin', 'signup', 'recovery', 'update-password'].map((mode) => createElement({ 'data-auth-panel': mode }));
    const passwordFields = ['signin-password', 'signup-password', 'signup-confirm', 'new-password', 'new-password-confirm'].map((id) => Object.assign(createElement(), { id, type: 'password', value: 'current entered value' }));
    const passwordToggles = passwordFields.map((input) => {
        const button = createElement({ 'aria-controls': input.id, type: 'button', 'aria-label': 'Show password', 'aria-pressed': 'false' });
        button.children['[data-password-eye]'] = createElement();
        button.children['[data-password-eye-slash]'] = createElement({ hidden: true });
        return button;
    });
    const modeButtons = ['signin', 'signup', 'recovery'].map((mode) => createElement({ 'data-auth-mode': mode }));
    const guestCard = createElement({ hidden: true });
    const sessionCard = createElement({ hidden: true });
    const guestCopy = createElement({ hidden: false });
    const sessionCopy = createElement({ hidden: true });
    const modeTabs = createElement();
    const status = createElement({ hidden: true });
    const signout = createElement({ hidden: true });
    const googleAuth = createElement({ hidden: true });
    const googleButton = createElement();
    const url = new URL('https://knitcrochetbyfaith.co.ke/multishop/account.html' + search);
    const redirects = [];
    const oauthCalls = [];
    const location = {
        href: url.toString(),
        origin: url.origin,
        pathname: url.pathname,
        search: url.search,
        replace(value) { redirects.push(['replace', value]); },
        assign(value) { redirects.push(['assign', value]); }
    };
    const authCallbacks = [];
    const profiles = new Map(initialProfiles.map((profile) => [profile.user_id, { ...profile }]));
    const signUpCalls = [];
    const recoveryCalls = [];
    const client = {
        auth: {
            async getSession() { return { data: { session }, error: null }; },
            onAuthStateChange(callback) { authCallbacks.push(callback); return { data: { subscription: { unsubscribe() {} } } }; },
            async signInWithPassword() { return { data: { session: loginSession }, error: null }; },
            async signInWithOAuth(options) { oauthCalls.push(options); return { data: {}, error: null }; },
            async signUp(options) { signUpCalls.push(options); return { data: { session: null }, error: signUpError }; },
            async resetPasswordForEmail(email, options) { recoveryCalls.push({ email, options }); return { error: recoveryError }; },
            async updateUser() { return { error: null }; },
            async signOut() { return { error: null }; }
        },
        from(table) {
            const query = {
                operation: 'select', filters: {}, row: null, values: null,
                select() { this.operation = 'select'; return this; },
                insert(row) { this.operation = 'insert'; this.row = row; return this; },
                update(values) { this.operation = 'update'; this.values = values; return this; },
                eq(column, value) { this.filters[column] = value; return this; },
                is(column, value) { this.filters[column] = value; return this; },
                async maybeSingle() {
                    if (table === 'customer_profiles') return { data: profiles.get(this.filters.user_id) || null, error: null };
                    return { data: membership, error: membershipError };
                },
                then(resolve, reject) {
                    try {
                        if (table === 'customer_profiles' && this.operation === 'insert') {
                            if (profiles.has(this.row.user_id)) return Promise.resolve({ error: { code: '23505' } }).then(resolve, reject);
                            const authUser = (session && session.user) || (loginSession && loginSession.user) || {};
                            profiles.set(this.row.user_id, { ...this.row, ...(authUser.email ? { email: authUser.email } : {}) });
                        }
                        if (table === 'customer_profiles' && this.operation === 'update') {
                            const profile = profiles.get(this.filters.user_id);
                            if (profile && (this.filters.full_name === undefined || profile.full_name === this.filters.full_name)) Object.assign(profile, this.values);
                        }
                        return Promise.resolve({ error: null, data: null }).then(resolve, reject);
                    } catch (error) { return Promise.reject(error).then(resolve, reject); }
                }
            };
            return query;
        }
    };
    const selectorMap = {
        '[data-auth-tabs]': modeTabs,
        '[data-password-toggle]': passwordToggles,
        '[data-auth-guest]': guestCard,
        '[data-auth-session]': sessionCard,
        '[data-auth-guest-copy]': guestCopy,
        '[data-auth-session-copy]': sessionCopy,
        '[data-auth-status]': status,
        '[data-auth-signout]': signout,
        '[data-google-auth]': googleAuth,
        '[data-google-signin]': googleButton
    };
    const document = {
        querySelector(selector) { return selectorMap[selector] || null; },
        getElementById(id) { return passwordFields.find((input) => input.id === id) || null; },
        querySelectorAll(selector) {
            if (selector === '[data-password-toggle]') return passwordToggles;
            if (selector === '[data-auth-form]') return Object.values(forms);
            if (selector === '[data-auth-panel]') return panels;
            if (selector === '[data-auth-mode]') return modeButtons;
            if (selector === '[data-auth-signout]') return [signout];
            return [];
        }
    };
    const window = {
        location,
        history: { replaceState(state, title, value) {
            const updated = new URL(value, location.origin);
            location.href = updated.toString();
            location.search = updated.search;
            location.pathname = updated.pathname;
        } },
        setTimeout(callback) { callback(); return 0; },
        KCBF: { backendReady: Promise.resolve(client), authProviderSettings: Promise.resolve({ google: googleEnabled }) }
    };
    class FakeFormData {
        constructor(form) { this.form = form; }
        entries() { return Object.entries(this.form.values); }
    }
    const context = vm.createContext({ window, document, URL, URLSearchParams, FormData: FakeFormData, Promise, Object, Array, Boolean, String });
    vm.runInContext(source, context, { filename: 'account.js' });
    await client.auth.getSession();
    await new Promise((resolveTick) => setImmediate(resolveTick));
    return { forms, panels, passwordFields, passwordToggles, guestCard, sessionCard, guestCopy, sessionCopy, modeTabs, status, signout, googleAuth, googleButton, redirects, oauthCalls, signUpCalls, recoveryCalls, authCallbacks, location, profiles, api: window.KCBF };
}

assert.equal((accountHtml.match(/type="password"/g) || []).length, 7, 'auth forms and signed-in password management retain password inputs');
assert.equal((accountHtml.match(/data-password-toggle/g) || []).length, 5, 'every password field has a visibility button');
assert.equal((accountHtml.match(/<button[^>]*type="button"[^>]*data-password-toggle/g) || []).length, 5, 'visibility controls are non-submit buttons');
assert.equal((accountHtml.match(/class="btn btn-outline-secondary kcbf-password-toggle"[^>]*type="button"[^>]*data-password-toggle/g) || []).length, 5, 'all toggles use the compact styled native button control');
assert.equal((accountHtml.match(/aria-label="Show password" aria-pressed="false" title="Show password"/g) || []).length, 5, 'all controls start with a clear accessible name and state');
assert.equal((accountHtml.match(/data-password-eye-slash[^>]*hidden/g) || []).length, 5, 'all eye-slash icons start hidden');
const authStyles = await readFile(resolve(root, 'MultiShop/css/auth-admin.css'), 'utf8');
assert.match(authStyles, /\.kcbf-password-toggle\s*\{[^}]*min-height:\s*2\.75rem/s, 'icon button has a comfortable touch target');
assert.match(authStyles, /\.kcbf-password-toggle:focus-visible\s*\{/s, 'keyboard focus is clearly visible');
const guest = await loadAccount();
for (let index = 0; index < guest.passwordFields.length; index += 1) {
    const input = guest.passwordFields[index];
    const button = guest.passwordToggles[index];
    const value = input.value;
    assert.equal(input.type, 'password', 'passwords start hidden');
    assert.equal(button.children['[data-password-eye]'].hidden, false, 'eye icon starts visible');
    assert.equal(button.children['[data-password-eye-slash]'].hidden, true, 'eye-slash icon starts hidden');
    await button.listeners.click();
    assert.equal(input.type, 'text', 'toggle reveals only the currently entered value');
    assert.equal(input.value, value, 'visibility toggle preserves the entered value');
    assert.equal(button.children['[data-password-eye]'].hidden, true, 'eye icon hides while password is visible');
    assert.equal(button.children['[data-password-eye-slash]'].hidden, false, 'eye-slash icon appears while password is visible');
    assert.equal(button.getAttribute('aria-pressed'), 'true');
    assert.equal(button.getAttribute('aria-label'), 'Hide password');
    await button.listeners.click();
    assert.equal(input.type, 'password', 'second activation hides the password');
    assert.equal(input.value, value, 'hiding also preserves the entered value');
    assert.equal(button.children['[data-password-eye]'].hidden, false);
    assert.equal(button.children['[data-password-eye-slash]'].hidden, true);
    assert.equal(button.getAttribute('aria-label'), 'Show password');
    assert.equal(button.getAttribute('aria-pressed'), 'false');
}
const customerSession = { user: { id: 'customer-1', email_confirmed_at: '2026-01-01T00:00:00Z' } };
assert.equal(guest.guestCard.hidden, false, 'logged-out users should see the guest forms');
assert.equal(guest.sessionCard.hidden, true, 'logged-out users should not see the signed-in panel');
assert.equal(guest.signout.hidden, true, 'logged-out users should not see sign out');
assert.equal(guest.googleAuth.hidden, true, 'Google OAuth stays hidden until Supabase confirms the provider is enabled');
assert.match(guest.status.textContent, /Email confirmation is required/);
assert.doesNotMatch(guest.status.textContent, /verified SMTP sender/, 'startup status should not claim SMTP is missing from a client-side check');

const rateLimitedSignup = await loadAccount({ signUpError: { message: 'Email rate limit exceeded' } });
rateLimitedSignup.forms.signup.values = { email: 'customer@example.test', password: 'A sufficiently long password!', confirmPassword: 'A sufficiently long password!', fullName: 'Test Customer' };
await rateLimitedSignup.forms.signup.listeners.submit({ preventDefault() {} });
assert.match(rateLimitedSignup.status.textContent, /provider rate limit was reached/);

const unauthorizedRecovery = await loadAccount({ recoveryError: { message: 'Email address not authorized' } });
unauthorizedRecovery.forms.recovery.values = { email: 'customer@example.test' };
await unauthorizedRecovery.forms.recovery.listeners.submit({ preventDefault() {} });
assert.match(unauthorizedRecovery.status.textContent, /default email service does not authorize this recipient/);

const smtpRecovery = await loadAccount({ recoveryError: { message: 'SMTP connection failed' } });
smtpRecovery.forms.recovery.values = { email: 'customer@example.test' };
await smtpRecovery.forms.recovery.listeners.submit({ preventDefault() {} });
assert.match(smtpRecovery.status.textContent, /could not send this email through SMTP/);

const signupRedirect = await loadAccount();
signupRedirect.forms.signup.values = { email: 'customer@example.test', password: 'A sufficiently long password!', confirmPassword: 'A sufficiently long password!', fullName: 'Test Customer' };
await signupRedirect.forms.signup.listeners.submit({ preventDefault() {} });
assert.equal(signupRedirect.signUpCalls[0].options.emailRedirectTo, 'https://knitcrochetbyfaith.co.ke/multishop/account.html?confirmed=1', 'signup confirmation must target the production account callback');
assert.doesNotMatch(signupRedirect.signUpCalls[0].options.emailRedirectTo, /localhost|127\.0\.0\.1/);
assert.match(signupRedirect.status.textContent, /does not confirm that the email was delivered/i, 'accepted signup must not be reported as proven delivery');

const recoveryRedirect = await loadAccount();
recoveryRedirect.forms.recovery.values = { email: 'customer@example.test' };
await recoveryRedirect.forms.recovery.listeners.submit({ preventDefault() {} });
assert.equal(recoveryRedirect.recoveryCalls[0].options.redirectTo, 'https://knitcrochetbyfaith.co.ke/multishop/account.html?flow=recovery', 'password recovery must target the production account callback');
assert.doesNotMatch(recoveryRedirect.recoveryCalls[0].options.redirectTo, /localhost|127\.0\.0\.1/);
assert.match(recoveryRedirect.status.textContent, /does not confirm email delivery/i, 'accepted recovery must not be reported as proven delivery');

const googleGuest = await loadAccount({ googleEnabled: true, search: '?returnTo=%2Fmultishop%2Fdetail.html%3Fproduct%3Dwoven-bag' });
assert.equal(googleGuest.googleAuth.hidden, false, 'Google OAuth is offered when the provider is enabled');
await googleGuest.googleButton.listeners.click();
assert.equal(googleGuest.oauthCalls[0].provider, 'google');
const googleCallback = new URL(googleGuest.oauthCalls[0].options.redirectTo);
assert.equal(googleCallback.origin + googleCallback.pathname, 'https://knitcrochetbyfaith.co.ke/multishop/account.html');
assert.equal(googleCallback.searchParams.get('oauth'), 'google');
assert.equal(googleCallback.searchParams.get('returnTo'), 'https://knitcrochetbyfaith.co.ke/multishop/detail.html?product=woven-bag', 'OAuth must preserve only the validated same-origin product destination');
assert.equal(googleGuest.oauthCalls[0].options.queryParams.prompt, 'select_account');

const unsafeReturn = await loadAccount({ googleEnabled: true, search: '?returnTo=https%3A%2F%2Fevil.example%2Fsteal' });
await unsafeReturn.googleButton.listeners.click();
assert.equal(new URL(unsafeReturn.oauthCalls[0].options.redirectTo).searchParams.has('returnTo'), false, 'OAuth must discard external return URLs');

const backendSource = await readFile(resolve(root, 'MultiShop/js/backend.js'), 'utf8');
assert.match(backendSource, /persistSession:\s*true/);
assert.match(backendSource, /autoRefreshToken:\s*true/);
assert.match(backendSource, /detectSessionInUrl:\s*true/);

const oauthFailure = await loadAccount({ search: '?oauth=google&error=access_denied&error_description=cancelled' });
assert.match(oauthFailure.status.textContent, /Google sign-in was canceled or could not be completed/);

const confirmationLinkFailure = await loadAccount({ search: '?confirmed=1&error=access_denied&error_code=otp_expired&error_description=expired' });
assert.match(confirmationLinkFailure.status.textContent, /confirmation link is invalid or expired/i);
assert.doesNotMatch(confirmationLinkFailure.status.textContent, /Google sign-in/);

const recoveryLinkFailure = await loadAccount({ search: '?flow=recovery&error=access_denied&error_code=otp_expired&error_description=expired' });
assert.match(recoveryLinkFailure.status.textContent, /recovery link is invalid or expired/i);
assert.doesNotMatch(recoveryLinkFailure.status.textContent, /Google sign-in/);
assert.equal(recoveryLinkFailure.panels.find((panel) => panel.getAttribute('data-auth-panel') === 'recovery').hidden, false, 'a failed recovery link must return to recovery mode');

const googleCustomerSession = { user: { id: 'google-customer', email: 'google@example.test', email_confirmed_at: '2026-01-01T00:00:00Z', user_metadata: { full_name: 'Google Customer', avatar_url: 'https://images.example/avatar.png' }, identities: [{ provider: 'google', identity_data: { name: 'Google Customer' } }] } };
const oauthSuccess = await loadAccount({ session: googleCustomerSession, search: '?oauth=google' });
assert.match(oauthSuccess.status.textContent, /Google sign-in succeeded/);
assert.equal(oauthSuccess.location.search, '', 'successful OAuth callback parameters should be removed after processing');
assert.equal(oauthSuccess.profiles.size, 1, 'first Google sign-in should create exactly one profile keyed to the Auth user');
assert.equal(oauthSuccess.profiles.get('google-customer').full_name, 'Google Customer');
assert.equal(oauthSuccess.profiles.get('google-customer').email, 'google@example.test');
await oauthSuccess.api.ensureCustomerProfile(googleCustomerSession.user);
assert.equal(oauthSuccess.profiles.size, 1, 'repeated profile assurance must not duplicate the customer');
const existingProfile = await loadAccount({ session: { user: { ...customerSession.user, email: 'existing@example.test', user_metadata: { full_name: 'New Provider Name' } } }, initialProfiles: [{ user_id: 'customer-1', full_name: 'Existing Customer Name', email: 'existing@example.test' }] });
assert.equal(existingProfile.profiles.get('customer-1').full_name, 'Existing Customer Name', 'existing profile details must not be overwritten by provider metadata');
assert.equal(existingProfile.profiles.size, 1, 'existing email/password customer must keep the single user-id profile');

const customer = await loadAccount({ session: customerSession, search: '?returnTo=%2Fmultishop%2Fadmin%2F' });
assert.equal(customer.guestCard.hidden, true, 'a signed-in customer should not see sign-in/signup tabs');
assert.equal(customer.sessionCard.hidden, false, 'a signed-in customer should see the customer session panel');
assert.equal(customer.signout.hidden, false, 'a signed-in customer should be able to sign out');
assert.equal(customer.redirects.length, 0, 'a customer must never be routed to an admin return target');

const adminSession = { user: { id: 'admin-1', email_confirmed_at: '2026-01-01T00:00:00Z' } };
const admin = await loadAccount({ session: adminSession, membership: { role: 'super_admin', status: 'active' } });
assert.deepEqual(admin.redirects, [['replace', 'https://knitcrochetbyfaith.co.ke/multishop/admin/']], 'an active administrator session should route directly to the dashboard');

const unconfirmedAdmin = await loadAccount({ session: { user: { id: 'unconfirmed-admin' } }, membership: { role: 'super_admin', status: 'active' } });
assert.equal(unconfirmedAdmin.redirects.length, 0, 'an unconfirmed identity must not route to the admin dashboard');
assert.equal(unconfirmedAdmin.guestCard.hidden, false, 'an unconfirmed identity should be returned to the normal account forms');
assert.equal(unconfirmedAdmin.signout.hidden, false, 'an unconfirmed session should still be able to sign out');
assert.equal(unconfirmedAdmin.profiles.size, 0, 'unconfirmed accounts must not trigger profile writes through the browser fallback');

const adminLogin = await loadAccount({ membership: { role: 'admin', status: 'active' }, loginSession: adminSession });
await adminLogin.forms.signin.listeners.submit({ preventDefault() {} });
assert.deepEqual(adminLogin.redirects, [['replace', 'https://knitcrochetbyfaith.co.ke/multishop/admin/']], 'an administrator signing in through the customer form should route to the dashboard');

const recovering = await loadAccount({ session: customerSession, search: '?flow=recovery' });
assert.equal(recovering.guestCard.hidden, false, 'password-recovery form must remain visible in recovery mode');
assert.equal(recovering.modeTabs.hidden, true, 'recovery mode should not offer other auth tabs');
assert.equal(recovering.panels.find((panel) => panel.getAttribute('data-auth-panel') === 'update-password').hidden, false, 'the reset form should be selected after a valid recovery session');
recovering.forms['update-password'].values = { password: 'new secure password 123', confirmPassword: 'new secure password 123' };
await recovering.forms['update-password'].listeners.submit({ preventDefault() {} });
assert.equal(recovering.location.search, '', 'successful password reset should remove the consumed recovery query marker');
assert.equal(recovering.guestCard.hidden, true, 'successful password reset should leave the user in the signed-in state');

const roleLookupFailure = await loadAccount({ session: adminSession, membershipError: { code: 'NETWORK_ERROR' } });
assert.equal(roleLookupFailure.guestCard.hidden, true, 'role lookup failure must not reveal auth forms for a signed-in session');
assert.equal(roleLookupFailure.sessionCard.hidden, false, 'role lookup failure must fail closed to the generic customer session view');
assert.equal(roleLookupFailure.redirects.length, 0, 'role lookup failure must not grant administrator routing');

console.log('PASS: guest/signed-in/recovery states and confirmed active-admin routing');
