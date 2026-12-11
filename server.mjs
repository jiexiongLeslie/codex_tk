import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fetchCreativeMetadata, fetchCreatives, findCreativeMedia, hasStoredCreative, liveAccountIds, loadSnapshot, readCreativeLibrary, refreshSnapshot } from './ad-data.mjs';
import { createShopHandler } from './shop-data.mjs';

const host = '192.168.7.248';
const port = 7788;
const origin = `http://${host}:${port}`;
const autoSyncInterval = 60 * 60 * 1000;
const autoSync = {state:'scheduled',nextAt:null,lastAttemptAt:null,lastUpdatedAt:null};

async function syncAds() {
  const result=await refreshSnapshot();
  autoSync.lastUpdatedAt=result.snapshot.asOf;
  return result;
}

async function runScheduledAdSync() {
  const started=Date.now();
  autoSync.state='running';
  autoSync.lastAttemptAt=new Date(started).toISOString();
  const next=started+autoSyncInterval;
  autoSync.nextAt=new Date(next).toISOString();
  try {
    const result=await syncAds();
    autoSync.state=result.mode==='live'?'ready':'no-account';
  } catch (error) {
    autoSync.state='failed';
    console.error('Scheduled TikTok Ads sync failed:',error.message);
  } finally {
    const wait=Math.max(1000,next-Date.now());
    autoSync.nextAt=new Date(Date.now()+wait).toISOString();
    setTimeout(runScheduledAdSync,wait).unref();
  }
}

const dashboard = new URL('./dashboard.html', import.meta.url);
const mark = new URL('./tk-mark.svg', import.meta.url);
const roadmap = new URL('./roadmap.html', import.meta.url);
const shop = new URL('./shop.html', import.meta.url);
const assets = new Map([
  ['/', [dashboard, 'text/html; charset=utf-8']],
  ['/dashboard.html', [dashboard, 'text/html; charset=utf-8']],
  ['/tk-mark.svg', [mark, 'image/svg+xml']],
  ['/roadmap.html', [roadmap, 'text/html; charset=utf-8']],
  ['/shop.html', [shop, 'text/html; charset=utf-8']],
  ['/fbt-dashboard.html', [new URL('./fbt-dashboard.html', import.meta.url), 'text/html; charset=utf-8']],
  ['/vendor/sheetjs-0.20.3.min.js', [new URL('./vendor/sheetjs-0.20.3.min.js', import.meta.url), 'text/javascript; charset=utf-8']],
  ['/dashboard-theme.css', [new URL('./dashboard-theme.css', import.meta.url), 'text/css; charset=utf-8']],
  ['/overview.mjs', [new URL('./overview.mjs', import.meta.url), 'text/javascript; charset=utf-8']],
  ['/shop-funnel.mjs', [new URL('./shop-funnel.mjs', import.meta.url), 'text/javascript; charset=utf-8']],
  ['/product-analysis.mjs', [new URL('./product-analysis.mjs', import.meta.url), 'text/javascript; charset=utf-8']],
  ['/fbt-inventory.mjs', [new URL('./fbt-inventory.mjs', import.meta.url), 'text/javascript; charset=utf-8']],
  ['/fbt-xlsx.mjs', [new URL('./fbt-xlsx.mjs', import.meta.url), 'text/javascript; charset=utf-8']],
  ['/creative-library.mjs', [new URL('./creative-library.mjs', import.meta.url), 'text/javascript; charset=utf-8']],
]);
const creativeDownloads = new Map();
const publicDownloaderCa = process.env.TK_DOWNLOADER_CA ||
  new URL('../workbuddy_avsupport_downloader/certs/cert.pem', import.meta.url);
let publicDownloadsActive = 0;

function downloadTicket(id,url,source='tiktok') {
  const now=Date.now();
  for (const [key,value] of creativeDownloads) if (value.expires<=now) creativeDownloads.delete(key);
  if (creativeDownloads.size>=100) creativeDownloads.delete(creativeDownloads.keys().next().value);
  const ticket=randomBytes(24).toString('hex');
  creativeDownloads.set(ticket,{id,url,source,expires:now+5*60_000});
  return '/api/ads/creative-download?ticket='+ticket;
}

async function requestPublicVideo(id,signal) {
  const ca=await readFile(publicDownloaderCa);
  const body=JSON.stringify({url:`https://www.tiktok.com/@_/video/${id}`});
  return new Promise((resolve,reject)=>{
    const upstream=httpsRequest('https://127.0.0.1:5000/api/stream-download',{
      method:'POST',ca,servername:'video-downloader',signal,
      headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)},
    },resolve);
    upstream.once('error',reject);
    upstream.end(body);
  });
}

