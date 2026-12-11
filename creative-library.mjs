const dayMs = 86_400_000;
const pairKey = row => [row.account,row.campaign,row.product].join(':');
const campaignKey = row => row.account + ':' + row.campaign;
const columns = [
  ['spend','花费','money'],['orders','归因订单','int'],['revenue','归因收入','money'],
  ['roi','ROI','ratio'],['cpa','单均成本','money'],['cpm','CPM','money'],['impressions','展示','int'],['clicks','点击','int'],['ctr','CTR','pct'],
];
const trendMetrics = [
  ...columns.filter(([key])=>['orders','spend','roi'].includes(key)),
  ['cpm','CPM','money','按素材每日花费 ÷ 商品展示次数 × 1,000 计算。展示为 0 或缺失时留空。'],
  ['revenue','归因 GMV','money','采用 TikTok GMV Max 素材报表的归因成交金额，按日显示。'],
];

export function createCreativeLibrary({request,collect,divide,format,html,plotTrend}) {
  const el = suffix => document.getElementById('library-' + suffix);
  const sessionReports = new Map();
  const videoTitles = new Map(), productInfo = new Map();
  const requestedVideos = new Set(), requestedProducts = new Set();
  let context, rangeKey, loaded, loading = false, error = '', busy = false, revision = 0;
  let sorting = 'orders', descending = true, page = 0;
  let visibleRows = [];
  let detail;
  const campaignName = row => context.campaignNames.get(row.account+'|'+row.campaign) || row.campaign;
  const accountName = row => context.accountNames.get(row.account) || row.account;
  const days = () => Math.round((Date.parse(context.end)-Date.parse(context.start))/dayMs)+1;
  const series = el('campaign'), products = el('product');
  const intervalKey = (start,end) => start+'|'+end;
  const videoTitle = row => videoTitles.get(row.id) || row.title || '';
  const videoLabel = row => videoTitle(row) || '标题暂缺 · '+row.id;
  const productLabel = id => productInfo.get(id)?.title || '商品 '+id;
  const cpm = ({spend,impressions})=>divide(spend == null ? null : spend*1000,impressions);

  function matches(row) {
    return (!series.value || campaignKey(row)===series.value) && (!products.value || row.product===products.value);
  }

  function withSessionReports() {
    const overrides = sessionReports.get(intervalKey(context.start,context.end));
    if (!overrides?.size) return loaded;
    const combos = loaded.combos.map(row => overrides.has(pairKey(row)) ? {...row,days:days()} : row);
    const rows = loaded.rows.filter(row=>!overrides.has(pairKey(row)));
    for (const job of combos) {
      const report = overrides.get(pairKey(job));
      if (report) rows.push(...report);
    }
    return {combos,rows};
  }

  function picker(select, entries, title) {
    const previous = select.value;
    select.replaceChildren(new Option(title,''), ...[...entries].map(([key,label])=>new Option(label,key)));
    select.value=entries.has(previous)?previous:'';
    select.disabled=!entries.size;
  }

  function scopedProducts() {
    return [...new Set((loaded?.combos || []).filter(row=>!series.value || campaignKey(row)===series.value)
      .toSorted((a,b)=>b.spend-a.spend).map(row=>row.product))];
  }

  const productObserver = new IntersectionObserver(entries=>{
    void hydrateMetadata([],entries.filter(entry=>entry.isIntersecting).map(entry=>entry.target.dataset.product));
  },{root:el('product-list')});

  function renderProducts() {
    const ids = scopedProducts();
    picker(products,new Map(ids.map(id=>[id,productLabel(id)])),'全部商品');
    const selected = productInfo.get(products.value);
    el('selected-product').hidden = !selected?.url;
    const link = el('selected-product').firstElementChild;
    if (selected?.url) {
      link.href=selected.url;
      link.textContent='打开商品 · '+productLabel(selected.id);
    }
    const details = el('product-links');
    details.hidden = !ids.some(id=>productInfo.get(id)?.url);
    productObserver.disconnect();
    if (!details.open) return;
    const list = el('product-list');
    list.replaceChildren(...ids.flatMap(id=>{
      const item=productInfo.get(id);
      if (!item?.url) return [];
      const li=document.createElement('li'), a=document.createElement('a');
      a.href=item.url;
      a.target='_blank';
      a.rel='noopener noreferrer';
      a.textContent=productLabel(id);
      li.dataset.product=id;
      li.append(a);
      return [li];
    }));
    for (const item of list.children) if (!productInfo.get(item.dataset.product)?.title) productObserver.observe(item);
  }

  async function hydrateMetadata(videoIds, productIds) {
    const videos = [...new Set(videoIds)].filter(id=>!videoTitles.has(id) && !requestedVideos.has(id)).slice(0,15);
    const items = [...new Set(productIds)].filter(id=>!productInfo.get(id)?.title && !requestedProducts.has(id)).slice(0,12);
    if (!videos.length && !items.length) return;
    videos.forEach(id=>requestedVideos.add(id));
    items.forEach(id=>requestedProducts.add(id));
    const {start,end,account}=context;
    try {
      const metadata=await request('creative-metadata',{start,end,account,videoIds:videos,productIds:items});
      for (const video of metadata.videos) if (video.title) videoTitles.set(video.id,video.title);
      for (const product of metadata.products) productInfo.set(product.id,product);
      for (const button of el('table').querySelectorAll('[data-video]')) {
        const title=videoTitles.get(button.dataset.video);
        if (title) button.textContent=button.title=title;
      }
      if (detail) el('detail-title').textContent=videoLabel(detail.row);
      if (items.length && loaded) renderProducts();
    } catch {
      videos.forEach(id=>requestedVideos.delete(id));
      items.forEach(id=>requestedProducts.delete(id));
    }
  }

  function renderOptions() {
    const combos = loaded?.combos || [];
    picker(series,new Map(combos.map(row=>[campaignKey(row),campaignName(row)+' · '+accountName(row)])),'全部系列');
    renderProducts();
    void hydrateMetadata([],scopedProducts());
  }

  function tasks(combos) {
    const allowed = combos.filter(row=>row.canSync);
    if (combos.length===1) return allowed;
    return allowed.filter(row=>row.days<days()).sort((a,b)=>b.spend-a.spend).slice(0,3);
  }

  function renderTable(records, coverage) {
    const byPlacement = new Map();
    const search = el('search').value.trim();
    for (const row of records) {
      if (!row.id.includes(search)) continue;
      const key = pairKey(row)+':'+row.id;
      if (!byPlacement.has(key)) byPlacement.set(key,[]);
      byPlacement.get(key).push(row);
    }
    const minSpend = Number(el('min-spend').value), minOrders = Number(el('min-orders').value);
    visibleRows = Array.from(byPlacement.values(), placed=>{
      const first = placed[0], metrics = collect(placed);
      return {...first,...metrics,placed,cpa:divide(metrics.spend,metrics.orders),cpm:cpm(metrics),covered:coverage.get(pairKey(first)) || 0};
    }).filter(row=>(!minSpend || row.spend>=minSpend) && (!minOrders || row.orders>=minOrders))
      .sort((a,b)=>{
        const left=a[sorting], right=b[sorting];
        if (left==null) return right==null ? 0 : 1;
        if (right==null) return -1;
        return (descending?right-left:left-right) || (b.orders??0)-(a.orders??0) || (b.spend??0)-(a.spend??0);
      });
    const count=visibleRows.length, size=15, pages=Math.max(1,Math.ceil(count/size));
    page=Math.min(page,pages-1);
    el('count').textContent=count+' 条投放记录';
    el('page').textContent=(page+1)+' / '+pages;
    el('prev').disabled=page===0;
    el('next').disabled=page===pages-1;
    if (!count) {
      const message=error || (loading?'正在读取本地素材报表…':records.length?'没有符合当前条件的素材。':'当前范围暂无可排行的素材。可补查已授权账户的素材报表。');
      el('table').innerHTML='<p class="empty">'+html(message)+'</p>';
      return;
    }
    const headings=columns.map(([key,label])=>'<th scope="col" class="num"'+(key===sorting?' aria-sort="'+(descending?'descending':'ascending')+'"':'')+'><button type="button" data-library-sort="'+key+'">'+label+(key===sorting?(descending?' ↓':' ↑'):'')+'</button></th>').join('');
    const slice=visibleRows.slice(page*size,(page+1)*size);
    const body=slice.map((row,index)=>'<tr><td><button type="button" class="link library-id" title="'+html(videoLabel(row))+'" data-video="'+html(row.id)+'" data-library-detail="'+(page*size+index)+'">'+html(videoLabel(row))+'</button></td><td>'+
      html(campaignName(row))+'<small class="drill-id">'+html(accountName(row))+' / '+html(row.product)+'</small></td>'+
      columns.map(([key,,type])=>'<td class="num">'+format(row[key],type)+'</td>').join('')+
      '<td class="num"><span class="pill '+(row.covered===days()?'ok':'')+'">'+row.covered+' / '+days()+' 天</span></td></tr>').join('');
    el('table').innerHTML='<table class="table library-table"><thead><tr><th scope="col">视频标题</th><th scope="col">系列 / 商品</th>'+headings+'<th scope="col" class="num">覆盖</th></tr></thead><tbody>'+body+'</tbody></table>';
    void hydrateMetadata(slice.map(row=>row.id),slice.map(row=>row.product));
  }

  function render() {
    const report=loaded?withSessionReports():{combos:[],rows:[]};
    const combos=report.combos.filter(matches);
    const complete=combos.filter(row=>row.days>=days()).length;
    const partial=combos.filter(row=>row.days>0 && row.days<days()).length;
    const jobs=tasks(combos);
    el('coverage').textContent=loaded ? complete+' / '+combos.length+' 组已查全，'+partial+' 组部分覆盖' : loading?'正在检查本地覆盖…':'';
    el('sync').disabled=busy || loading || days()>30 || !jobs.length;
    el('sync').classList.toggle('is-loading', busy);
    el('sync').textContent=busy?'正在补查…':jobs.length>1?'补查高花费商品（'+jobs.length+' 组）':'补查素材报表';
    el('sync').title=days()>30?'在线查询最多 30 天，请缩短日期区间。':'';
    renderTable(report.rows.filter(matches),new Map(combos.map(row=>[pairKey(row),row.days])));
  }

  async function load() {
    const version=++revision;
    const {start,end,account}=context;
    loaded=undefined;
    loading=true;
    error='';
    series.disabled=products.disabled=true;
    render();
    try {
      if (days()>92) throw new Error('素材分析每次可查看最多 92 天，请缩短日期区间。');
      const report=await request('creative-library?'+new URLSearchParams({start,end,account}));
      if (version===revision) {
        loaded=report;
        for (const product of report.products || []) productInfo.set(product.id,product);
        for (const row of report.rows) if (row.title) videoTitles.set(row.id,row.title);
      }
    } catch (failure) {
      if (version===revision) error=failure.message;
    } finally {
      if (version===revision) {
        loading=false;
        renderOptions();
        render();
      }
    }
  }

  async function sync() {
    if (el('sync').disabled || !loaded) return;
    const {start,end}=context;
    const key=intervalKey(start,end);
    const jobs=tasks(withSessionReports().combos.filter(matches));
    let completed=0;
    const failures=[];
    busy=true;
    render();
    try {
      for (const [index,{account,campaign,product}] of jobs.entries()) {
        el('status').textContent='正在读取第 '+(index+1)+' / '+jobs.length+' 组…';
        try {
          const result=await request('creatives',{account,campaign,product,start,end});
          if (result.mode!=='live' && result.mode!=='local') throw new Error(result.message || '素材查询未完成。');
          if (!sessionReports.has(key)) sessionReports.set(key,new Map());
          sessionReports.get(key).set(pairKey({account,campaign,product}),result.rows.filter(row=>/^\d{5,30}$/.test(row.id)));
          completed++;
        } catch (failure) {
          failures.push(failure.message);
        }
      }
      el('status').textContent='已读取 '+completed+' / '+jobs.length+' 组'+(failures.length?'。'+failures[0]:'。');
    } finally {
      busy=false;
      if (completed) await load();
      else render();
    }
  }

  function drawDetailTrend() {
    if (!detail || !el('dialog').open) return;
    const key=el('trend-metric').value;
    const [,label,style,note]=trendMetrics.find(metric=>metric[0]===key);
    const byDate=new Map();
    for (const placed of detail.row.placed) {
      if (!byDate.has(placed.date)) byDate.set(placed.date,[]);
      byDate.get(placed.date).push(placed);
    }
    const dates=Array.from({length:detail.days},(_,index)=>new Date(Date.parse(detail.start)+index*dayMs).toISOString().slice(0,10));
    const values=dates.map(date=>{
      const rows=byDate.get(date);
      if (!rows) return null;
      const metrics=collect(rows);
      if (key==='cpm') return cpm(metrics);
      return metrics[key];
    });
    const canvas=el('trend');
    canvas.setAttribute('aria-label','素材每日'+label);
    el('trend-note').textContent=(note || '')+'未返回素材记录的日期留空。';
    plotTrend(canvas,{dates,format:value=>format(value,style),unit:label,integer:style==='int',
      lines:[{label,values,color:'--chart-primary',fill:true}]});
  }

  function setPlayer(node) {
    el('player').replaceChildren(...(node?[node]:[]));
    el('player').hidden=!node;
  }

  async function openDetail(row) {
    const selection={row,start:context.start,days:days()};
    detail=selection;
    el('detail-title').textContent=videoLabel(row);
    el('detail-context').textContent=[accountName(row),campaignName(row),'素材 ID '+row.id,'商品 '+row.product].join(' · ');
    el('media-status').textContent='正在向 TikTok 查询素材文件…';
    el('download').hidden=true;
    const publicDownload=el('public-download');
    publicDownload.hidden=true;
    publicDownload.removeAttribute('href');
    el('embed').hidden=false;
    el('download').removeAttribute('href');
    setPlayer();
    el('dialog').showModal();
    drawDetailTrend();
    const {account,campaign,product,id}=row;
    request('creative-public-download',{account,campaign,product,id,start:context.start,end:context.end})
      .then(({download})=>{
        if (detail!==selection || !download?.startsWith('/api/ads/creative-download?ticket=')) return;
        publicDownload.href=download;
        publicDownload.hidden=false;
      }).catch(()=>{});
    try {
      const media=await request('creative-media',{account,campaign,product,id});
      if (detail!==selection) return;
      if (!videoTitle(row) && media.title) {
        videoTitles.set(id,media.title);
        el('detail-title').textContent=videoLabel(row);
      }
      const isEmbedded=Boolean(el('player').querySelector('iframe'));
      if (media.preview && !isEmbedded) {
        const video=document.createElement('video');
        video.controls=true;
        video.playsInline=true;
        video.preload='metadata';
        video.setAttribute('aria-label',media.title || '素材视频预览');
        video.src=media.preview;
        if (media.cover) video.poster=media.cover;
        video.addEventListener('error',()=>{
          if (detail!==selection) return;
          el('media-status').textContent='视频预览加载失败，可尝试 TikTok 播放器。';
          el('embed').hidden=false;
        });
        setPlayer(video);
      }
      if (media.download?.startsWith('/api/ads/creative-download?ticket=')) {
        el('download').href=media.download;
        el('download').hidden=false;
      }
      el('embed').hidden=Boolean(media.preview)||isEmbedded;
      el('media-status').textContent=media.message || media.downloadNote ||
        (media.download?'':'TikTok 尚未为这条素材提供下载权限。');
    } catch (error) {
      if (detail!==selection) return;
      el('media-status').textContent=error.message;
      el('embed').hidden=Boolean(el('player').querySelector('iframe'));
    }
  }

  el('embed').onclick=()=>{
    if (!detail) return;
    const frame=document.createElement('iframe');
    frame.title='TikTok 素材 '+detail.row.id;
    frame.referrerPolicy='no-referrer';
    frame.allowFullscreen=true;
    frame.setAttribute('sandbox','allow-scripts allow-same-origin allow-popups');
    frame.src='https://www.tiktok.com/player/v1/'+encodeURIComponent(detail.row.id)+'?rel=0';
    setPlayer(frame);
    el('embed').hidden=true;
    el('media-status').textContent='公开视频可在 TikTok 播放器中播放。';
  };
  el('trend-metric').onchange=drawDetailTrend;
  new ResizeObserver(drawDetailTrend).observe(el('trend'));
  el('dialog').addEventListener('close',()=>{
    detail=undefined;
    setPlayer();
    el('download').removeAttribute('href');
    el('public-download').removeAttribute('href');
  });

  el('sync').onclick=sync;
  series.onchange=()=>{page=0;products.value='';renderOptions();render();};
  products.onchange=()=>{page=0;renderProducts();render();if(products.value) void hydrateMetadata([],[products.value]);};
  el('product-links').ontoggle=()=>{if(el('product-links').open) renderProducts();};
  for (const id of ['search','min-spend','min-orders']) el(id).oninput=()=>{page=0;render();};
  el('prev').onclick=()=>{page--;render();};
  el('next').onclick=()=>{page++;render();};
  el('table').onclick=event=>{
    const detailButton=event.target.closest('[data-library-detail]');
    if (detailButton) { void openDetail(visibleRows[Number(detailButton.dataset.libraryDetail)]); return; }
    const key=event.target.closest('[data-library-sort]')?.dataset.librarySort;
    if (!key) return;
    descending=key===sorting?!descending:!['cpa','cpm'].includes(key);
    sorting=key;
    page=0;
    render();
    el('table').querySelector('[aria-sort] button')?.focus();
  };

  return {
    show(next) {
      context=next;
      const key=[next.start,next.end,next.account,next.asOf].join('|');
      if (key===rangeKey) return;
      rangeKey=key;
      page=0;
      el('status').textContent='';
      void load();
    },
    invalidate() { rangeKey=undefined; },
    exportReport() {
      if (!visibleRows.length) return false;
      const csvCell = value=>{
        const field=typeof value==='string'?value.replace(/^[=+@\-\t\r]/,"'$&"):String(value??'');
        return '"'+field.replace(/"/g,'""')+'"';
      };
      const rows=[['视频标题','素材 ID','广告账户','系列','商品 ID','商品标题','商品链接',...columns.map(([,label,type])=>label+(type==='money'?'（USD）':type==='pct'?'（小数）':'')),'已查天数','所选天数']];
      for (const row of visibleRows) rows.push([videoTitle(row),row.id,accountName(row),campaignName(row),row.product,productInfo.get(row.product)?.title,productInfo.get(row.product)?.url,
        ...columns.map(([key])=>row[key]),row.covered,days()]);
      const url=URL.createObjectURL(new Blob(['\uFEFF'+rows.map(row=>row.map(csvCell).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'}));
      const link=document.createElement('a');
      link.href=url; link.download='SUNLU-素材排行-'+context.start+'_'+context.end+'.csv'; link.click();
      setTimeout(()=>URL.revokeObjectURL(url),1000);
      return true;
    },
  };
}
