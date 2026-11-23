import { createHmac, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { readDailyReports, readStoredReport, shiftReportDay, storeReport } from './report-storage.mjs';

const apiOrigin = 'https://open-api.tiktokglobalshop.com';
const authOrigin = 'https://auth.tiktok-shops.com';
const aestheticsMarket = 'US-HK';
const markets = {
  US: ['美国大店', 'America/Los_Angeles', 'US', '7495724096426445617'],
  [aestheticsMarket]: ['美国美学店', 'America/Los_Angeles', 'US', '7495871973146331658'],
  FR: ['法国', 'Europe/Paris'],
  DE: ['德国', 'Europe/Berlin'],
  IT: ['意大利', 'Europe/Rome'],
};
const orderScope = 'seller.order.info';
const shopScope = 'seller.authorization.info';
const analyticsScope = 'data.shop_analytics.public.read';
const dayMs = 86_400_000;
const authLifetime = 10 * 60_000;
const dateFormats = new Map(Object.values(markets).map(([, timeZone]) => [
  timeZone, new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }),
]));

function marketCode(value) {
  const code = value ?? 'US';
  if (typeof code !== 'string' || !Object.hasOwn(markets, code)) throw new ShopError(400, '请选择有效的店铺。');
  return code;
}

function shopsForMarket(shops, market) {
  const [, , region = market, expectedId] = markets[market];
  return shops.filter(shop => shop.region === region && (!expectedId || String(shop.id) === expectedId));
}

function marketLink(links, market) {
  return links[market] || (market === aestheticsMarket ? links.US : undefined);
}

class ShopError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

class OrderPaginationError extends ShopError {
  constructor(message) {
    super(502, message);
  }
}

function statePath() {
  return join(process.env.LOCALAPPDATA || homedir(), 'SUNLU-TikTok-Shop', 'connection.json');
}

async function readConnection() {
  try {
    const data = JSON.parse(await readFile(statePath(), 'utf8'));
    const { config, token } = data;
    if (data.links) return data;
    return {
      config: config && { key: config.key, secret: config.secret },
      links: config?.link ? { US: config.link } : {},
      grants: token ? { US: 'original' } : {},
      tokens: token ? { original: token } : {},
    };
  } catch (error) {
    if (error.code === 'ENOENT') return { links: {}, grants: {}, tokens: {} };
    throw error;
  }
}

async function saveConnection(connection) {
  const file = statePath();
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + '.' + randomBytes(8).toString('hex');
  try {
    await writeFile(temporary, JSON.stringify(connection), { mode: 0o600, flag: 'wx' });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

function authorizationUrl(input) {
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new ShopError(400, '请粘贴 Partner Center 生成的店铺授权链接。');
  }
  const approvedHost = /^services(?:\.[a-z]{2})?\.(?:tiktokshop|tiktokglobalshop)\.com$/i;
  if (url.protocol !== 'https:' || !approvedHost.test(url.hostname) || url.port ||
      url.username || url.password || url.pathname.replace(/\/$/, '') !== '/open/authorize' ||
      !/^\d{10,25}$/.test(url.searchParams.get('service_id') || '')) {
    throw new ShopError(400, '授权链接须来自 TikTok Shop 官方应用后台，并包含服务 ID。');
  }
  url.searchParams.delete('state');
  url.hash = '';
  return url;
}

async function providerRequest(url, options, operation) {
  let response, payload;
  try {
    response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(20_000) });
    payload = await response.json();
  } catch {
    throw new ShopError(502, 'TikTok Shop 暂时无法连接，请稍后重试。');
  }
  if (!response.ok || payload?.code !== 0 || !payload.data) {
    const code = Number.isSafeInteger(payload?.code) ? payload.code : response.status;
    const error = new ShopError(502, operation + '失败，TikTok Shop 返回代码 ' + code + '。');
    error.shopAuthorizationMismatch = code === 36009004 && /shop_id is invalid/i.test(payload?.message || '');
    if (/^[a-z0-9-]{8,100}$/i.test(payload?.request_id || '')) error.requestId = payload.request_id;
    throw error;
  }
  return payload.data;
}

