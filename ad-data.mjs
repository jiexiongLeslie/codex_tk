import { execFile } from 'node:child_process';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { readDailyReports, readStoredDailyRange } from './report-storage.mjs';
import { cachedVideoTitle, productListings, readCreativeMetadata } from './creative-metadata.mjs';

const snapshotFile = new URL('./ads-snapshot.json', import.meta.url);
const pendingFile = new URL('./ads-snapshot.pending.json', import.meta.url);
const api = 'https://business-api.tiktok.com/open_api/v1.3/';
const reportPath = 'gmv_max/report/get/';
const dateFormat = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });
const creativeDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' });
const dayMs = 86_400_000;
const pageSize = 100;
const gmvMetrics = ['cost', 'orders', 'gross_revenue', 'currency'];
const reportKinds = ['gmv', 'standard', 'campaigns', 'products'];
const shift = (day, offset) => new Date(Date.parse(day) + offset * dayMs).toISOString().slice(0, 10);
const idValid = value => typeof value === 'string' && /^\d{5,30}$/.test(value);
const dayValid = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) && shift(value, 0) === value;
const nonzero = row => [row.spend, row.orders, row.revenue].some(value => value != null && value !== 0);

async function readAuthorization() {
  if (process.platform !== 'win32' || !process.env.LOCALAPPDATA) return null;
  const path = join(process.env.LOCALAPPDATA, 'CodexTkAds', 'marketing-access.json');
  try {
    const saved = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
    if (!Array.isArray(saved.advertiser_ids) || !saved.advertiser_ids.length ||
        !saved.advertiser_ids.every(idValid) || typeof saved.protected_token !== 'string') return null;

    const command = `
      $ErrorActionPreference = 'Stop'
      Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Security/Microsoft.PowerShell.Security.psd1')
      $protected = [Console]::In.ReadToEnd()
      [Console]::Write([System.Net.NetworkCredential]::new('', (ConvertTo-SecureString $protected)).Password)
    `;
    const encoded = Buffer.from(command, 'utf16le').toString('base64');
    const decrypt = promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: 10000, maxBuffer: 8192 });
    decrypt.child.stdin.on('error', () => {});
    decrypt.child.stdin.end(saved.protected_token);
    const { stdout } = await decrypt;
    return { token: stdout.trim(), accounts: new Set(saved.advertiser_ids) };
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('Could not load TikTok Ads credentials.');
    return null;
  }
}

const authorization = await readAuthorization();
export const liveConfigured = () => Boolean(authorization?.token);
export const liveAccountIds = snapshot => liveConfigured()
  ? snapshot.accounts.map(([id]) => id).filter(id => authorization.accounts.has(id))
  : [];
export const loadSnapshot = async () => JSON.parse(await readFile(snapshotFile, 'utf8'));

async function request(path, params) {
  const url = new URL(path, api);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, typeof value === 'string' ? value : JSON.stringify(value));
  }
  const response = await fetch(url, {
    headers: { 'Access-Token': authorization.token },
    signal: AbortSignal.timeout(20000),
    redirect: 'error',
  });
  if (response.status === 429) {
    const error = new Error('TikTok 广告 API 限流，请稍后重试。');
    error.rateLimited = true;
    throw error;
  }
  if (!response.ok) {
    const error = new Error(`TikTok 广告 API 请求失败（HTTP ${response.status}）。`);
    error.temporary = [500, 502, 503, 504].includes(response.status);
    throw error;
  }
  const result = await response.json();
  if (result.code !== 0) {
    const reference = typeof result.request_id === 'string' && /^[a-z0-9]+$/i.test(result.request_id)
      ? `，请求编号 ${result.request_id}` : '';
    const error = new Error(`TikTok 广告 API 拒绝查询（${Number(result.code) || '未知错误'}${reference}）。`);
    error.providerCode = Number(result.code);
    error.rateLimited = error.providerCode === 40100;
    error.temporary = error.providerCode === 51010;
    throw error;
  }
  return result.data;
}

async function requestWithRetry(path, params, delays) {
  for (const [attempt, wait] of delays.entries()) {
    if (wait) await delay(wait);
    try {
      return await request(path, params);
    } catch (error) {
      const canRetry = error.rateLimited || error.temporary ||
        error.name === 'TimeoutError' || error.cause?.code === 'UND_ERR_CONNECT_TIMEOUT';
      if (!canRetry || attempt === delays.length - 1) throw error;
    }
  }
}

