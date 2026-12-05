import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMembership } from '../dsh-workbench-fix/dsh-base/packages/bohack-blueprint/lib/membership.js';
import { createMembershipService } from './server.mjs';
import { readAlipayConfig, refundAlipayOrder, queryAlipayRefund, closeAlipayOrder } from './alipay.mjs';

// Test-only fixture keys: the app pair signs requests, the platform pair signs gateway responses and notifies.
const appPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const platformPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const rawKey = (key, type, format) => key.export({ type, format })
  .split('\n').filter(line => line && !line.startsWith('-----')).join('');
const APP_PRIVATE_RAW = rawKey(appPair.privateKey, 'pkcs1', 'pem');
const PLATFORM_PUBLIC_RAW = rawKey(platformPair.publicKey, 'spki', 'pem');
const PLATFORM_PRIVATE_PEM = platformPair.privateKey.export({ type: 'pkcs1', format: 'pem' });

function signAsPlatform(data) {
  const canonical = Object.entries(data)
    .filter(([key, value]) => !['sign', 'sign_type'].includes(key) && value !== '' && value != null)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]) => `${key}=${value}`).join('&');
  return createSign('RSA-SHA256').update(canonical, 'utf8').sign(PLATFORM_PRIVATE_PEM, 'base64');
}

function signedGatewayResponse(method, node) {
  const nodeJson = JSON.stringify(node);
  const sign = createSign('RSA-SHA256').update(nodeJson, 'utf8').sign(PLATFORM_PRIVATE_PEM, 'base64');
  return `{"${method.replaceAll('.', '_')}_response":${nodeJson},"sign":"${sign}"}`;
}

async function listen(server, port = 0) {
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

const close = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); });