async function sendPublicVideo(id,response,signal) {
  if (publicDownloadsActive>=3) {
    sendJson(response,429,{message:'正在处理其他视频，请稍后重试。'});
    return;
  }
  publicDownloadsActive++;
  try {
    const file=await requestPublicVideo(id,signal);
    const type=file.headers['content-type']?.split(';',1)[0].trim().toLowerCase();
    if (file.statusCode!==200 || type!=='video/mp4') {
      file.destroy();
      if (file.statusCode===403) sendJson(response,403,{message:'TikTok 要求登录查看这条视频，当前下载服务无法获取。'});
      else if (file.statusCode===429) sendJson(response,429,{message:'视频下载请求太频繁，请稍后重试。'});
      else sendJson(response,502,{message:'5000 服务未能解析这条 TikTok 视频，请稍后重试。'});
      return;
    }
    const length=file.headers['content-length'];
    response.writeHead(200,{
      'Content-Type':'video/mp4',
      'Content-Disposition':`attachment; filename="TikTok-${id}.mp4"`,
      ...(length && /^\d+$/.test(length) ? {'Content-Length':length} : {}),
    });
    await pipeline(file,response,{signal});
  } finally {
    publicDownloadsActive--;
  }
}

async function sendCreativeDownload(request,response) {
  if (request.method!=='GET') {
    response.setHeader('Allow','GET');
    sendJson(response,405,{message:'请求方法不受支持。'});
    return;
  }
  const query=new URL(request.url,origin).searchParams;
  const download=creativeDownloads.get(query.get('ticket'));
  if (!download || download.expires<=Date.now()) {
    sendJson(response,404,{message:'下载链接已过期，请重新打开素材详情。'});
    return;
  }
  const controller=new AbortController();
  response.once('close',()=>controller.abort());
  try {
    if (download.source==='public') {
      await sendPublicVideo(download.id,response,AbortSignal.any([controller.signal,AbortSignal.timeout(180_000)]));
      return;
    }
    const file=await fetch(download.url,{redirect:'error',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(90_000)])});
    const type=file.headers.get('content-type')?.split(';',1)[0].trim().toLowerCase();
    const extension={'video/mp4':'mp4','video/webm':'webm','video/quicktime':'mov'}[type];
    if (!file.ok || !extension || !file.body) {
      await file.body?.cancel();
      sendJson(response,502,{message:'TikTok 暂未提供可下载的视频文件，请重新打开素材详情。'});
      return;
    }
    response.writeHead(200,{
      'Content-Type':type,
      'Content-Disposition':'attachment; filename="TikTok-'+download.id+'.'+extension+'"',
    });
    await pipeline(Readable.fromWeb(file.body),response);
  } catch {
    if (!response.headersSent && !response.destroyed) sendJson(response,502,{message:download.source==='public'
      ? '暂时无法连接 5000 下载服务，请稍后重试。' : '视频下载失败，请重新打开素材详情后重试。'});
  }
}

function sendJson(response, status, payload) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(payload));
}

async function readJson(request) {
  let body = '';
  for await (const chunk of request) {
    body += chunk.toString('utf8');
    if (body.length > 2048) throw new Error('查询参数过长。');
  }
  return JSON.parse(body);
}