let gmvReportQueue = Promise.resolve();

function requestGmvReport(params) {
  const result = gmvReportQueue.then(() => requestWithRetry(reportPath, params, [1000, 3000, 8000, 15000]));
  gmvReportQueue = result.then(() => {}, () => {});
  return result;
}

async function report(path, params) {
  const rows = [];
  let totalPages;
  for (let page = 1; page <= (totalPages ?? 1); page++) {
    const pageParams = { ...params, page, page_size: pageSize };
    const result = await (path === reportPath ? requestGmvReport(pageParams) : requestWithRetry(path, pageParams, [0, 1500, 4500]));
    const count = result?.page_info?.total_page;
    if (!Array.isArray(result?.list) || !Number.isSafeInteger(count) || count < 0 || count > 100 ||
        (totalPages !== undefined && count !== totalPages)) {
      throw new Error('TikTok 广告报表分页无效，请缩短日期区间后重试。');
    }
    totalPages = count;
    rows.push(...result.list);
  }
  return rows;
}

function metric(raw) {
  if (raw == null || raw === '' || raw === '-') return null;
  const value = Number(raw);
  if (typeof raw === 'boolean' || !Number.isFinite(value)) throw new Error('TikTok 广告报表包含无效指标。');
  return value;
}

function dailyRow(row, account, start, end, knownCurrency) {
  const { dimensions, metrics } = row;
  const date = dimensions?.stat_time_day?.slice(0, 10);
  // Item-level GMV Max rows can return "0" for the currency of a USD product.
  const currency = metrics?.currency === '0' && knownCurrency ? knownCurrency : metrics?.currency;
  if (!dayValid(date) || date < start || date > end || !metrics ||
      (dimensions.advertiser_id !== undefined && dimensions.advertiser_id !== account) ||
      currency !== 'USD') {
    throw new Error('TikTok 广告报表返回超出预期的账户、日期或币种，保留现有快照。');
  }
  return { date, account, currency };
}

function gmvRow(row, account, start, end, knownCurrency) {
  return {
    ...dailyRow(row, account, start, end, knownCurrency),
    spend: metric(row.metrics.cost),
    orders: metric(row.metrics.orders),
    revenue: metric(row.metrics.gross_revenue),
  };
}

function dimensionId(row, field) {
  const value = row.dimensions?.[field];
  if (field === 'item_id' && value === '-1') return value;
  if (!idValid(value)) throw new Error('TikTok 广告报表返回无效标识。');
  return value;
}

async function getStores(account) {
  const result = await requestWithRetry('gmv_max/store/list/', { advertiser_id: account }, [0, 1500, 4500]);
  if (!Array.isArray(result?.store_list)) throw new Error('TikTok 广告 API 返回的店铺列表无效。');
  const stores = result.store_list
    .filter(store => store.is_gmv_max_available && store.store_status === 'ACTIVE')
    .map(store => store.store_id);
  if (!stores.every(idValid)) throw new Error('TikTok 广告 API 返回无效的店铺 ID。');
  return [...new Set(stores)];
}

