import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import vm from 'node:vm';

const root = resolve(new URL('..', import.meta.url).pathname);
const source = await readFile(resolve(root, 'MultiShop/js/pages/customer-account.js'), 'utf8');
const accountHtml = await readFile(resolve(root, 'MultiShop/account.html'), 'utf8');
assert.match(accountHtml, /data-account-notification-count/, 'customer inbox must show an unread count');
assert.match(accountHtml, /data-account-notifications-open[^>]*aria-label="Open notifications"/, 'a visible customer notification shortcut must be present in the account heading');
assert.match(accountHtml, /data-account-notifications-delete-all/, 'customer inbox must expose bulk deletion');
assert.match(source, /\.eq\('recipient_user_id', userId\)[\s\S]*?\.is\('deleted_at', null\)/, 'notification reads must be filtered to the signed-in recipient');
assert.match(source, /soft_delete_user_notifications', \{ p_notification_id: id \}/, 'single notification delete must use the owner-checked RPC');
assert.match(source, /soft_delete_user_notifications', \{ p_notification_id: null \}/, 'bulk notification delete must use the owner-checked RPC');
const userId = '11111111-2222-4333-8444-555555555555';
const foreignUserId = '99999999-8888-4777-8666-555555555555';
const ownedOrderId = '22222222-3333-4444-8555-666666666666';
const foreignOrderId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function element(tag = 'div') {
  const classes = new Set();
  return {
    tag, value: '', textContent: '', className: '', children: [], listeners: {}, attributes: {},
    disabled: false, hidden: false, type: '', href: '', src: '', alt: '',
    classList: {
      toggle(name, force) { if (force === undefined ? !classes.has(name) : force) classes.add(name); else classes.delete(name); },
      contains(name) { return classes.has(name); }
    },
    appendChild(child) { this.children.push(child); return child; },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    closest(selector) {
      if (selector === '.kcbf-account-feature') return this.featureParent || null;
      if (selector.includes('data-notification-read') || selector.includes('data-notification-delete')) {
        return this.hasAttribute('data-notification-read') || this.hasAttribute('data-notification-delete') ? this : null;
      }
      return null;
    },
    addEventListener(name, callback) { this.listeners[name] = callback; },
    querySelectorAll() { return this.submitButtons || []; },
    querySelector(selector) { return (this.queryMap || {})[selector] || null; },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return this.attributes[name] ?? null; },
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name); },
    removeAttribute(name) { delete this.attributes[name]; },
    focus() { this.focused = true; },
    reportValidity() { return true; },
    reset() { this.wasReset = true; if (this.resetFields) this.resetFields.forEach((field) => { field.value = ''; }); }
  };
}

