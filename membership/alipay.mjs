import { readFileSync } from 'node:fs';
import { AlipaySdk } from 'alipay-sdk';

const PRODUCTION_GATEWAY = 'https://openapi.alipay.com/gateway.do';
const SANDBOX_GATEWAY = 'https://openapi-sandbox.dl.alipaydev.com/gateway.do';

function validateGateway(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Invalid Alipay gateway configuration'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Invalid Alipay gateway configuration');
  if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('Invalid Alipay gateway configuration');
  return url.href;
}

function readSandboxApp(file) {
  let raw;
  try { raw = readFileSync(file, 'utf8'); } catch { return null; }
  let app;
  try { app = JSON.parse(raw)?.appIds?.[0]; } catch { throw new Error('Invalid Alipay sandbox configuration'); }
  if (!app?.appId || !app?.appPrivatePkcsKey || !app?.alipayPublicKey) throw new Error('Invalid Alipay sandbox configuration');
  return app;
}

export function readAlipayConfig(env = process.env, { baseUrl, pathPrefix = '', sandboxFile } = {}) {
  let appId, privateKey, alipayPublicKey, gateway, sandbox = false;
  if (env.ALIPAY_APP_ID && env.ALIPAY_PRIVATE_KEY && env.ALIPAY_PUBLIC_KEY) {
    appId = env.ALIPAY_APP_ID;
    privateKey = env.ALIPAY_PRIVATE_KEY;
    alipayPublicKey = env.ALIPAY_PUBLIC_KEY;
    gateway = validateGateway(env.ALIPAY_GATEWAY ?? PRODUCTION_GATEWAY);
  } else if (env.ALIPAY_SANDBOX === 'true') {
    const app = readSandboxApp(sandboxFile ?? new URL('./.alipay-sandbox.json', import.meta.url));
    if (!app) return null;
    appId = app.appId;
    // Node.js SDK consumes the PKCS#1 field verbatim; no PEM wrapping or conversion.
    privateKey = app.appPrivatePkcsKey;
    alipayPublicKey = app.alipayPublicKey;
    gateway = SANDBOX_GATEWAY;
    sandbox = true;
  } else return null;
  const publicBase = baseUrl?.replace(/\/$/, '');
  const prefix = pathPrefix ? `/${pathPrefix.replace(/^\/+|\/+$/g, '')}` : '';
  const notifyUrl = env.ALIPAY_NOTIFY_URL ?? (publicBase && `${publicBase}${prefix}/api/payments/alipay/notify`) ?? null;
  const returnUrl = env.ALIPAY_RETURN_URL ?? (publicBase && `${publicBase}${prefix}/payment/return`) ?? null;
  const sdk = new AlipaySdk({
    appId, privateKey, alipayPublicKey, gateway,
    signType: 'RSA2', keyType: 'PKCS1', camelcase: false, timeout: 10000,
  });
  return { appId, gateway, sandbox, notifyUrl, returnUrl, publicBase: publicBase ? `${publicBase}${prefix}` : null, sdk };
}

export function alipayPagePayForm(config, { outTradeNo, subject, totalAmount }) {
  const params = {
    bizContent: {
      out_trade_no: outTradeNo, total_amount: totalAmount, subject,
      product_code: 'FAST_INSTANT_TRADE_PAY',
    },
  };
  if (config.notifyUrl) params.notifyUrl = config.notifyUrl;
  if (config.returnUrl) params.returnUrl = config.returnUrl;
  return config.sdk.pageExec('alipay.trade.page.pay', 'POST', params);
}

export function verifyAlipayNotify(config, params) {
  return config.sdk.checkNotifySignV2(params);
}

export async function queryAlipayOrder(config, outTradeNo) {
  const result = await config.sdk.exec('alipay.trade.query', { bizContent: { out_trade_no: outTradeNo } });
  const code = String(result.code);
  return {
    code,
    tradeNo: result.trade_no == null ? null : String(result.trade_no),
    outTradeNo: result.out_trade_no == null ? null : String(result.out_trade_no),
    totalAmount: result.total_amount == null ? null : String(result.total_amount),
    tradeStatus: result.trade_status == null ? null : String(result.trade_status),
    paid: code === '10000' && ['TRADE_SUCCESS', 'TRADE_FINISHED'].includes(result.trade_status),
  };
}

export async function refundAlipayOrder(config, { outTradeNo, refundAmount, outRequestNo, refundReason }) {
  const bizContent = { out_trade_no: outTradeNo, refund_amount: refundAmount, out_request_no: outRequestNo };
  if (refundReason) bizContent.refund_reason = refundReason;
  const result = await config.sdk.exec('alipay.trade.refund', { bizContent });
  return {
    code: String(result.code),
    fundChange: result.fund_change == null ? null : String(result.fund_change),
    refundFee: result.refund_fee == null ? null : String(result.refund_fee),
    tradeNo: result.trade_no == null ? null : String(result.trade_no),
    outTradeNo: result.out_trade_no == null ? null : String(result.out_trade_no),
  };
}

export async function queryAlipayRefund(config, { outTradeNo, outRequestNo }) {
  const result = await config.sdk.exec('alipay.trade.fastpay.refund.query', {
    bizContent: { out_trade_no: outTradeNo, out_request_no: outRequestNo },
  });
  const code = String(result.code);
  return {
    code,
    refundStatus: result.refund_status == null ? null : String(result.refund_status),
    refundAmount: result.refund_amount == null ? null : String(result.refund_amount),
    succeeded: code === '10000' && result.refund_status === 'REFUND_SUCCESS',
  };
}

export async function closeAlipayOrder(config, outTradeNo) {
  const result = await config.sdk.exec('alipay.trade.close', { bizContent: { out_trade_no: outTradeNo } });
  return { code: String(result.code), closed: String(result.code) === '10000' };
}