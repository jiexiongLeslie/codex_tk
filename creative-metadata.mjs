import { readOrderProductTitles, readStoredReport, storeReport } from './report-storage.mjs';

const namespace = 'creative-metadata:v1';
const dayMs = 86_400_000;
const tiktok = 'https://www.tiktok.com';
const shop = 'https://shop.tiktok.com';
const productId = /^\d{5,30}$/;
const pending = new Map();
const lanes = Array.from({length:4},()=>Promise.resolve());
let nextLane = 0;

const titleText = value => typeof value === 'string' ? value.replace(/\s+/g,' ').trim().slice(0,300) : '';

function accountMarket(name) {
  const market = name?.match(/(?:^|[ _-])(US|DE|FR|IT|UK|GB|TH|ES|MX|BR|IE)\s*$/i)?.[1].toUpperCase();
  return market === 'UK' ? 'GB' : market;
}

function productUrl(id, market) {
  const url = new URL('/view/product/'+id, shop);
  if (market) url.searchParams.set('region',market);
  return url.href;
}

export function productListings(combos, accounts) {
  const listings = new Map();
  const orderTitles = new Map();
  const names = new Map(accounts);
  const wanted = new Set(combos.map(combo=>combo.product));
  if (wanted.size) for (const entry of readOrderProductTitles()) {
    if (wanted.has(entry.id) && !orderTitles.has(entry.id)) orderTitles.set(entry.id,entry);
  }
  for (const {account,product} of combos) {
    if (listings.has(product)) continue;
    const entry = orderTitles.get(product);
    const sourceMarket = entry?.namespace.split(':')[3];
    const market = (sourceMarket === 'US-HK' ? 'US' : sourceMarket) || accountMarket(names.get(account));
    const cached = readStoredReport(namespace,'product:'+product)?.value;
    listings.set(product,{id:product,market,title:titleText(entry?.title) || cached?.title || '',
      url:cached?.url || productUrl(product,market)});
  }
  return listings;
}

export function cachedVideoTitle(id) {
  return readStoredReport(namespace,'video:'+id)?.value?.title || '';
}

async function readPage(url) {
  const response = await fetch(url,{redirect:'manual',signal:AbortSignal.timeout(7000)});
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 404 || response.status === 410) return '';
    throw new Error('TikTok metadata unavailable');
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 2_000_000) throw new Error('TikTok metadata response too large');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function loadVideoTitle(id) {
  const html = await readPage(tiktok+'/@_/video/'+id);
  const initial = html.match(/<script\b[^>]*\bid="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([^]*?)<\/script>/i)?.[1];
  if (!initial) return null;
  const video = JSON.parse(initial).__DEFAULT_SCOPE__?.['webapp.video-detail']?.itemInfo?.itemStruct;
  const title = String(video?.id) === id ? titleText(video?.title) || titleText(video?.desc) : '';
  return title ? {title} : null;
}

function decodeEntities(value) {
  const entities = {amp:'&',quot:'"',apos:"'",lt:'<',gt:'>',nbsp:' '};
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|quot|apos|lt|gt|nbsp);/gi,(entity,key)=>{
    if (key[0] !== '#') return entities[key.toLowerCase()] || entity;
    const code = key[1].toLowerCase()==='x' ? parseInt(key.slice(2),16) : Number(key.slice(1));
    return code>0 && code<=0x10ffff ? String.fromCodePoint(code) : entity;
  });
}

async function loadProductTitle({id,market,url}) {
  const path = market ? new URL(`/${market.toLowerCase()}/pdp/product/${id}`,shop).href : url;
  const html = await readPage(path);
  const canonical = html.match(/<link\b[^>]*\brel="canonical"[^>]*\bhref="([^"]+)"/i)?.[1];
  const ogTitle = html.match(/<meta\b[^>]*\bproperty="og:title"[^>]*\bcontent="([^"]+)"/i)?.[1];
  if (!canonical || !ogTitle) return null;
  const link = new URL(decodeEntities(canonical));
  if (link.origin!==shop || !link.pathname.includes('/pdp/') || !link.pathname.endsWith('/'+id)) return null;
  const title = titleText(decodeEntities(ogTitle));
  return title ? {title,url:link.origin+link.pathname} : null;
}

function lookup(key,load) {
  const cached = readStoredReport(namespace,key);
  if (cached?.expires > Date.now()) return Promise.resolve(cached.value);
  if (pending.has(key)) return pending.get(key);
  if (pending.size >= 60) return Promise.resolve(cached?.value || null);
  const lane = nextLane++ % lanes.length;
  const result = lanes[lane].then(async ()=>{
    const value = await load();
    const resolved = value || cached?.value || null;
    storeReport(namespace,key,{value:resolved,expires:Date.now()+(value ? 30*dayMs : 4*60*60_000)});
    return resolved;
  }).catch(()=>cached?.value || null).finally(()=>pending.delete(key));
  lanes[lane] = result;
  pending.set(key,result);
  return result;
}

export async function readCreativeMetadata(videoIds, products) {
  const [videos,listings] = await Promise.all([
    Promise.all(videoIds.filter(id=>typeof id==='string'&&productId.test(id)).map(async id=>
      ({id,title:(await lookup('video:'+id,()=>loadVideoTitle(id)))?.title || ''}))),
    Promise.all(products.map(async product=>{
      if (product.title) return product;
      const resolved = await lookup('product:'+product.id,()=>loadProductTitle(product));
      return resolved ? {...product,...resolved} : product;
    })),
  ]);
  return {videos,products:listings};
}
