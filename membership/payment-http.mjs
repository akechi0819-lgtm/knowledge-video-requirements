import { passStatus } from './monthly.mjs';
import { alipayPagePayForm, queryAlipayOrder, verifyAlipayNotify } from './alipay.mjs';
import { claimOrderPoll, createPaymentOrder, fulfillPaymentOrder, getPaymentOrder } from './payment-orders.mjs';

const notifyPath = '/api/payments/alipay/notify';
const orderPath = /^\/api\/orders\/([0-9a-f-]{36})$/;
const checkoutPath = /^\/payment\/checkout\/([0-9a-f-]{36})$/;
const validTradeNo = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);

function matchingAmount(money, cents) {
  const match = /^(\d{1,14})(?:\.(\d{1,2}))?$/.exec(String(money));
  return Boolean(match && BigInt(match[1]) * 100n + BigInt((match[2] ?? '').padEnd(2, '0')) === BigInt(cents));
}

function amountYuan(cents) {
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
}

function paymentDetails(order) {
  return { outTradeNo: order.id, name: '讲界 6 元周卡（7 天）', money: amountYuan(order.amount_cents) };
}

async function notificationParams(req) {
  if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded') return null;
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 16 * 1024) {
      req.resume();
      return null;
    }
    chunks.push(chunk);
  }
  const fields = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  const params = Object.fromEntries(fields);
  return [...fields.keys()].length === Object.keys(params).length ? params : null;
}

function audit(event, reason) {
  console.warn(`[membership:alipay] ${event}: ${reason}`);
}

function text(res, status, data, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(status, {'content-type':contentType,'cache-control':'no-store','referrer-policy':'no-referrer'});
  res.end(data);
}

function htmlPage(title, body) {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>讲界支付</title><h1>${title}</h1>${body}</html>`;
}

const neutralReturnPage = htmlPage('支付结果处理中', '<p>请切回讲界桌面端查看，支付结果将自动刷新。</p>');

export function createPaymentHandlers(db, config, { json, read }) {
  const passById = db.prepare('SELECT * FROM monthly_pass WHERE id=?');
  function orderView(order) {
    const status=order.status === 'pending' && Date.parse(order.expires_at) <= Date.now() ? 'expired' : order.status;
    const pending = status === 'pending';
    return {
      orderId:order.id, plan:order.plan_code, amountYuan:amountYuan(order.amount_cents), status,
      qrCode:null,
      payUrl:pending && config?.publicBase ? `${config.publicBase}/payment/checkout/${order.id}` : null,
      expiresAt:order.expires_at,
      passStatus:passStatus(order.pass_id ? passById.get(order.pass_id) : null),
    };
  }

  async function notify(req, res) {
    function reject(reason) {
      audit('notify rejected', reason);
      text(res,400,'fail');
    }
    if (!config) return text(res,503,'fail');
    const params=await notificationParams(req);
    if (!params || !verifyAlipayNotify(config,params)) return reject('invalid_signature');
    if (params.app_id !== config.appId) return reject('merchant_mismatch');
    if (!['TRADE_SUCCESS','TRADE_FINISHED'].includes(params.trade_status)
        || params.out_biz_no || params.gmt_refund || params.refund_fee) return reject('invalid_trade_status');
    const order=getPaymentOrder(db,params.out_trade_no ?? '');
    if (!order || !matchingAmount(params.total_amount,order.amount_cents)) return reject('invalid_order_or_amount');
    if (!validTradeNo(params.trade_no)) return reject('invalid_trade_no');
    try {
      fulfillPaymentOrder(db,order.id,params.trade_no);
    } catch {
      return reject('fulfillment_rejected');
    }
    return text(res,200,'success');
  }

  function checkoutPage(res, id) {
    const order=getPaymentOrder(db,id);
    const payable=order && order.status==='pending' && Date.parse(order.expires_at)>Date.now();
    if (!config || !payable) {
      return text(res,404,htmlPage('订单不可支付','<p>订单不存在、已支付或已过期，请返回讲界桌面端查看。</p>'),'text/html; charset=utf-8');
    }
    const details=paymentDetails(order);
    const form=alipayPagePayForm(config,{outTradeNo:details.outTradeNo,subject:details.name,totalAmount:details.money});
    return text(res,200,`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>讲界支付</title>${form}</html>`,'text/html; charset=utf-8');
  }

  function returnPage(req, res, url) {
    const params=Object.fromEntries(url.searchParams);
    if (!config || !params.sign || !params.out_trade_no) return text(res,200,neutralReturnPage,'text/html; charset=utf-8');
    const order=getPaymentOrder(db,params.out_trade_no);
    const verified=verifyAlipayNotify(config,params)
      && params.app_id===config.appId && order && matchingAmount(params.total_amount,order.amount_cents);
    if (!verified) {
      audit('return rejected','invalid_signature_or_order');
      return text(res,200,neutralReturnPage,'text/html; charset=utf-8');
    }
    // Sync return parameters are never proof of payment; fulfillment relies on notify or active query.
    return text(res,200,htmlPage('支付结果确认中','<p>正在确认支付结果，请切回讲界桌面端查看，支付结果将自动刷新。</p>'),'text/html; charset=utf-8');
  }

  async function checkout(req,res,id) {
    if (!config) return json(res,503,{error:'payment_unconfigured',message:'收款渠道尚未开通，暂不能购买周卡。'});
    const body=await read(req);
    if (body?.plan !== 'weekly_6') return json(res,400,{error:'invalid_plan',message:'请选择 6 元周卡。'});
    const order=createPaymentOrder(db,id);
    if (!order) return json(res,409,{error:'pass_active',message:'当前周卡仍有效，暂不能重复购买。'});
    return json(res,200,orderView(order));
  }

  async function checkOrder(res,id,orderId) {
    let order=getPaymentOrder(db,orderId);
    if (!order || order.user_id!==id) return json(res,404,{error:'order_not_found',message:'订单不存在。'});
    if (config && claimOrderPoll(db,orderId)) {
      try {
        const trade=await queryAlipayOrder(config,orderId);
        if (trade.paid && trade.outTradeNo===orderId
            && validTradeNo(trade.tradeNo) && matchingAmount(trade.totalAmount,order.amount_cents)) {
          fulfillPaymentOrder(db,orderId,trade.tradeNo);
        } else if (trade.paid) audit('query rejected','trade_mismatch');
      } catch {
        audit('query failed','provider_or_fulfillment_error');
      }
      order=getPaymentOrder(db,orderId);
    }
    return json(res,200,orderView(order));
  }

  return {
    available:Boolean(config),
    publicRoute(req,res,url,path) {
      if (path===notifyPath && req.method==='POST') return notify(req,res);
      const checkoutMatch=path.match(checkoutPath);
      if (checkoutMatch && req.method==='GET') return checkoutPage(res,checkoutMatch[1]);
      if (path==='/payment/return' && req.method==='GET') return returnPage(req,res,url);
      return false;
    },
    privateRoute(req,res,path,id) {
      const match=path.match(orderPath);
      if (path==='/api/orders' && req.method==='POST') {
        res.setHeader('cache-control','no-store');
        return checkout(req,res,id);
      }
      if (match && req.method==='GET') {
        res.setHeader('cache-control','no-store');
        return checkOrder(res,id,match[1]);
      }
      return false;
    },
  };
}