async function handleAds(request, response, path) {
  const method = ['/api/ads/snapshot','/api/ads/sync-status','/api/ads/creative-library'].includes(path) ? 'GET' : 'POST';
  if (request.method !== method) {
    response.setHeader('Allow', method);
    sendJson(response, 405, { message: '请求方法不受支持。' });
    return;
  }
  if (method === 'POST' && request.headers.origin !== origin) {
    sendJson(response, 403, { message: '请从局域网看板中发起查询。' });
    return;
  }
  try {
    if (path === '/api/ads/sync-status') {
      sendJson(response,200,autoSync);
    } else if (path === '/api/ads/snapshot') {
      const snapshot = await loadSnapshot();
      const accounts = liveAccountIds(snapshot);
      sendJson(response, 200, { liveConfigured: accounts.length > 0, liveAccountIds: accounts, snapshot });
    } else if (path === '/api/ads/creative-library') {
      const query = new URL(request.url, origin).searchParams;
      const result = await readCreativeLibrary(Object.fromEntries(query));
      sendJson(response, result.mode === 'invalid' ? 400 : 200, result);
    } else if (path === '/api/ads/refresh') {
      const result = await syncAds();
      const accounts = liveAccountIds(result.snapshot);
      sendJson(response, 200, { liveConfigured: accounts.length > 0, liveAccountIds: accounts, ...result });
    } else {
      const input = await readJson(request).catch(() => null);
      if (!input || typeof input !== 'object') {
        sendJson(response, 400, { message: '请求参数格式不正确。' });
        return;
      }
      if (path === '/api/ads/creative-media') {
        const {downloadable,...media}=await findCreativeMedia(input);
        sendJson(response,media.state==='invalid'?400:200,{...media,download:downloadable?downloadTicket(input.id,downloadable):null});
      } else if (path === '/api/ads/creative-metadata') {
        const metadata=await fetchCreativeMetadata(input);
        sendJson(response,metadata?200:400,metadata || {message:'素材信息查询参数无效。'});
      } else if (path === '/api/ads/creative-public-download') {
        const download=hasStoredCreative(input)?downloadTicket(input.id,null,'public'):null;
        sendJson(response,download?200:404,download?{download}:{message:'本地报表中没有这条素材。'});
      } else {
        const result = await fetchCreatives(input);
        sendJson(response, result.mode === 'invalid' ? 400 : 200, result);
      }
    }
  } catch (error) {
    console.error('Ad data request failed:', error.name);
    const message = /^(?:[\u3400-\u9fff]|TikTok )/.test(error.message)
      ? error.message : '暂时无法读取广告数据，现有数据保留。';
    sendJson(response, 502, { message });
  }
}

const handleShop = createShopHandler(port, sendJson, readJson);

async function handleRequest(request, response, isLocal = false) {
  const path = request.url?.split('?', 1)[0];
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');

  if (path?.startsWith('/api/tiktok-shop/')) {
    const expectedHost = isLocal ? `localhost:${port}` : `${host}:${port}`;
    if (request.headers.host !== expectedHost) {
      response.writeHead(404).end();
      return;
    }
    await handleShop(request, response, new URL(origin + request.url), isLocal);
    return;
  }

  if (path === '/api/ads/creative-download') {
    await sendCreativeDownload(request,response);
    return;
  }
  if (['/api/ads/snapshot', '/api/ads/sync-status', '/api/ads/refresh', '/api/ads/creatives', '/api/ads/creative-library', '/api/ads/creative-media', '/api/ads/creative-metadata', '/api/ads/creative-public-download'].includes(path)) {
    await handleAds(request, response, path);
    return;
  }

  const asset = assets.get(path);
  if (!asset) {
    response.writeHead(404).end();
    return;
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return;
  }

  if (path === '/roadmap.html') {
    response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'");
  }
  if (path === '/fbt-dashboard.html') {
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'");
  }
  if (path === '/shop.html') {
    response.setHeader('Referrer-Policy', 'no-referrer');
    const embedded = new URL(origin + request.url).searchParams.get('embedded') === '1';
    const frameAncestors = embedded ? "'self'" : "'none'";
    response.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self'; frame-ancestors ${frameAncestors}; base-uri 'none'; form-action 'none'`);
  }

  try {
    const [file, type] = asset;
    let page = await readFile(file);
    if (path === '/fbt-dashboard.html') {
      try {
        const raw = await readFile(new URL('./fbt-inventory.local.json', import.meta.url), 'utf8');
        const cache = JSON.stringify(JSON.parse(raw)).replace(/</g, '\\u003c');
        const marker = 'window.__SUNLU_EMBEDDED_CACHE__={};';
        page = Buffer.from(page.toString('utf8').replace(marker, () => 'window.__SUNLU_EMBEDDED_CACHE__='+cache+';'));
      } catch (error) {
        if (error.code !== 'ENOENT') console.error('Could not read the local FBT inventory baseline:', error.name);
      }
    }
    response.writeHead(200, {
      'Content-Type': type,
      'Content-Length': page.length,
    });
    response.end(request.method === 'HEAD' ? undefined : page);
  } catch (error) {
    console.error('Could not read dashboard asset:', error.message);
    response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Dashboard unavailable');
  }
}

const server = createServer((request, response) => handleRequest(request, response));

server.on('error', (error) => {
  console.error(`Dashboard server could not start: ${error.message}`);
  process.exitCode = 1;
});

server.listen(port, host, () => {
  console.log(`SUNLU TikTok dashboard listening at http://${host}:${port}/`);
  void runScheduledAdSync();
});

for (const loopback of ['127.0.0.1', '::1']) {
  const localServer = createServer((request, response) => handleRequest(request, response, true));
  localServer.on('error', error => {
    console.error(`TikTok Shop loopback listener ${loopback} could not start: ${error.code}`);
  });
  localServer.listen(port, loopback);
}