const profileForm = element('form');
const emailForm = element('form');
const addressForm = element('form');
const passwordForm = element('form');
emailForm.emailValue = 'new-customer@example.com';
const profileSubmit = element('button');
const emailSubmit = element('button');
const addressSubmit = element('button');
const passwordSubmit = element('button');
profileForm.submitButtons = [profileSubmit];
emailForm.submitButtons = [emailSubmit];
addressForm.submitButtons = [addressSubmit];
passwordForm.submitButtons = [passwordSubmit];
const nameInput = element('input');
const telephoneInput = element('input');
const currentEmail = element('input');
const profileStatus = element('p');
const emailStatus = element('p');
const addressStatus = element('p');
const passwordStatus = element('p');
const orderHistory = element('div');
const orderDetail = element('div');
const orderMore = element('button');
const addressPreview = element('div');
const addressInputs = {};
['recipient_name', 'address_line_1', 'address_line_2', 'city', 'county', 'postal_code', 'delivery_instructions', 'country'].forEach((name) => {
  addressInputs[name] = element(name === 'delivery_instructions' ? 'textarea' : 'input');
  addressInputs[name].attributes['data-address-field'] = name;
});
addressForm.queryMap = Object.fromEntries(Object.entries(addressInputs).map(([name, field]) => [`[data-address-field="${name}"]`, field]));
const newPassword = element('input');
const confirmPassword = element('input');
passwordForm.queryMap = { '[data-password-new]': newPassword, '[data-password-confirm]': confirmPassword };
passwordForm.resetFields = [newPassword, confirmPassword];
const sectionButtons = ['personal', 'orders', 'address', 'payment', 'password', 'notifications'].map((name) => {
  const button = element('button'); button.attributes['data-account-section'] = name; return button;
});
const accountNavigation = element('aside');
const accountMenuToggle = element('button');
accountMenuToggle.attributes['aria-expanded'] = 'false';
const notificationShortcut = element('button');
notificationShortcut.hidden = true;
const navigationNotificationCount = element('span');
const shortcutNotificationCount = element('span');
const notificationCounts = [navigationNotificationCount, shortcutNotificationCount];
const notificationList = element('div');
const notificationStatus = element('p');
const notificationDeleteAll = element('button');
const notificationRefresh = element('button');
const accountFeatureImage = element('img');
const sectionPanels = ['personal', 'orders', 'address', 'payment', 'password', 'notifications'].map((name) => {
  const panel = element('section'); panel.attributes['data-account-panel'] = name; return panel;
});
const elements = new Map([
  ['[data-customer-profile-form]', profileForm], ['[data-customer-email-form]', emailForm],
  ['[data-customer-address-form]', addressForm], ['[data-customer-password-form]', passwordForm],
  ['[data-order-history]', orderHistory], ['[data-order-detail]', orderDetail],
  ['[data-order-load-more]', orderMore], ['[data-profile-status]', profileStatus],
  ['[data-email-status]', emailStatus], ['[data-address-status]', addressStatus],
  ['[data-password-status]', passwordStatus], ['[data-address-preview]', addressPreview],
  ['#customer-full-name', nameInput], ['#customer-telephone', telephoneInput],
  ['#customer-current-email', currentEmail], ['[data-account-navigation]', accountNavigation],
  ['[data-account-menu-toggle]', accountMenuToggle], ['[data-account-feature-image]', accountFeatureImage],
  ['[data-account-notifications-open]', notificationShortcut],
  ['[data-account-notification-list]', notificationList], ['[data-account-notifications-status]', notificationStatus],
  ['[data-account-notifications-delete-all]', notificationDeleteAll],
  ['[data-account-notifications-refresh]', notificationRefresh]
]);
const document = {
  title: 'My Account | Knit&Crochet by Faith',
  querySelector(selector) { return elements.get(selector) || null; },
  querySelectorAll(selector) {
    if (selector === '[data-account-section]' || selector === '[data-account-navigation] [data-account-section]') return sectionButtons;
    if (selector === '[data-account-panel]') return sectionPanels;
    if (selector === '[data-account-notification-count]') return notificationCounts;
    return [];
  },
  listeners: {},
  addEventListener(name, callback) { this.listeners[name] = callback; },
  createElement(tag) { return element(tag); },
  createTextNode(text) { const textNode = element('#text'); textNode.textContent = String(text); return textNode; }
};