async function getToken(config, parameters, refresh = false) {
  const url = new URL(refresh ? '/api/v2/token/refresh' : '/api/v2/token/get', authOrigin);
  url.search = new URLSearchParams({ app_key: config.key, app_secret: config.secret, ...parameters });
  const data = await providerRequest(url, {}, refresh ? '刷新店铺授权' : '兑换店铺授权');
  if (![0, '0'].includes(data.user_type) || !data.access_token || !data.refresh_token ||
      !Number.isSafeInteger(data.access_token_expire_in) || !Number.isSafeInteger(data.refresh_token_expire_in)) {
    throw new ShopError(502, 'TikTok Shop 未返回完整的商家授权凭据。');
  }
  const scopes = Array.isArray(data.granted_scopes) ? data.granted_scopes : null;
  if (scopes && !scopes.includes(orderScope)) {
    throw new ShopError(403, '本次店铺授权未包含 Order Information，请检查权限并重新授权。');
  }
  return {
    access: data.access_token, refresh: data.refresh_token,
    expires: data.access_token_expire_in, refreshExpires: data.refresh_token_expire_in,
    scopes,
  };
}

function signedRequest(config, token, path, query = {}, input) {
  const url = new URL(path, apiOrigin);
  const parameters = { ...query, app_key: config.key, timestamp: Math.floor(Date.now() / 1000) };
  const body = input === undefined ? '' : JSON.stringify(input);
  const sorted = Object.keys(parameters).sort().map(key => key + parameters[key]).join('');
  const signature = createHmac('sha256', config.secret)
    .update(config.secret + path + sorted + body + config.secret).digest('hex');
  url.search = new URLSearchParams({ ...parameters, sign: signature });
  return [url, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-tts-access-token': token.access, 'Content-Type': 'application/json' },
    ...(body ? { body } : {}),
  }];
}

function dateBoundary(day, timeZone, next = false) {
  const parsed = Date.parse(day + 'T00:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(parsed) ||
      new Date(parsed).toISOString().slice(0, 10) !== day) {
    throw new ShopError(400, '请选择有效的开始日期和结束日期。');
  }
  const utc = parsed + (next ? dayMs : 0);
  const offsetFormat = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' });
  // For the supported markets the offset at UTC midnight is the one at local
  // midnight, including days when clocks change later in the morning.
  const offset = offsetFormat.formatToParts(utc)
    .find(part => part.type === 'timeZoneName').value;
  return (utc - offsetMinutes(offset) * 60_000) / 1000;
}

function offsetMinutes(value) {
  const [, sign, hours, minutes] = /GMT([+-])(\d{2}):(\d{2})/.exec(value);
  return (sign === '-' ? -1 : 1) * (Number(hours) * 60 + Number(minutes));
}

async function getShops(config, token) {
  if (token.scopes && !token.scopes.includes(shopScope)) {
    throw new ShopError(403, '已取得订单权限。还需在 Partner Center 启用 Shop Authorized Information 并重新授权，才能识别店铺。');
  }
  const [url, options] = signedRequest(config, token, '/authorization/202309/shops');
  const result = await providerRequest(url, options, '读取已授权店铺（请核对 Shop Authorized Information 权限）');
  if (!Array.isArray(result.shops)) throw new ShopError(502, 'TikTok Shop 返回的店铺数据不完整。');
  return result.shops.filter(shop => Object.hasOwn(markets, shop.region) && shop.cipher);
}

function cents(value) {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(value));
  if (!match) return null;
  return Number(match[1]) * 100 + Number((match[2] || '').padEnd(2, '0'));
}

function recordProductSales(products, order, date, orderCurrency) {
  const seenLines = new Set();
  for (const line of order.line_items || []) {
    if (!line.product_id || !line.sku_id || !line.id || seenLines.has(line.id) || line.is_gift === true) continue;
    seenLines.add(line.id);
    const productId = String(line.product_id);
    const skuId = String(line.sku_id);
    const product = products.get(productId) ?? {
      id: productId, name: String(line.product_name || productId), skus: new Map(),
    };
    const sku = product.skus.get(skuId) ?? {
      id: skuId, code: String(line.seller_sku || ''), name: String(line.sku_name || skuId), days: new Map(),
    };
    const currency = /^[A-Z]{3}$/.test(line.currency) ? line.currency : orderCurrency;
    const key = date + ':' + currency;
    const point = sku.days.get(key) ?? { date, currency, units: 0, amountCents: 0, missingAmounts: 0 };
    // The v202309 endpoint represents each item as a distinct line item ID.
    point.units++;
    const amount = cents(line.sale_price);
    if (amount === null || !currency) point.missingAmounts++;
    else point.amountCents += amount;
    sku.days.set(key, point);
    product.skus.set(skuId, sku);
    products.set(productId, product);
  }
}