async function refreshAccount(previous, account, start, end) {
  const dates = { advertiser_id: account, start_date: start, end_date: end };
  const [standardRows, stores] = await Promise.all([
    report('report/integrated/get/', {
      ...dates, service_type: 'AUCTION', report_type: 'BASIC', data_level: 'AUCTION_ADVERTISER',
      dimensions: ['advertiser_id', 'stat_time_day'], metrics: ['spend', 'impressions', 'clicks', 'currency'],
    }),
    getStores(account),
  ]);
  const standard = standardRows.map(row => ({
    ...dailyRow(row, account, start, end),
    spend: metric(row.metrics.spend), impressions: metric(row.metrics.impressions), clicks: metric(row.metrics.clicks),
  }));
  const gmv = [];
  const campaigns = [];
  const products = [];
  const previousTypes = new Map(previous.campaigns
    .filter(row => row.account === account && row.type)
    .map(row => [row.id, row.type]));
  if (stores.length) {
    for (let first = start; first <= end; first = shift(first, 7)) {
      const last = [shift(first, 6), end].sort()[0];
      const params = { ...dates, store_ids: stores, start_date: first, end_date: last };
      const [totals, campaignRows] = await Promise.all([
        report(reportPath, { ...params, dimensions: ['advertiser_id', 'stat_time_day'], metrics: gmvMetrics }),
        report(reportPath, { ...params, dimensions: ['campaign_id', 'stat_time_day'], metrics: [...gmvMetrics, 'campaign_name'] }),
      ]);
      gmv.push(...totals.map(row => gmvRow(row, account, first, last)));
      const batchCampaigns = campaignRows.map(row => ({
        ...gmvRow(row, account, first, last),
        id: dimensionId(row, 'campaign_id'),
        name: String(row.metrics.campaign_name ?? ''),
      })).filter(nonzero);
      campaigns.push(...batchCampaigns);
      const ids = [...new Set(batchCampaigns.filter(row => previousTypes.get(row.id) !== 'LIVE').map(row => row.id))];
      for (let offset = 0; offset < ids.length; offset += 10) {
        const campaignIds = ids.slice(offset, offset + 10);
        const productRows = await report(reportPath, {
          ...params, dimensions: ['campaign_id', 'item_group_id', 'stat_time_day'],
          metrics: gmvMetrics, filtering: { campaign_ids: campaignIds },
        });
        for (const row of productRows) {
          const product = gmvRow(row, account, first, last);
          if (!nonzero(product)) continue;
          const campaign = dimensionId(row, 'campaign_id');
          if (!campaignIds.includes(campaign)) throw new Error('TikTok 商品报表返回了其他系列的数据。');
          products.push({ ...product, campaign, id: dimensionId(row, 'item_group_id') });
        }
      }
    }
  }
  const returnedDates = new Set(gmv.map(row => row.date));
  if (previous.gmv.some(row => row.account === account && row.date >= start && row.date <= end &&
      nonzero(row) && !returnedDates.has(row.date))) {
    throw new Error('TikTok GMV Max 报表缺少已有数据的日期，保留现有快照。');
  }
  const productCampaigns = new Set(products.map(row => row.campaign));
  for (const row of campaigns) row.type = previousTypes.get(row.id) || (productCampaigns.has(row.id) ? 'PRODUCT' : '');
  return { gmv, standard, campaigns, products };
}