const statusHistory = [
  { id: 'history-2', previous_status: 'confirmed', new_status: 'ready_for_dispatch', created_at: '2026-11-15T11:00:00.000Z' },
  { id: 'history-1', previous_status: 'pending', new_status: 'confirmed', created_at: '2026-11-15T10:05:00.000Z' }
];
const order = {
  id: ownedOrderId, user_id: userId, order_reference: 'KCBF-2026-001', order_status: 'ready_for_dispatch',
  payment_status: 'paid', currency_code: 'KES', subtotal_kes: 1180, delivery_fee_kes: 70, total_kes: 1250,
  shipping_address: { recipient_name: 'Customer One', address_line_1: '1 Market Road', city: 'Nairobi', county: 'Nairobi City', country: 'KE' },
  created_at: '2026-11-15T10:00:00.000Z',
  order_items: [{ id: 'item-1', product_name: 'Crochet pouch', product_slug: 'crochet-pouch', photo_url: 'https://images.example/pouch.webp', quantity: 1, unit_price_kes: 1180, line_total_kes: 1180, selected_options: { availability_type: 'made_to_order' } }],
  payment_transactions: [{ id: 'payment-1', status: 'paid', amount_kes: 1250, provider: 'ProwlPay M-Pesa STK', provider_reference: 'PWL-123', provider_transaction_id: 'TX-456', mpesa_receipt: 'QW123XYZ', created_at: '2026-11-15T10:01:00.000Z', updated_at: '2026-11-15T10:03:00.000Z' }],
  order_status_history: statusHistory
};
const foreignOrder = { ...order, id: foreignOrderId, user_id: foreignUserId, order_reference: 'PRIVATE-OTHER-CUSTOMER' };
const oldOrders = Array.from({ length: 24 }, (_, i) => ({
  ...order,
  id: '33333333-3333-4333-8333-' + String(i + 1).padStart(12, '0'),
  order_reference: 'KCBF-OLD-' + String(i + 1).padStart(2, '0'),
  created_at: new Date(Date.parse(order.created_at) - (i + 1) * 86400000).toISOString(),
  order_items: [], payment_transactions: [], order_status_history: []
}));
const oldestOrder = { ...order, id: '44444444-4444-4444-8444-444444444444', order_reference: 'KCBF-2025-OLD', created_at: '2025-10-01T09:00:00.000Z', order_items: [], payment_transactions: [], order_status_history: [] };
const allOrders = [order, ...oldOrders, oldestOrder, foreignOrder];
const profile = {
  full_name: 'Customer One', telephone: '0186030515',
  checkout_shipping_address: { country: 'KE', recipient_name: 'Customer One', address_line_1: '1 Market Road', city: 'Nairobi', county: 'Nairobi City' }
};
const writes = [];
const queries = [];
const authUpdates = [];
let authStateCallback = null;
const currentUser = { id: userId, email: 'customer@example.com', email_confirmed_at: '2026-01-01T00:00:00Z', user_metadata: { full_name: 'Customer One' } };
const notificationIdUnread = '55555555-6666-4777-8888-999999999999';
const notificationIdRead = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const notificationIdForeign = '77777777-8888-4999-8aaa-bbbbbbbbbbbb';
const notificationRows = [
  { id: notificationIdUnread, recipient_user_id: userId, notification_type: 'order_update', title: 'Order update', message: '<script>steal()</script> Your order is ready.', link: '/multishop/account.html?section=orders&order=' + ownedOrderId, delivery_status: 'delivered', delivered_at: '2026-11-15T10:05:00.000Z', read_at: null, deleted_at: null, created_at: '2026-11-15T10:05:00.000Z' },
  { id: notificationIdRead, recipient_user_id: userId, notification_type: 'announcement', title: 'Store notice', message: 'A saved message.', link: 'https://attacker.example/collect', delivery_status: 'delivered', delivered_at: '2026-11-14T10:05:00.000Z', read_at: '2026-11-14T10:10:00.000Z', deleted_at: null, created_at: '2026-11-14T10:05:00.000Z' },
  { id: notificationIdForeign, recipient_user_id: foreignUserId, notification_type: 'private', title: 'PRIVATE OTHER ACCOUNT', message: 'This must never be shown.', link: '/multishop/account.html', delivery_status: 'delivered', delivered_at: '2026-11-13T10:05:00.000Z', read_at: null, deleted_at: null, created_at: '2026-11-13T10:05:00.000Z' }
];
const notificationMutations = [];
const notificationRpcCalls = [];
let notificationFetchFails = false;