test('mock Alipay checkout, RSA2 verification, reconciliation, and desktop repurchase', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'jiangjie-alipay-'));
  let svc = null;
  const database = join(directory, 'member.sqlite');
  const queryResponses = new Map();
  let queryCount = 0, textCount = 0;
  const diagnostics = t.mock.method(console, 'warn', () => {});
  const gateway = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const reply = (value, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (url.pathname === '/gateway.do' && req.method === 'POST') {
      const method = url.searchParams.get('method');
      const form = new URLSearchParams(await new Response(req).text());
      if (url.searchParams.get('app_id') !== process.env.ALIPAY_APP_ID || !url.searchParams.get('sign')) return reply({ error_response: { code: '40002', msg: 'Invalid Arguments' } }, 400);
      const biz = JSON.parse(form.get('biz_content') ?? '{}');
      if (method === 'alipay.trade.query') {
        queryCount++;
        const id = biz.out_trade_no;
        const node = { code: '10000', msg: 'Success', out_trade_no: id, trade_status: 'WAIT_BUYER_PAY', total_amount: '6.00', ...queryResponses.get(id) };
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(signedGatewayResponse(method, node));
      }
      if (method === 'alipay.trade.refund') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(signedGatewayResponse(method, { code: '10000', msg: 'Success', trade_no: 'trade-refund', out_trade_no: biz.out_trade_no, fund_change: 'Y', refund_fee: biz.refund_amount }));
      }
      if (method === 'alipay.trade.fastpay.refund.query') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(signedGatewayResponse(method, { code: '10000', msg: 'Success', out_trade_no: biz.out_trade_no, out_request_no: biz.out_request_no, refund_amount: '6.00', refund_status: 'REFUND_SUCCESS' }));
      }
      if (method === 'alipay.trade.close') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(signedGatewayResponse(method, { code: '10000', msg: 'Success', out_trade_no: biz.out_trade_no }));
      }
      return reply({ error_response: { code: '40002', msg: 'Invalid Arguments' } }, 400);
    }
    if (url.pathname === '/relay/responses') {
      textCount++;
      const body = await new Response(req).json();
      return reply({ usage: { input_tokens: 0, output_tokens: body.use_balance ? 3517240 : 2 }, output: [] });
    }
    return reply({ error_response: { code: '40002', msg: 'Not Found' } }, 404);
  });
  const gatewayBase = await listen(gateway);
  t.after(() => close(gateway));
  const env = {
    ALIPAY_APP_ID: '2021000000000001', ALIPAY_PRIVATE_KEY: APP_PRIVATE_RAW, ALIPAY_PUBLIC_KEY: PLATFORM_PUBLIC_RAW,
    ALIPAY_GATEWAY: gatewayBase + '/gateway.do',
  };
  const managedKeys = [...Object.keys(env), 'ALIPAY_NOTIFY_URL', 'ALIPAY_RETURN_URL', 'ALIPAY_SANDBOX'];
  const previous = new Map(managedKeys.map(k => [k, process.env[k]]));
  for (const k of ['ALIPAY_NOTIFY_URL', 'ALIPAY_RETURN_URL', 'ALIPAY_SANDBOX']) delete process.env[k];
  Object.assign(process.env, env);
  t.after(() => { for (const [k, v] of previous) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const portHolder = createServer();
  const base = await listen(portHolder);
  const port = portHolder.address().port;
  await close(portHolder);
  const prefix = '/desktop-membership';
  const origin = base + prefix;
  const serviceConfig = { database, baseURL: base, pathPrefix: prefix, secret: randomBytes(32).toString('hex'),
    chat: { baseURL: gatewayBase + '/relay', key: randomBytes(16).toString('hex'), model: 'fixture-text' } };
  svc = await createMembershipService(serviceConfig);
  await listen(svc.server, port);
  t.after(async () => {
    await close(svc.server);
    svc.db.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const fetchApi = (path, { token, body, method = body ? 'POST' : 'GET', headers = {} } = {}) => fetch(origin + path, {
    method, headers: { origin: base, ...(token && { authorization: 'Bearer ' + token }), ...(body && { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  async function signup(email) {
    const invite = execFileSync(process.execPath, [join(import.meta.dirname, 'invite.mjs'), database], { encoding: 'utf8' }).trim();
    const body = { name: 'Local tester', email, password: 'only-a-generated-test-password' };
    const response = await fetchApi('/api/auth/sign-up/email', { body, headers: { 'x-invite-code': invite } });
    assert.equal(response.status, 200);
    return { user: (await response.json()).user, token: response.headers.get('set-auth-token') };
  }
  const bought = await signup('owner@example.test');
  const other = await signup('other@example.test');
  const request = async (path, body, token = bought.token) => {
    const response = await fetchApi(path, { body, token });
    return { status: response.status, data: await response.json() };
  };
  await request('/api/member');
  svc.db.prepare('UPDATE member SET gifts=0 WHERE user_id=?').run(bought.user.id);
  const cards = () => svc.db.prepare('SELECT * FROM monthly_pass WHERE user_id=? ORDER BY rowid').all(bought.user.id);
  function callback(orderId, tradeNo, extra = {}) {
    const data = { notify_type: 'trade_status_sync', notify_id: 'fixture-notify-' + tradeNo,
      app_id: process.env.ALIPAY_APP_ID, trade_no: tradeNo, out_trade_no: orderId,
      trade_status: 'TRADE_SUCCESS', total_amount: '6.00', seller_id: '2088fixture', ...extra };
    return { ...data, sign: signAsPlatform(data), sign_type: 'RSA2' };
  }
  async function notify(data) {
    const encoded = new URLSearchParams(data).toString();
    const res = await fetchApi('/api/payments/alipay/notify', { method: 'POST', body: encoded, headers: { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' } });
    return [res.status, await res.text()];
  }
  const clientRoot = join(directory, 'desktop', 'projects');
  mkdirSync(clientRoot, { recursive: true });
  const connect = () => createMembership({}, clientRoot, { url: origin });
  const desktop = connect();
  await desktop.update({ action: 'login', email: bought.user.email, password: 'only-a-generated-test-password' });
  let first;
  await t.test('concurrent checkout reuses a server-priced order and shields its owner', async () => {
    assert.equal((await fetchApi('/api/orders', { body: { plan: 'weekly_6' } })).status, 401);
    assert.equal((await request('/api/orders', { plan: 'unsupported' })).status, 400);
    const [one, two] = await Promise.all([
      request('/api/orders', { plan: 'weekly_6', amountCents: 1, budgetMicroCny: 1, durationDays: 1000 }),
      desktop.update({ action: 'order-create' }),
    ]);
    assert.equal(one.status, 200);
    first = one.data;
    assert.equal(first.orderId, two.order.orderId);
    assert.equal(first.amountYuan, '6.00');
    assert.equal(first.qrCode, null);
    assert.equal(first.payUrl, origin + '/payment/checkout/' + first.orderId);
    assert.equal(svc.db.prepare('SELECT provider FROM payment_order WHERE id=?').get(first.orderId).provider, 'alipay');
    assert.equal(Date.parse(first.expiresAt) - Date.parse(svc.db.prepare('SELECT created_at FROM payment_order WHERE id=?').get(first.orderId).created_at), 15 * 60000);
    assert.equal((await request('/api/orders/' + first.orderId, undefined, other.token)).status, 404);
    assert.equal(queryCount, 0);
    if (process.platform !== 'win32') assert.equal(statSync(join(directory, 'desktop', 'membership', 'account.json')).mode & 0o777, 0o600);
  });
  await t.test('public checkout route renders an auto-submitting page.pay form', async () => {
    const page = await fetch(first.payUrl);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /<form action="[^"]+" method="post"/);
    assert.match(html, /document\.forms\["alipaySDKSubmit\d+"\]\.submit\(\)/);
    const action = new URL(/<form action="([^"]+)"/.exec(html)[1].replaceAll('&amp;', '&'));
    assert.equal(action.origin + action.pathname, gatewayBase + '/gateway.do');
    assert.equal(action.searchParams.get('method'), 'alipay.trade.page.pay');
    assert.equal(action.searchParams.get('app_id'), process.env.ALIPAY_APP_ID);
    assert.equal(action.searchParams.get('sign_type'), 'RSA2');
    assert.equal(action.searchParams.get('notify_url'), origin + '/api/payments/alipay/notify');
    assert.equal(action.searchParams.get('return_url'), origin + '/payment/return');
    assert.ok(action.searchParams.get('sign'));
    const biz = JSON.parse(/name="biz_content" value="([^"]*)"/.exec(html)[1].replaceAll('&quot;', '"'));
    assert.equal(biz.out_trade_no, first.orderId);
    assert.equal(biz.total_amount, '6.00');
    assert.equal(biz.subject, '讲界 6 元周卡（7 天）');
    assert.equal(biz.product_code, 'FAST_INSTANT_TRADE_PAY');
    assert.ok(!html.includes(APP_PRIVATE_RAW));
    const missing = await fetch(origin + '/payment/checkout/00000000-0000-4000-8000-000000000000');
    assert.equal(missing.status, 404);
    assert.match(await missing.text(), /订单不可支付/);
  });
  await t.test('notify checks, inert return, valid POST notify and replay protection', async () => {
    assert.ok(first);
    const valid = callback(first.orderId, 'mock-trade-first');
    assert.deepEqual(await notify({ ...valid, sign: 'not-a-signature' }), [400, 'fail']);
    assert.deepEqual(await notify(callback(first.orderId, 'mock-trade-first', { app_id: '2021000000000009' })), [400, 'fail']);
    assert.deepEqual(await notify(callback(first.orderId, 'mock-trade-first', { trade_status: 'WAIT_BUYER_PAY' })), [400, 'fail']);
    assert.deepEqual(await notify(callback(first.orderId, 'mock-trade-first', { gmt_refund: '2026-11-27 10:00:00', refund_fee: '6.00', out_biz_no: first.orderId })), [400, 'fail']);
    assert.deepEqual(await notify(callback(first.orderId, 'mock-trade-first', { total_amount: '0.01' })), [400, 'fail']);
    assert.deepEqual(await notify(callback(first.orderId, 'mock-trade-first', { total_amount: '6.001' })), [400, 'fail']);
    assert.deepEqual(await notify(callback('00000000-0000-4000-8000-000000000000', 'mock-trade-first')), [400, 'fail']);
    const getNotify = await fetchApi('/api/payments/alipay/notify?' + new URLSearchParams(valid));
    assert.equal(getNotify.status, 401);
    const bareReturn = await fetchApi('/payment/return');
    assert.equal(bareReturn.status, 200);
    assert.match(await bareReturn.text(), /支付结果处理中/);
    const forgedReturn = await fetchApi('/payment/return?' + new URLSearchParams({ ...valid, sign: 'forged' }));
    assert.equal(forgedReturn.status, 200);
    assert.match(await forgedReturn.text(), /支付结果处理中/);
    assert.equal(cards().length, 0);
    const signedReturn = await fetchApi('/payment/return?' + new URLSearchParams(valid));
    assert.equal(signedReturn.status, 200);
    assert.match(await signedReturn.text(), /支付结果确认中/);
    assert.equal(cards().length, 0);
    assert.deepEqual(await notify(valid), [200, 'success']);
    assert.deepEqual(await Promise.all([notify(valid), notify(valid), notify(valid)]),
      [[200, 'success'], [200, 'success'], [200, 'success']]);
    assert.equal(cards().length, 1);
    const [card] = cards();
    assert.equal(card.order_id, first.orderId);
    assert.equal(card.budget_micro_cny, 51000);
    assert.equal(Date.parse(card.expires_at) - Date.parse(card.starts_at), 7 * 86400000);
    assert.equal((await request('/api/orders', { plan: 'weekly_6' })).status, 409);
    const checked = await connect().update({ action: 'order-check' });
    assert.equal(checked.order.status, 'fulfilled');
    assert.equal(checked.account.passStatus, 'active');
    assert.equal(checked.account.remainingPercent, 100);
    const paidCheckout = await fetch(first.payUrl);
    assert.equal(paidCheckout.status, 404);
  });
  await t.test('exhausted production repurchases via desktop with a fresh trade number', async () => {
    const project = desktop.project(join(clientRoot, 'film'));
    const old = await project.lease();
    const proxy = (lease, body) => fetch(lease.baseUrl + '/responses', {
      method: 'POST', headers: { authorization: 'Bearer ' + lease.token, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal((await proxy(old, { use_balance: true })).status, 200);
    const cutoff = await proxy(old, {});
    assert.equal(cutoff.status, 402);
    assert.equal((await cutoff.json()).error, 'quota_circuit_broken');
    assert.equal(textCount, 1);
    assert.equal((await desktop.view()).account.canPurchase, true);
    const second = (await desktop.update({ action: 'order-create' })).order;
    assert.notEqual(second.orderId, first.orderId);
    assert.equal(second.payUrl, origin + '/payment/checkout/' + second.orderId);
    assert.deepEqual(await notify(callback(second.orderId, 'mock-trade-first')), [400, 'fail']);
    assert.equal(cards().length, 1);
    assert.deepEqual(await notify(callback(second.orderId, 'mock-trade-second')), [200, 'success']);
    const restarted = connect();
    assert.equal((await restarted.update({ action: 'order-check' })).account.remainingPercent, 100);
    assert.equal((await proxy(old, {})).status, 402);
    assert.deepEqual(cards().map(card => card.used_micro_cny), [51000, 0]);
  });
  await t.test('owner-only active query is throttled and fulfills only matching gateway data', async () => {
    const created = await request('/api/orders', { plan: 'weekly_6' }, other.token);
    const id = created.data.orderId;
    const route = '/api/orders/' + id;
    assert.equal(created.status, 200);
    assert.equal((await request(route)).status, 404);
    const baseline = queryCount;
    queryResponses.set(id, { trade_status: 'TRADE_SUCCESS', trade_no: 'mock-query', total_amount: '0.01' });
    const batch = await Promise.all([request(route, undefined, other.token), request(route, undefined, other.token)]);
    assert.ok(batch.every(result => result.data.status === 'pending'));
    assert.equal(queryCount, baseline + 1);
    svc.db.prepare('UPDATE payment_order SET last_polled_at=? WHERE id=?').run(new Date(Date.now() - 5001).toISOString(), id);
    queryResponses.set(id, { trade_status: 'TRADE_SUCCESS', trade_no: 'mock-query', out_trade_no: first.orderId });
    assert.equal((await request(route, undefined, other.token)).data.status, 'pending');
    svc.db.prepare('UPDATE payment_order SET last_polled_at=? WHERE id=?').run(new Date(Date.now() - 5001).toISOString(), id);
    queryResponses.set(id, { trade_status: 'TRADE_SUCCESS', trade_no: 'mock-query' });
    const confirmed = await request(route, undefined, other.token);
    assert.equal(confirmed.data.status, 'fulfilled');
    assert.equal(confirmed.data.passStatus, 'active');
    assert.equal((await request(route, undefined, other.token)).data.status, 'fulfilled');
    assert.equal(queryCount, baseline + 3);
    assert.equal(svc.db.prepare('SELECT COUNT(*) AS n FROM monthly_pass WHERE user_id=?').get(other.user.id).n, 1);
    assert.ok(diagnostics.mock.calls.every(call => !call.arguments.join(' ').includes(APP_PRIVATE_RAW) && !call.arguments.join(' ').includes(PLATFORM_PUBLIC_RAW)));
  });
  await t.test('refund, refund query and close call the signed gateway APIs', async () => {
    const config = readAlipayConfig(process.env, { baseUrl: base, pathPrefix: prefix });
    const refunded = await refundAlipayOrder(config, { outTradeNo: first.orderId, refundAmount: '6.00', outRequestNo: 'refund-' + first.orderId });
    assert.equal(refunded.code, '10000');
    assert.equal(refunded.fundChange, 'Y');
    assert.equal(refunded.refundFee, '6.00');
    const refundQuery = await queryAlipayRefund(config, { outTradeNo: first.orderId, outRequestNo: 'refund-' + first.orderId });
    assert.equal(refundQuery.succeeded, true);
    assert.equal(refundQuery.refundAmount, '6.00');
    const closed = await closeAlipayOrder(config, 'local-close-test');
    assert.equal(closed.closed, true);
  });
  await t.test('config loader mirrors env gating and reads sandbox credentials only from the sandbox file', async () => {
    assert.equal(readAlipayConfig({}, { baseUrl: base, pathPrefix: prefix }), null);
    assert.equal(readAlipayConfig({ ALIPAY_APP_ID: 'x' }, { baseUrl: base }), null);
    const sandboxFile = join(directory, 'sandbox-fixture.json');
    assert.equal(readAlipayConfig({ ALIPAY_SANDBOX: 'true' }, { baseUrl: base, sandboxFile }), null);
    writeFileSync(sandboxFile, JSON.stringify({ appIds: [{ appId: '2021000000000002', appPrivatePkcsKey: APP_PRIVATE_RAW, alipayPublicKey: PLATFORM_PUBLIC_RAW }] }));
    const sandboxConfig = readAlipayConfig({ ALIPAY_SANDBOX: 'true' }, { baseUrl: base, pathPrefix: prefix, sandboxFile });
    assert.equal(sandboxConfig.appId, '2021000000000002');
    assert.equal(sandboxConfig.gateway, 'https://openapi-sandbox.dl.alipaydev.com/gateway.do');
    assert.equal(sandboxConfig.sandbox, true);
    assert.equal(sandboxConfig.notifyUrl, origin + '/api/payments/alipay/notify');
    assert.equal(sandboxConfig.returnUrl, origin + '/payment/return');
    writeFileSync(sandboxFile, JSON.stringify({ appIds: [{}] }));
    assert.throws(() => readAlipayConfig({ ALIPAY_SANDBOX: 'true' }, { baseUrl: base, sandboxFile }), /Invalid Alipay sandbox configuration/);
    const production = readAlipayConfig({ ...process.env, ALIPAY_GATEWAY: undefined }, { baseUrl: base });
    assert.equal(production.gateway, 'https://openapi.alipay.com/gateway.do');
    assert.equal(production.sandbox, false);
  });
});