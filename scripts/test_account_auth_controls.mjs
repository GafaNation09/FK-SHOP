import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import vm from 'node:vm';

const root = resolve(new URL('..', import.meta.url).pathname);
const source = await readFile(resolve(root, 'MultiShop/js/pages/account.js'), 'utf8');

function element() {
  return {
    hidden: true, disabled: false, textContent: '', className: '', listeners: {}, attributes: {},
    addEventListener(name, callback) { this.listeners[name] = callback; },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return this.attributes[name] ?? null; },
    removeAttribute(name) { delete this.attributes[name]; },
    querySelectorAll() { return []; }
  };
}

const headerSignout = element();
const sectionLogout = element();
const guestCard = element();
const sessionCard = element();
const accountNavigation = element();
const guestCopy = element();
const sessionCopy = element();
const statusBox = element();
const bodyClasses = new Set();
const listeners = new Map();
let signoutCalls = 0;
const session = { user: { id: '11111111-2222-4333-8444-555555555555', email_confirmed_at: '2026-01-01T00:00:00Z' } };

const supabase = {
  auth: {
    async getSession() { return { data: { session }, error: null }; },
    onAuthStateChange(callback) { listeners.set('auth', callback); },
    async signOut() { signoutCalls += 1; return { error: null }; }
  },
  from() {
    const query = {
      select() { return query; },
      eq() { return query; },
      insert() { return Promise.resolve({ error: null }); },
      async maybeSingle() { return { data: null, error: null }; }
    };
    return query;
  }
};

const mapped = {
  '[data-auth-guest]': guestCard,
  '[data-auth-session]': sessionCard,
  '[data-account-navigation]': accountNavigation,
  '[data-auth-guest-copy]': guestCopy,
  '[data-auth-session-copy]': sessionCopy,
  '[data-auth-status]': statusBox,
  '[data-auth-signout]': headerSignout,
  '[data-auth-tabs]': null,
  '[data-google-auth]': null,
  '[data-google-signin]': null
};
const document = {
  body: { classList: {
    toggle(name, force) { if (force === undefined ? !bodyClasses.has(name) : force) bodyClasses.add(name); else bodyClasses.delete(name); },
    contains(name) { return bodyClasses.has(name); }
  } },
  title: 'Customer Account',
  querySelector(selector) { return mapped[selector] ?? null; },
  querySelectorAll(selector) {
    if (selector === '[data-auth-signout]') return [headerSignout, sectionLogout];
    return [];
  }
};
const window = {
  KCBF: { backendReady: Promise.resolve(supabase), authProviderSettings: Promise.resolve({}) },
  location: { search: '', origin: 'https://knitcrochetbyfaith.co.ke' },
  setTimeout(callback) { callback(); }
};

vm.runInNewContext(source, { window, document, URL, URLSearchParams, FormData, console });
await new Promise((resolve) => setTimeout(resolve, 10));

assert.equal(headerSignout.hidden, false, 'the top sign-out control is visible in an authenticated session');
assert.equal(sectionLogout.hidden, false, 'the account-section Log out control is visible in an authenticated session');
assert.equal(statusBox.hidden, true, 'the generic service setup message is cleared after sign-in');
assert.equal(bodyClasses.has('kcbf-account--signed-in'), true, 'authenticated layout state is enabled');
assert.equal(typeof sectionLogout.listeners.click, 'function', 'the account-section Log out button has a click handler');
await sectionLogout.listeners.click.call(sectionLogout);
assert.equal(signoutCalls, 1, 'the account-section Log out button calls Supabase signOut');
assert.equal(headerSignout.hidden, true, 'both logout controls hide after sign-out');
assert.equal(sectionLogout.hidden, true, 'the account-section Log out control hides after sign-out');
assert.equal(bodyClasses.has('kcbf-account--signed-in'), false, 'signed-in layout is removed after sign-out');
assert.equal(statusBox.textContent, 'You are signed out.', 'the existing signed-out confirmation is shown');
console.log('PASS: both customer logout controls share the existing Supabase sign-out flow; authenticated layout/status and sign-out cleanup verified');