class Query {
  constructor(table) { this.table = table; this.filters = []; this.rangeArgs = null; this.limitValue = null; this.operation = 'select'; queries.push(this); }
  select(columns, options) { this.columns = columns; this.selectOptions = options || {}; return this; }
  eq(column, value) { this.filters.push([column, value]); return this; }
  is(column, value) { this.filters.push([column, value]); return this; }
  order(column, options) { this.orderBy = [column, options]; return this; }
  range(start, end) { this.rangeArgs = [start, end]; return this; }
  limit(value) { this.limitValue = value; return this; }
  update(values) { this.operation = 'update'; this.updateValues = values; return this; }
  upsert(values, options) { writes.push({ table: this.table, values, options }); return Promise.resolve({ error: null }); }
  async maybeSingle() {
    if (this.table === 'customer_profiles') return { data: profile, error: null };
    if (this.table === 'orders') {
      const matches = allOrders.filter((row) => this.filters.every(([column, value]) => row[column] === value));
      return { data: matches[0] || null, error: null };
    }
    return { data: null, error: null };
  }
  then(resolve, reject) {
    const result = Promise.resolve().then(() => {
      if (this.table === 'user_notifications') {
        if (notificationFetchFails) return { data: null, count: 0, error: new Error('offline') };
        let rows = notificationRows.filter((row) => this.filters.every(([column, value]) => row[column] === value));
        if (this.operation === 'update') {
          const updated = rows.map((row) => { Object.assign(row, this.updateValues); return row; });
          notificationMutations.push({ values: this.updateValues, filters: this.filters.slice() });
          return { data: updated, error: null };
        }
        if (this.selectOptions.head) return { data: null, count: rows.length, error: null };
        if (this.orderBy && this.orderBy[0] === 'created_at') rows = rows.slice().sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
        if (this.limitValue !== null) rows = rows.slice(0, this.limitValue);
        return { data: rows, error: null };
      }
      if (this.table !== 'orders') return { data: [], error: null };
      const ownerFilter = this.filters.find(([column]) => column === 'user_id');
      let rows = allOrders.filter((row) => !ownerFilter || row.user_id === ownerFilter[1]);
      if (this.orderBy && this.orderBy[0] === 'created_at') rows = rows.slice().sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
      if (this.rangeArgs) rows = rows.slice(this.rangeArgs[0], this.rangeArgs[1] + 1);
      return { data: rows, error: null };
    });
    return result.then(resolve, reject);
  }
}
const client = {
  from(table) { return new Query(table); },
  async rpc(name, args) {
    notificationRpcCalls.push({ name, args });
    if (name === 'soft_delete_user_notifications') {
      const targetId = args.p_notification_id;
      notificationRows.forEach((row) => {
        if (row.recipient_user_id === currentUser.id && row.deleted_at === null && (targetId === null || row.id === targetId)) row.deleted_at = new Date().toISOString();
      });
      return { data: null, error: null };
    }
    return { data: null, error: null };
  },
  auth: {
    async getSession() { return { data: { session: { user: currentUser } }, error: null }; },
    onAuthStateChange(callback) { authStateCallback = callback; return { data: { subscription: { unsubscribe() {} } } }; },
    async updateUser(value) { authUpdates.push(value); return { data: { user: currentUser }, error: null }; }
  }
};
class FormDataMock {
  constructor(form) { this.form = form; }
  get(name) { return name === 'email' ? this.form.emailValue : null; }
}
const window = {
  KCBF: { backendReady: Promise.resolve(client) },
  location: { origin: 'https://knitcrochetbyfaith.co.ke', href: 'https://knitcrochetbyfaith.co.ke/multishop/account.html', search: '' },
  history: { replaceState(_state, _title, url) { const parsed = new URL(url); window.location.href = parsed.href; window.location.search = parsed.search; } },
  setTimeout(callback) { callback(); return 1; },
  setInterval(callback) { this.pollCallback = callback; return 1; },
  listeners: {},
  addEventListener(name, callback) { this.listeners[name] = callback; },
  matchMedia() { return { matches: false }; }
};
const context = vm.createContext({ window, document, FormData: FormDataMock, Intl, Date, Number, String, Promise, URL, URLSearchParams, Array, Set, Object, Boolean, Math, RegExp, console });
vm.runInContext(source, context, { filename: 'customer-account.js' });
for (let tick = 0; tick < 6; tick += 1) await new Promise((resolveTick) => setImmediate(resolveTick));

function textTree(n) { return String(n.textContent || '') + (n.children || []).map(textTree).join(''); }
function allDescendants(n) { return [n, ...(n.children || []).flatMap(allDescendants)]; }
function firstWithAttr(n, name, value) { return allDescendants(n).find((child) => child.attributes && child.attributes[name] === value); }
async function flushAsyncWork() { for (let tick = 0; tick < 5; tick += 1) await new Promise((resolveTick) => setImmediate(resolveTick)); }