async function readOrders(config, token, shops, start, end, market) {
  const rows = new Map();
  const seen = new Set();
  const catalogs = [];
  const [marketName, timeZone] = markets[market];
  const dateFormat = dateFormats.get(timeZone);
  for (const shop of shops) {
    const products = new Map();
    let pageToken;
    const pageTokens = new Set();
    for (let page = 0; ; page++) {
      if (page === 250 || pageTokens.has(pageToken)) {
        throw new OrderPaginationError('订单分页未能完整读取，请缩短日期区间后重试。');
      }
      pageTokens.add(pageToken);
      const parameters = {
        shop_cipher: shop.cipher, page_size: 100, sort_field: 'create_time', sort_order: 'ASC',
        ...(pageToken ? { page_token: pageToken } : {}),
      };
      const [url, options] = signedRequest(config, token, '/order/202309/orders/search', parameters,
        { create_time_ge: start, create_time_lt: end });
      const result = await providerRequest(url, options, '读取订单');
      if (!Array.isArray(result.orders) && result.total_count !== 0) {
        throw new OrderPaginationError('TikTok Shop 返回的订单数据不完整。');
      }
      for (const order of result.orders || []) {
        if (!order.id || !Number.isFinite(Number(order.create_time)) || Number(order.create_time) <= 0) {
          throw new ShopError(502, 'TikTok Shop 返回的订单缺少编号或创建时间。');
        }
        const id = shop.cipher + ':' + order.id;
        if (seen.has(id)) continue;
        seen.add(id);
        const date = dateFormat.format(Number(order.create_time) * 1000);
        const currency = /^[A-Z]{3}$/.test(order.payment?.currency) ? order.payment.currency : '';
        const key = [date, shop.cipher, currency].join('|');
        const row = rows.get(key) ?? {
          date, shop: String(shop.name || marketName), currency, orders: 0,
          paidOrders: 0, canceledOrders: 0, amountCents: 0, missingPaidAmounts: 0,
        };
        row.orders++;
        if (order.status === 'CANCELLED') row.canceledOrders++;
        if (Number(order.paid_time) > 0) {
          row.paidOrders++;
          const amount = cents(order.payment?.total_amount);
          if (amount === null || !currency) row.missingPaidAmounts++;
          else row.amountCents += amount;
          if (order.status !== 'CANCELLED') recordProductSales(products, order, date, currency);
        }
        rows.set(key, row);
      }
      pageToken = result.next_page_token;
      if (!pageToken) break;
    }
    catalogs.push({
      id: String(shop.id || catalogs.length),
      name: String(shop.name || marketName),
      products: [...products.values()].map(product => ({
        ...product,
        skus: [...product.skus.values()].map(sku => ({ ...sku, days: [...sku.days.values()] })),
      })),
    });
  }
  return {
    rows: [...rows.values()].sort((left, right) =>
      left.date.localeCompare(right.date) || left.shop.localeCompare(right.shop) || left.currency.localeCompare(right.currency)),
    catalogs,
  };
}

function metricValue(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+(\.\d+)?$/.test(value))) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function shopReportDay(report, day) {
  return {
    shops: report.shops,
    rows: report.rows.filter(row => row.date === day),
    catalogs: report.catalogs.map(shop => ({
      ...shop,
      products: shop.products.map(product => ({
        ...product,
        skus: product.skus.map(sku => ({ ...sku, days: sku.days.filter(row => row.date === day) }))
          .filter(sku => sku.days.length),
      })).filter(product => product.skus.length),
    })),
  };
}

function mergeShopReports(days) {
  const catalogs = new Map();
  for (const day of days) {
    for (const shop of day.catalogs) {
      const catalog = catalogs.get(shop.id) ?? { ...shop, products: new Map() };
      for (const product of shop.products) {
        const listing = catalog.products.get(product.id) ?? { ...product, skus: new Map() };
        for (const sku of product.skus) {
          const variant = listing.skus.get(sku.id) ?? { ...sku, days: [] };
          variant.days.push(...sku.days);
          listing.skus.set(sku.id, variant);
        }
        catalog.products.set(product.id, listing);
      }
      catalogs.set(shop.id, catalog);
    }
  }
  return {
    shops: [...new Set(days.flatMap(day => day.shops))],
    rows: days.flatMap(day => day.rows),
    catalogs: [...catalogs.values()].map(shop => ({
      ...shop, products: [...shop.products.values()].map(product => ({ ...product, skus: [...product.skus.values()] })),
    })),
  };
}