async function updateSnapshot(previous, accounts) {
  const end = dateFormat.format(new Date());
  const latest = previous.days.at(-1);
  if (end < latest) throw new Error('服务器日期早于当前快照日期。');
  const previousCoverage = previous.tiktokAdsRefreshedThrough || {};
  const earliestOpenDay = creativeDate.format(new Date());
  const starts = new Map(accounts.map(account => {
    const covered = previousCoverage[account];
    const start = dayValid(covered) && covered <= end ? [covered, earliestOpenDay].sort()[0] : shift(latest, -1);
    return [account, [start, shift(end, -28), previous.days[0]].sort().at(-1)];
  }));
  const updates = await Promise.all(accounts.map(account => refreshAccount(previous, account, starts.get(account), end)));
  const next = { ...previous };
  for (const kind of reportKinds) {
    next[kind] = previous[kind]
      .filter(row => !starts.has(row.account) || row.date < starts.get(row.account) || row.date > end)
      .concat(updates.flatMap(result => result[kind]))
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  next.tiktokAdsRefreshedThrough = { ...previousCoverage, ...Object.fromEntries(accounts.map(id => [id, end])) };
  const daysToAdd = Math.round((Date.parse(end) - Date.parse(latest)) / dayMs);
  next.days = previous.days.concat(Array.from({ length: daysToAdd }, (_, index) => shift(latest, index + 1)));
  next.asOf = new Date().toISOString();
  await writeFile(pendingFile, JSON.stringify(next), 'utf8');
  await rename(pendingFile, snapshotFile);
  return next;
}

let refreshing;
export async function refreshSnapshot() {
  refreshing ??= (async () => {
    const snapshot = await loadSnapshot();
    const accounts = liveAccountIds(snapshot);
    if (!accounts.length) return { mode: 'snapshot', snapshot };
    return { mode: 'live', snapshot: await updateSnapshot(snapshot, accounts) };
  })().finally(() => { refreshing = undefined; });
  return refreshing;
}

const currentCreativeReports = new Map();

export async function fetchCreatives({ account, campaign, product, start, end }) {
  if (![account, campaign, product].every(idValid) || !dayValid(start) || !dayValid(end) ||
    start > end || Date.parse(end) - Date.parse(start) >= 30 * dayMs) {
    return { mode: 'invalid', message: '请选择同一系列和商品，并将素材查询日期控制在 30 天以内。' };
  }
  const snapshot = await loadSnapshot();
  const productRow = snapshot.products.find(row => row.account === account && row.campaign === campaign && row.id === product);
  if (!productRow) {
    return { mode: 'invalid', message: '当前商品与系列不匹配。' };
  }
  let stores;
  const namespace = ['creative:v1', account, campaign, product].join(':');
  const today = creativeDate.format(new Date());
  const { days, localDays } = await readDailyReports({
    namespace,
    first: start, last: end, today,
    split: (rows, date) => rows.filter(row => row.date === date),
    load: async (from, to) => {
      if (!liveAccountIds(snapshot).includes(account)) {
        throw new Error('这个账户的所选日期有未保存的素材数据，且当前没有在线查询授权。');
      }
      stores ??= await getStores(account);
      if (!stores.length) throw new Error('这个广告账户没有可查询的 GMV Max 店铺。');
      const reportRows = await report(reportPath, {
        advertiser_id: account, store_ids: stores, start_date: from, end_date: to,
        dimensions: ['item_id', 'stat_time_day'],
        metrics: [...gmvMetrics, 'product_impressions', 'product_clicks'],
        filtering: { campaign_ids: [campaign], item_group_ids: [product] },
      });
      return reportRows.map(row => ({
        ...gmvRow(row, account, from, to, productRow.currency), campaign, product, id: dimensionId(row, 'item_id'),
        impressions: metric(row.metrics.product_impressions), clicks: metric(row.metrics.product_clicks),
      }));
    },
  });
  const rows = days.flat();
  if (end >= today) {
    currentCreativeReports.delete(namespace);
    if (currentCreativeReports.size >= 40) currentCreativeReports.delete(currentCreativeReports.keys().next().value);
    currentCreativeReports.set(namespace,rows.filter(row=>row.date>=today));
  }
  return { mode: localDays === days.length ? 'local' : 'live', localDays, rows };
}

export async function readCreativeLibrary({ start, end, account = '' }) {
  if (!dayValid(start) || !dayValid(end) || start > end ||
      (account && !idValid(account)) || Date.parse(end) - Date.parse(start) >= 92 * dayMs) {
    return { mode:'invalid', message:'素材分析每次可查看最多 92 天的已保存报表。' };
  }
  const snapshot = await loadSnapshot();
  const accountIds = new Set(snapshot.accounts.map(([id])=>id));
  if (account && !accountIds.has(account)) return {mode:'invalid',message:'当前广告账户不在快照中。'};
  const live = new Set(liveAccountIds(snapshot));
  const groups = new Map();
  const add = (owner, campaign, product) => {
    const key = [owner,campaign,product].join(':');
    if (!groups.has(key)) groups.set(key,{account:owner,campaign,product,spend:0,days:0,canSync:live.has(owner)});
    return groups.get(key);
  };
  for (const row of snapshot.products) {
    if (row.date < start || row.date > end || (account && account !== row.account) ||
        !nonzero(row) || ![row.account,row.campaign,row.id].every(idValid)) continue;
    add(row.account,row.campaign,row.id).spend += row.spend ?? 0;
  }
  const records = readStoredDailyRange('creative:v1:' + (account ? account + ':' : ''), start, end);
  const rows = [];
  const titles = new Map();
  for (const record of records) {
    const [, , owner, campaign, product] = record.namespace.split(':');
    if (!accountIds.has(owner)) continue;
    add(owner,campaign,product).days++;
    for (const row of record.rows) {
      if (!idValid(row.id) || row.account !== owner || row.campaign !== campaign || row.product !== product || row.date !== record.date) continue;
      if (!titles.has(row.id)) titles.set(row.id,cachedVideoTitle(row.id));
      rows.push(titles.get(row.id) ? {...row,title:titles.get(row.id)} : row);
    }
  }
  const combos = [...groups.values()];
  return {mode:'local', combos, rows, products:[...productListings(combos,snapshot.accounts).values()]};
}

export async function fetchCreativeMetadata({start,end,account,videoIds=[],productIds=[]}) {
  if (!Array.isArray(videoIds) || !Array.isArray(productIds) || videoIds.length>15 || productIds.length>12 ||
      ![...videoIds,...productIds].every(idValid)) return null;
  const library = await readCreativeLibrary({start,end,account});
  if (library.mode==='invalid') return null;
  const allowed = new Set(library.rows.map(row=>row.id));
  for (const rows of currentCreativeReports.values()) for (const row of rows) {
    if ((!account || account===row.account) && row.date>=start && row.date<=end) allowed.add(row.id);
  }
  return readCreativeMetadata([...new Set(videoIds)].filter(id=>allowed.has(id)),
    library.products.filter(product=>productIds.includes(product.id)));
}

export function hasStoredCreative({account, campaign, product, id, start, end}) {
  if (![account, campaign, product, id].every(idValid) || !dayValid(start) || !dayValid(end) ||
      start > end || Date.parse(end) - Date.parse(start) >= 92 * dayMs) return false;
  const namespace = ['creative:v1', account, campaign, product].join(':');
  return readStoredDailyRange(namespace, start, end).some(record => record.namespace === namespace &&
    record.rows.some(row => row.id === id && row.account === account && row.campaign === campaign &&
      row.product === product && row.date === record.date));
}

export function creativeCdnUrl(value) {
  if (typeof value !== 'string' || !value) return null;
  try {
    const url = new URL(value);
    const host = url.hostname;
    const accepted = /(?:^|\.)(?:tiktokcdn(?:-us|-eu)?\.com|tiktokv\.com|byteoversea\.com|ibyteimg\.com|ibytedtos\.com|byteimg\.com)$/.test(host) ||
      /^[a-z0-9-]*tiktok[a-z0-9-]*\.akamaized\.net$/.test(host);
    if (!accepted || !['http:','https:'].includes(url.protocol) || url.username || url.password || url.port) return null;
    url.protocol = 'https:';
    return url;
  } catch { return null; }
}

export async function findCreativeMedia({account,campaign,product,id}) {
  if (![account,campaign,product,id].every(idValid)) return {state:'invalid',message:'素材查询参数有误。'};
  if (!authorization?.accounts.has(account)) return {state:'unavailable',message:'这个广告账户暂无在线素材授权。'};
  const snapshot = await loadSnapshot();
  if (!snapshot.products.some(row=>row.account===account && row.campaign===campaign && row.id===product)) {
    return {state:'invalid',message:'找不到对应的系列和商品。'};
  }
  try {
    const {store_list:stores} = await request('gmv_max/store/list/',{advertiser_id:account});
    const eligible = stores.filter(shop=>shop.is_gmv_max_available && shop.store_status==='ACTIVE' &&
      [shop.store_id,shop.store_authorized_bc_id].every(idValid));
    let post;
    for (const store of eligible) {
      for (let page=1;page<=3;page++) {
        const result = await request('gmv_max/video/get/',{
          advertiser_id:account,store_id:store.store_id,store_authorized_bc_id:store.store_authorized_bc_id,
          spu_id_list:[product],page,page_size:50,need_auth_code_video:true,
        });
        if (!Array.isArray(result?.item_list)) throw new Error('TikTok 返回的素材列表格式有误。');
        post = result.item_list.find(item=>item.item_id===id);
        if (post || page >= (result.page_info?.total_page || 1)) break;
      }
      if (post) break;
    }
    if (!post) return {state:'unavailable',message:'TikTok 未在该商品的可用视频列表中返回这条素材。'};
    const video = post.video_info || {};
    let file;
    let downloadNote = '';
    if (typeof video.video_id === 'string' && /^[a-zA-Z0-9_-]{8,100}$/.test(video.video_id)) {
      try {
        const result = await request('file/video/ad/info/',{advertiser_id:account,video_ids:[video.video_id]});
        file = result?.list?.find(item=>item.video_id===video.video_id);
      } catch (error) {
        downloadNote=error.providerCode===40001?'当前广告令牌缺少素材库读取权限。':'暂时无法确认下载权限，请稍后重试。';
      }
    }
    const preview = creativeCdnUrl(video.preview_url) || creativeCdnUrl(file?.preview_url);
    const cover = creativeCdnUrl(video.video_cover_url) || creativeCdnUrl(file?.video_cover_url);
    const downloadable = file?.allow_download===true ? creativeCdnUrl(file.preview_url) : null;
    return {state:preview?'ready':'unavailable',title:String(post.text || '').slice(0,240),
      preview:preview?.href,cover:cover?.href,downloadable:downloadable?.href,downloadNote,
      message:preview?'':'TikTok 未返回可用的 HTTPS 视频预览。'};
  } catch (error) {
    if (error.providerCode===40001) return {state:'missing-scope',message:'当前广告令牌缺少「获取 Product GMV Max 广告可用帖子」权限。'};
    throw error;
  }
}