assert.equal(currentEmail.value, 'customer@example.com');
assert.equal(nameInput.value, 'Customer One');
assert.equal(telephoneInput.value, '0186030515');
assert.equal(addressInputs.address_line_1.value, '1 Market Road');
assert.equal(sectionPanels.find((panel) => panel.attributes['data-account-panel'] === 'personal').hidden, false);
assert.equal(sectionPanels.find((panel) => panel.attributes['data-account-panel'] === 'orders').hidden, true);
assert.equal(notificationShortcut.hidden, false, 'the customer notification shortcut must appear after sign-in');
assert.equal(shortcutNotificationCount.hidden, false, 'the shortcut must expose an unread badge when notifications are unread');
assert.equal(shortcutNotificationCount.textContent, '1');
assert.equal(navigationNotificationCount.textContent, '1', 'the shortcut and account navigation badges must match');
assert.ok(queries.filter((query) => query.table === 'user_notifications').every((query) => query.filters.some(([column, value]) => column === 'recipient_user_id' && value === userId)), 'all notification read/count queries must be recipient-scoped');
accountMenuToggle.listeners.click();
assert.equal(accountNavigation.classList.contains('is-open'), true, 'the account menu should open on activation');
assert.equal(accountMenuToggle.getAttribute('aria-expanded'), 'true');
sectionButtons.find((button) => button.attributes['data-account-section'] === 'orders').listeners.click();
assert.equal(accountNavigation.classList.contains('is-open'), false, 'selecting an account section should close the mobile menu');
assert.equal(accountMenuToggle.getAttribute('aria-expanded'), 'false');
accountMenuToggle.listeners.click();
document.listeners.keydown({ key: 'Escape' });
assert.equal(accountNavigation.classList.contains('is-open'), false, 'Escape should close the menu');
assert.equal(accountMenuToggle.focused, true, 'Escape should return focus to the menu button');

notificationFetchFails = true;
notificationShortcut.listeners.click();
await flushAsyncWork();
assert.equal(sectionPanels.find((panel) => panel.attributes['data-account-panel'] === 'notifications').hidden, false, 'the persistent bell must open the real notifications section');
assert.equal(notificationStatus.textContent, 'Notifications could not be loaded. Refresh and try again.', 'fetch failure must be communicated clearly');
assert.equal(shortcutNotificationCount.textContent, '1', 'a temporary load failure must preserve the last known unread count');
notificationFetchFails = false;
await notificationRefresh.listeners.click();
assert.equal(notificationList.children.length, 2, 'refresh must load the persistent records for the signed-in customer');
assert.match(textTree(notificationStatus), /Showing your latest 2 notifications/);
assert.doesNotMatch(textTree(notificationList), /PRIVATE OTHER ACCOUNT/, 'another recipient’s notification must never render');
const safeNotification = firstWithAttr(notificationList, 'data-notification-id', notificationIdUnread);
assert.ok(safeNotification);
const safeOrderLink = allDescendants(safeNotification).find((child) => child.tag === 'a');
assert.equal(safeOrderLink.href, '/multishop/account.html?section=orders&order=' + ownedOrderId, 'related order links must stay on the first-party account route');
assert.equal(allDescendants(notificationList).filter((child) => child.tag === 'script').length, 0, 'notification message text must not be interpreted as HTML');
assert.match(textTree(safeNotification), /<script>steal\(\)<\/script>/, 'untrusted notification markup should remain inert text');
assert.equal(allDescendants(notificationList).filter((child) => child.tag === 'a').length, 1, 'external or unsafe notification destinations must not be rendered as links');

const markRead = firstWithAttr(notificationList, 'data-notification-read', notificationIdUnread);
await notificationList.listeners.click({ target: markRead });
assert.ok(notificationRows.find((row) => row.id === notificationIdUnread).read_at, 'Mark as read must persist a read timestamp');
assert.equal(notificationMutations.length, 1);
assert.ok(notificationMutations[0].filters.some(([column, value]) => column === 'recipient_user_id' && value === userId), 'read updates must include an explicit recipient filter');
assert.equal(shortcutNotificationCount.hidden, true, 'reading the last unread notification must clear both badges');