export function createShopHandler(port, sendJson, readJson) {
  const localOrigin = 'http://localhost:' + port;
  const requests = new Map();
  const reports = new Map();
  const trafficReports = new Map();
  const rejectedOrders = new Map();
  let pendingMutation = Promise.resolve();

  function mutate(work) {
    const result = pendingMutation.then(work);
    pendingMutation = result.catch(() => {});
    return result;
  }

  async function freshToken(connection, grant, rejectedAccess) {
    const token = connection.tokens[grant];
    const now = Math.floor(Date.now() / 1000);
    if (!token || token.refreshExpires <= now) throw new ShopError(409, '店铺授权已过期，请重新授权。');
    if (token.expires > now + 60 && token.access !== rejectedAccess) return token;
    const refreshed = await getToken(connection.config, {
      refresh_token: token.refresh, grant_type: 'refresh_token',
    }, true);
    connection.tokens[grant] = refreshed;
    await saveConnection(connection);
    return refreshed;
  }

  function addMarkets(connection, grant, shops, selected) {
    if (selected === aestheticsMarket) {
      connection.grants[selected] = grant;
      return;
    }
    const now = Math.floor(Date.now() / 1000);
    for (const market of Object.keys(markets)) {
      if (market === aestheticsMarket || !shopsForMarket(shops, market).length) continue;
      const current = connection.tokens[connection.grants[market]];
      if (market === selected || !current || current.refreshExpires <= now) {
        connection.grants[market] = grant;
      }
    }
  }

  async function authorizedConnection(market, rejectedAccess, expectedNamespace) {
    return mutate(async () => {
      const connection = await readConnection();
      const grant = connection.grants[market];
      if (!connection.config || !grant) throw new ShopError(409, '「' + markets[market][0] + '」尚未授权。');
      if ([connection.config.key, market, grant].join(':') !== expectedNamespace) {
        throw new ShopError(409, '店铺授权已更新，请重新查询。');
      }
      return { config: connection.config, token: await freshToken(connection, grant, rejectedAccess) };
    });
  }

  return async function handleShop(request, response, url, isLocal) {
    const path = url.pathname.slice('/api/tiktok-shop/'.length);
    const posts = ['configure', 'authorize', 'discover'].includes(path);
    const localOnly = posts || path === 'callback';
    response.setHeader('Referrer-Policy', 'no-referrer');
    try {
      if (localOnly && (!isLocal || request.headers.host !== 'localhost:' + port)) {
        throw new ShopError(404, '此操作仅在看板服务器本机开放。');
      }
      if (!localOnly && !['status', 'summary', 'traffic'].includes(path)) throw new ShopError(404, '接口不存在。');
      const method = posts ? 'POST' : 'GET';
      if (request.method !== method) {
        response.setHeader('Allow', method);
        throw new ShopError(405, '请求方法不受支持。');
      }
      if (posts && request.headers.origin !== localOrigin) throw new ShopError(403, '请在本机看板页面进行设置。');

      if (path === 'status') {
        const { config, links, grants, tokens } = await readConnection();
        const now = Date.now();
        const marketStatus = Object.entries(markets).map(([code, [name, timeZone]]) => ({
          code, name, timeZone, today: dateFormats.get(timeZone).format(now),
          configured: Boolean(config && marketLink(links, code)),
          authorized: Boolean(tokens[grants[code]]?.refreshExpires > now / 1000),
          analyticsAuthorized: tokens[grants[code]]?.scopes
            ? tokens[grants[code]].scopes.includes(analyticsScope) : null,
        }));
        sendJson(response, 200, {
          ...marketStatus[0], configured: Boolean(config), markets: marketStatus,
        });
        return;
      }

      if (path === 'configure') {
        const input = await readJson(request).catch(() => null);
        const market = marketCode(input?.market);
        const key = typeof input?.key === 'string' ? input.key.trim() : '';
        const secret = typeof input?.secret === 'string' ? input.secret.trim() : '';
        const link = authorizationUrl(input.link).href;
        await mutate(async () => {
          const connection = await readConnection();
          if (!connection.config || key || secret) {
            const appKey = key || connection.config?.key;
            if (!/^[a-z0-9_-]{8,100}$/i.test(appKey || '') || !/^[^\s]{8,200}$/.test(secret)) {
              throw new ShopError(400, '请填写有效的应用密钥和应用密码。');
            }
            if (connection.config && connection.config.key !== appKey) {
              throw new ShopError(400, '请继续使用当前 SUNLU Shop Dashboard 应用的凭据。');
            }
            connection.config = { key: appKey, secret };
          }
          const existingLink = Object.values(connection.links)[0];
          if (existingLink && new URL(existingLink).searchParams.get('service_id') !== new URL(link).searchParams.get('service_id')) {
            throw new ShopError(400, '请使用同一个 SUNLU Shop Dashboard 应用生成的授权链接。');
          }
          connection.links[market] = link;
          await saveConnection(connection);
          requests.clear();
          reports.clear();
          trafficReports.clear();
          rejectedOrders.clear();
        });
        sendJson(response, 200, { message: '应用配置已保存，可以发起店铺授权。' });
        return;
      }

      if (path === 'discover') {
        const requested = url.searchParams.get('market');
        const market = requested === null ? null : marketCode(requested);
        const detected = await mutate(async () => {
          const connection = await readConnection();
          const now = Math.floor(Date.now() / 1000);
          const aestheticsGrant = connection.grants[aestheticsMarket];
          const candidates = market === aestheticsMarket ? [aestheticsGrant] : Object.values(connection.grants);
          const grants = [...new Set(candidates)].filter(grant => connection.tokens[grant]?.refreshExpires > now);
          if (!grants.length && market === aestheticsMarket) return [];
          if (!grants.length) throw new ShopError(409, '请先完成至少一个店铺的授权。');
          const detected = new Set();
          const refreshable = [];
          async function scan(grant, token) {
            const shops = await getShops(connection.config, token);
            if (grant === aestheticsGrant) {
              if (shopsForMarket(shops, aestheticsMarket).length) detected.add(aestheticsMarket);
              return;
            }
            for (const code of Object.keys(markets)) {
              if (code !== aestheticsMarket && shopsForMarket(shops, code).length) detected.add(code);
            }
            addMarkets(connection, grant, shops);
          }
          for (const grant of grants) {
            const original = connection.tokens[grant].access;
            const token = await freshToken(connection, grant);
            await scan(grant, token);
            if (token.access === original) refreshable.push(grant);
          }
          if (market && !detected.has(market)) {
            for (const grant of refreshable) {
              const token = await freshToken(connection, grant, connection.tokens[grant].access);
              await scan(grant, token);
              if (detected.has(market)) break;
            }
            reports.clear();
            rejectedOrders.clear();
          }
          await saveConnection(connection);
          return [...detected];
        });
        sendJson(response, 200, { markets: detected });
        return;
      }

      if (path === 'authorize') {
        const market = marketCode(url.searchParams.get('market'));
        const { config, links } = await readConnection();
        const link = marketLink(links, market);
        if (!config || !link) throw new ShopError(409, '请先保存该市场的授权链接。');
        const now = Date.now();
        for (const [state, pending] of requests) if (pending.expiry < now) requests.delete(state);
        if (requests.size >= 30) throw new ShopError(429, '授权尝试过多，请稍后再试。');
        const state = randomBytes(32).toString('hex');
        requests.set(state, { expiry: now + authLifetime, market, link });
        const authorization = authorizationUrl(link);
        authorization.searchParams.set('state', state);
        response.setHeader('Set-Cookie', 'sunlu_shop_state=' + state + '; HttpOnly; SameSite=Lax; Path=/api/tiktok-shop/callback; Max-Age=600');
        sendJson(response, 200, { authorizationUrl: authorization.href });
        return;
      }

      if (path === 'callback') {
        const state = url.searchParams.get('state');
        const cookie = /(?:^|;\s*)sunlu_shop_state=([a-f0-9]{64})(?:;|$)/.exec(request.headers.cookie || '')?.[1];
        const pending = requests.get(state);
        if (!state || state !== cookie || !pending || pending.expiry < Date.now()) {
          throw new ShopError(400, '授权会话已失效，请从本机店铺看板重新发起。');
        }
        requests.delete(state);
        const code = url.searchParams.get('code');
        if (!code || code.length > 2048 || url.searchParams.has('error')) {
          throw new ShopError(400, '店铺授权未完成，请返回看板重新授权。');
        }
        await mutate(async () => {
          const connection = await readConnection();
          if (marketLink(connection.links, pending.market) !== pending.link) {
            throw new ShopError(409, '应用配置已更改，请重新发起店铺授权。');
          }
          const token = await getToken(connection.config, { auth_code: code, grant_type: 'authorized_code' });
          const shops = await getShops(connection.config, token);
          if (!shopsForMarket(shops, pending.market).length) {
            throw new ShopError(403, '本次授权未包含「' + markets[pending.market][0] + '」，请切换到该店的主账号后重新授权。');
          }
          const grant = randomBytes(16).toString('hex');
          connection.tokens[grant] = token;
          addMarkets(connection, grant, shops, pending.market);
          const current = new Set(Object.values(connection.grants));
          for (const old of Object.keys(connection.tokens)) {
            if (!current.has(old)) delete connection.tokens[old];
          }
          await saveConnection(connection);
          reports.clear();
          trafficReports.clear();
          rejectedOrders.clear();
        });
        response.writeHead(303, {
          Location: '/shop.html?market=' + pending.market,
          'Set-Cookie': 'sunlu_shop_state=; HttpOnly; SameSite=Lax; Path=/api/tiktok-shop/callback; Max-Age=0',
        }).end();
        return;
      }

      const market = marketCode(url.searchParams.get('market'));
      const [marketName, timeZone] = markets[market];
      const first = url.searchParams.get('start') || '';
      const last = url.searchParams.get('end') || '';
      dateBoundary(first, timeZone);
      dateBoundary(last, timeZone);
      if (first > last || (Date.parse(last) - Date.parse(first)) / dayMs >= 92) {
        throw new ShopError(400, '结束日期须晚于或等于开始日期，每次最多查询 92 天。');
      }
      const connection = await readConnection();
      const grant = connection.grants[market];
      if (!connection.config || !grant) throw new ShopError(409, '「' + marketName + '」尚未授权。');
      const namespace = [connection.config.key, market, grant].join(':');
      const key = [namespace, first, last].join(':');
      const today = dateFormats.get(timeZone).format(new Date());
      if (path === 'traffic') {
        const endDate = last < today ? new Date(Date.parse(last) + dayMs).toISOString().slice(0, 10) : today;
        const period = first + ':' + endDate;
        const trafficNamespace = 'traffic:v1:' + namespace;
        const stored = readStoredReport(trafficNamespace, period);
        if (stored) {
          sendJson(response, 200, { ...stored, source: 'local' });
          return;
        }
        const current = connection.tokens[grant];
        if (current?.scopes && !current.scopes.includes(analyticsScope)) {
          sendJson(response, 200, { state: 'missing-scope', rows: [] });
          return;
        }
        if (first >= endDate) {
          sendJson(response, 200, { state: 'no-complete-day', rows: [] });
          return;
        }
        if (Date.parse(endDate) - Date.parse(first) > 60 * dayMs) {
          throw new ShopError(400, '店铺流量每次最多查询 60 个完整自然日。');
        }
        const trafficKey = namespace + ':' + period;
        if (!trafficReports.has(trafficKey) || trafficReports.get(trafficKey).expires <= Date.now()) {
          if (trafficReports.size >= 20) trafficReports.delete(trafficReports.keys().next().value);
          const entry = { expires: Infinity };
          entry.result = (async () => {
            const { config, token } = await authorizedConnection(market, undefined, namespace);
            if (token.scopes && !token.scopes.includes(analyticsScope)) {
              entry.expires = Date.now() + 60_000;
              return { state: 'missing-scope', rows: [] };
            }
            const shops = shopsForMarket(await getShops(config, token), market);
            if (!shops.length) throw new ShopError(403, '当前授权未返回该市场的店铺。');
            const rows = await Promise.all(shops.map(async shop => {
              const [target, options] = signedRequest(config, token, '/analytics/202609/shop/performance', {
                shop_cipher: shop.cipher, start_date_ge: first, end_date_lt: endDate,
                granularity: 'ALL', currency: 'LOCAL',
              });
              const data = await providerRequest(target, options, '读取店铺流量');
              const interval = data.performance?.intervals?.[0];
              const traffic = interval?.traffic;
              return {
                shop: String(shop.name || marketName),
                impressions: metricValue(traffic?.product_impressions),
                clicks: metricValue(traffic?.product_clicks),
                conversion: metricValue(traffic?.avg_conversation_rate),
                latestDate: /^\d{4}-\d{2}-\d{2}$/.test(data.latest_available_date || '') ? data.latest_available_date : null,
              };
            }));
            entry.expires = Date.now() + 60_000;
            const result = { state: 'ready', rows, end: new Date(Date.parse(endDate) - dayMs).toISOString().slice(0, 10), source: 'live' };
            if (rows.every(row => row.latestDate >= result.end && row.impressions !== null && row.clicks !== null)) {
              storeReport(trafficNamespace, period, result);
            }
            return result;
          })().catch(error => {
            if (trafficReports.get(trafficKey) === entry) trafficReports.delete(trafficKey);
            throw error;
          });
          trafficReports.set(trafficKey, entry);
        }
        sendJson(response, 200, await trafficReports.get(trafficKey).result);
        return;
      }
      const ordersKey = key + ':' + today;
      if (!reports.has(ordersKey) || reports.get(ordersKey).expires <= Date.now()) {
        if (reports.size >= 20) reports.delete(reports.keys().next().value);
        const entry = { expires: Infinity };
        entry.result = (async () => {
          async function loadReport(auth, from, to) {
            const shops = shopsForMarket(await getShops(auth.config, auth.token), market);
            if (!shops.length) throw new ShopError(403, '授权结果中没有可读取的「' + marketName + '」。');
            return {
              shops: shops.map(shop => String(shop.name || marketName)),
              ...await readOrders(auth.config, auth.token, shops, dateBoundary(from, timeZone), dateBoundary(to, timeZone, true), market),
            };
          }
          async function fetchRange(from, to) {
            const auth = await authorizedConnection(market, undefined, namespace);
            const recent = rejectedOrders.get(market);
            if (recent?.access === auth.token.access && recent.until > Date.now()) throw recent.error;
            try {
              return await loadReport(auth, from, to);
            } catch (error) {
              if (!error.shopAuthorizationMismatch) throw error;
              const refreshed = await authorizedConnection(market, auth.token.access, namespace);
              try {
                return await loadReport(refreshed, from, to);
              } catch (retryError) {
                if (!retryError.shopAuthorizationMismatch) throw retryError;
                const reference = retryError.requestId ? ' 请求编号 ' + retryError.requestId + '。' : '';
                const rejection = new ShopError(403, 'TikTok Shop 已识别「' + marketName + '」，但订单接口仍拒绝访问。请用该店主账号重新授权。' + reference);
                rejectedOrders.set(market, { access: refreshed.token.access, until: Date.now() + 60_000, error: rejection });
                throw rejection;
              }
            }
          }
          async function load(from, to) {
            try {
              return await fetchRange(from, to);
            } catch (error) {
              if (!(error instanceof OrderPaginationError) || from === to) throw error;
              const middle = shiftReportDay(from, Math.floor((Date.parse(to) - Date.parse(from)) / (2 * dayMs)));
              const left = await load(from, middle);
              const right = await load(shiftReportDay(middle, 1), to);
              return mergeShopReports([left, right]);
            }
          }
          const { days, localDays } = await readDailyReports({
            namespace: 'orders:v1:' + namespace, first, last, today, load, split: shopReportDay,
          });
          entry.expires = Date.now() + 60_000;
          return { ...mergeShopReports(days), localDays, updatedAt: new Date().toISOString() };
        })().catch(error => {
          if (reports.get(ordersKey) === entry) reports.delete(ordersKey);
          throw error;
        });
        reports.set(ordersKey, entry);
      }
      const { catalogs, ...report } = await reports.get(ordersKey).result;
      sendJson(response, 200, url.searchParams.get('products') === '1' ? { ...report, catalogs } : report);
    } catch (error) {
      const status = error instanceof ShopError ? error.status : 500;
      if (status === 500) console.error('TikTok Shop request failed:', error.name);
      sendJson(response, status, { message: status === 500 ? '暂时无法处理 TikTok Shop 请求。' : error.message });
    }
  };
}