const deleteOne = firstWithAttr(notificationList, 'data-notification-delete', notificationIdRead);
await notificationList.listeners.click({ target: deleteOne });
assert.ok(notificationRows.find((row) => row.id === notificationIdRead).deleted_at, 'single delete must soft-delete the selected owned notification');
assert.equal(notificationRows.find((row) => row.id === notificationIdForeign).deleted_at, null, 'single delete must not alter another account’s notification');
assert.ok(notificationRpcCalls.some((call) => call.name === 'soft_delete_user_notifications' && call.args.p_notification_id === notificationIdRead));

notificationDeleteAll.disabled = false;
await notificationDeleteAll.listeners.click();
assert.ok(notificationRows.find((row) => row.id === notificationIdUnread).deleted_at, 'Delete All must use the persistent owner-scoped deletion RPC');
assert.equal(notificationRows.find((row) => row.id === notificationIdForeign).deleted_at, null, 'Delete All must leave every other recipient untouched');
assert.ok(notificationRpcCalls.some((call) => call.name === 'soft_delete_user_notifications' && call.args.p_notification_id === null));
assert.equal(notificationList.children.length, 0, 'Delete All must reload the actual empty inbox');
assert.match(notificationStatus.textContent, /No notifications yet/);
assert.equal(notificationDeleteAll.disabled, true, 'Delete All must disable when the inbox is empty');
assert.ok(queries.filter((query) => query.table === 'user_notifications').every((query) => query.filters.some(([column, value]) => column === 'recipient_user_id' && value === userId)), 'notification mutations and reads must never use an unscoped list query');

assert.equal(orderHistory.children.length, 25, 'the first page should show 25 of the customer’s orders');
assert.equal(orderMore.hidden, false, 'older orders should be retrievable with pagination');
assert.ok(queries.filter((query) => query.table === 'orders').every((query) => query.filters.some(([column, value]) => column === 'user_id' && value === userId)), 'every order query must explicitly scope to the signed-in user');
assert.doesNotMatch(textTree(orderHistory), /PRIVATE-OTHER-CUSTOMER/);

const openButton = firstWithAttr(orderHistory, 'data-order-open', ownedOrderId);
assert.ok(openButton, 'an order must expose a clickable details/tracking control');
await openButton.listeners.click();
await new Promise((resolveTick) => setImmediate(resolveTick));
const details = textTree(orderDetail);
assert.match(details, /Crochet pouch/);
assert.match(details, /KES\s?1,180/);
assert.match(details, /KES\s?70/);
assert.match(details, /KES\s?1,250/);
assert.match(details, /1 Market Road/);
assert.match(details, /Paid/);
assert.match(details, /QW123XYZ/);
assert.match(details, /PWL-123/);
assert.match(details, /Made to order/);
assert.match(details, /Order placed/);
assert.match(details, /Status updated: Accepted/);
assert.match(details, /Status updated: Ready for dispatch or collection/);
assert.match(details, /11\/15\/2026/);
assert.equal(orderDetail.hidden, false);
assert.match(window.location.search, /order=/, 'the selected order should be deep-linkable in the account page');

await orderMore.listeners.click();
await new Promise((resolveTick) => setImmediate(resolveTick));
assert.equal(orderHistory.children.length, 26, 'Load older orders should append the next page');
assert.match(textTree(orderHistory), /KCBF-2025-OLD/);

nameInput.value = 'Updated Customer';
telephoneInput.value = '0712345678';
await profileForm.listeners.submit({ preventDefault() {} });
assert.equal(writes.length, 1);
assert.equal(writes[0].table, 'customer_profiles');
assert.deepEqual(JSON.parse(JSON.stringify(writes[0].values)), { user_id: userId, full_name: 'Updated Customer', telephone: '0712345678' });
assert.equal('email' in writes[0].values, false, 'email is never written to the profile table');
assert.equal(profileSubmit.disabled, false);
assert.equal(profileStatus.textContent, 'Your details were saved.');

emailForm.emailValue = 'new-customer@example.com';
await emailForm.listeners.submit({ preventDefault() {} });
assert.deepEqual(JSON.parse(JSON.stringify(authUpdates[0])), { email: 'new-customer@example.com' });
assert.match(emailStatus.textContent, /verification link/);
assert.equal(emailSubmit.disabled, false);
assert.equal(writes.length, 1, 'email changes must use Supabase Auth rather than profile DML');

addressInputs.recipient_name.value = 'Customer One';
addressInputs.address_line_1.value = '99 New Road';
addressInputs.address_line_2.value = 'Unit 3';
addressInputs.city.value = 'Nairobi';
addressInputs.county.value = 'Nairobi City';
addressInputs.postal_code.value = '00100';
addressInputs.delivery_instructions.value = 'Call on arrival';
addressInputs.country.value = 'KE';
await addressForm.listeners.submit({ preventDefault() {} });
assert.equal(writes.length, 2);
assert.deepEqual(JSON.parse(JSON.stringify(writes[1].values)), {
  user_id: userId, full_name: 'Updated Customer', telephone: '0712345678',
  checkout_shipping_address: {
    country: 'KE', recipient_name: 'Customer One', address_line_1: '99 New Road', address_line_2: 'Unit 3',
    city: 'Nairobi', county: 'Nairobi City', postal_code: '00100', delivery_instructions: 'Call on arrival'
  }
});
assert.match(addressStatus.textContent, /saved securely/);
assert.equal(addressSubmit.disabled, false);

telephoneInput.value = '';
await addressForm.listeners.submit({ preventDefault() {} });
assert.equal(writes.length, 3);
assert.equal('telephone' in writes[2].values, false, 'blank optional telephone must not erase a previously saved profile number');
assert.equal(writes[2].values.checkout_shipping_address.address_line_1, '99 New Road');

newPassword.value = 'a-long-secure-test-password';
confirmPassword.value = 'a-long-secure-test-password';
await passwordForm.listeners.submit({ preventDefault() {} });
assert.deepEqual(JSON.parse(JSON.stringify(authUpdates[1])), { password: 'a-long-secure-test-password' });
assert.equal(newPassword.value, '');
assert.match(passwordStatus.textContent, /password was updated/);
assert.equal(passwordSubmit.disabled, false);

window.location.search = '?order=' + foreignOrderId;
window.location.href = 'https://knitcrochetbyfaith.co.ke/multishop/account.html' + window.location.search;
authStateCallback('TOKEN_REFRESHED', { user: currentUser });
await new Promise((resolveTick) => setImmediate(resolveTick));
await new Promise((resolveTick) => setImmediate(resolveTick));
assert.match(textTree(orderDetail), /could not be found in your account/i, 'a foreign order deep link must not reveal another customer’s order');
assert.ok(queries.filter((query) => query.table === 'orders').every((query) => query.filters.some(([column, value]) => column === 'user_id' && value === userId)));

window.location.search = '';
authStateCallback('SIGNED_OUT', null);
await new Promise((resolveTick) => setImmediate(resolveTick));
assert.equal(currentEmail.value, '');
assert.equal(nameInput.value, '');
assert.equal(telephoneInput.value, '');
assert.equal(notificationShortcut.hidden, true, 'the notification shortcut must hide after sign-out');
assert.equal(shortcutNotificationCount.hidden, true, 'the unread count must clear after sign-out');
assert.equal(notificationList.children.length, 0, 'signed-out users must not retain another account’s inbox in the DOM');
assert.equal(addressInputs.address_line_1.value, '');
assert.match(textTree(orderHistory), /Sign in to view your order history/);
assert.equal(orderDetail.hidden, true);
assert.match(accountHtml, /data-customer-payment/);
assert.doesNotMatch(accountHtml, /name="(?:card_number|card_cvv|card_cvc|pan)"/i, 'account must not collect card details');

console.log('PASS: owner-scoped order list/deep links, real detail and timestamp history, receipt/amounts, older-order pagination, saved address, verified email/password Auth and sign-out privacy');
