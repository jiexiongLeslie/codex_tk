const colsStorageKey='sunlu-product-cols-v1';
const dayMs=86_400_000;
const maxAnalysisDays=1096;
const pageSize=50;
const countFormat=new Intl.NumberFormat('zh-CN');
const amountFormat=new Intl.NumberFormat('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2});
const changeFormat=new Intl.NumberFormat('zh-CN',{style:'percent',minimumFractionDigits:2,maximumFractionDigits:2,signDisplay:'exceptZero'});
const productMetrics = [
  {key:'gmv', label:'GMV', money:true},
  {key:'merchantLive', label:'商家直播归因 GMV', money:true},
  {key:'merchantVideo', label:'商家视频归因 GMV', money:true},
  {key:'creator', label:'达人归因 GMV', money:true},
  {key:'affiliateVideo', label:'联盟视频归因 GMV', money:true},
  {key:'productCard', label:'商家商品卡 GMV', money:true},
  {key:'orders', label:'订单数'},
  {key:'skuOrders', label:'SKU 订单数'},
  {key:'units', label:'商品成交件数'},
];
const historyMetrics = [
  {key:'orderAmount',label:'商品行金额',money:true},
  {key:'units',label:'商品成交件数'},
];

const isoDay=time=>new Date(time).toISOString().slice(0,10);
function latestProductDate(report) {
  const dates=report.shops.map(shop=>shop.latestDate);
  return dates.length&&dates.every(Boolean)?dates.sort()[0]:null;
}

function changeLabel(product, metric) {
  const current=product.metrics[metric.key], previous=product.previous?.[metric.key];
  const label=document.createElement('small');
  label.className='product-period-change';
  const a=metric.money?current?.amount:current, b=metric.money?previous?.amount:previous;
  if (!Number.isFinite(a)||!Number.isFinite(b)||b<=0||(metric.money&&current.symbol!==previous.symbol)) {
    label.textContent='环比 —';
    label.title='上期无可比值、基数不为正或币种不同';
    return label;
  }
  const change=(a-b)/b;
  const rounded=Math.abs(change)<0.00005?0:change;
  label.dataset.direction=rounded>0?'up':rounded<0?'down':'flat';
  label.textContent='环比 '+changeFormat.format(rounded);
  label.title='上期 '+cellText(previous,metric);
  return label;
}

const metricMeta={
  orderAmount:{group:'total',short:'商品行金额',help:'已付款且未取消订单的商品行金额，按订单创建日统计'},
  gmv:{group:'total',short:'总 GMV',help:'商品全部成交金额（原币种）'},
  merchantLive:{group:'channel',short:'商家直播',help:'商家自播归因 GMV（原币种）'},
  merchantVideo:{group:'channel',short:'商家视频',help:'商家短视频归因 GMV（原币种）'},
  creator:{group:'channel',short:'达人归因',help:'达人带货归因 GMV（与联盟视频归因存在包含关系）'},
  affiliateVideo:{group:'channel',short:'联盟视频',help:'联盟短视频归因 GMV（与达人归因存在包含关系）'},
  productCard:{group:'channel',short:'商品卡',help:'商家商品卡成交归因 GMV（原币种）'},
  orders:{group:'orders',short:'订单数',help:'包含该商品的独立订单数'},
  skuOrders:{group:'orders',short:'SKU 订单数',help:'按 SKU 维度统计的订单行数'},
  units:{group:'orders',short:'成交件数',help:'商品累计成交件数'},
};
const groupLabels={total:'总量',channel:'渠道归因 GMV',orders:'成交'};
const compactKeys=['gmv','orders','units'];
const storeTrendMetrics=productMetrics.filter(metric=>metric.key!=='creator').map(metric=>{
  if (metric.key==='affiliateVideo') return {...metric,label:'达人视频归因 GMV'};
  return metric;
});

function cellText(value, metric) {
  if (value==null) return '—';
  if (!metric.money) return countFormat.format(value);
  const gap=/^[A-Z]{3}$/.test(value.symbol)?' ':'';
  return value.symbol+gap+amountFormat.format(value.amount);
}

const unitCategories = [
  ['fdm','FDM 耗材'], ['machine','机器 / 设备'], ['other','其他'], ['unknown','待分类'],
];

function unitCategory(title) {
  const name=String(title||'').normalize('NFKC').replace(/\([^)]*\)/g,' ').split(/[,，|]/,1)[0];
  if (/desiccant|silica gel|干燥剂|empty spool|bobine vide|leerspule|空料盘/i.test(name)) return 'other';
  if (/fila[\s-]*dryer|filament\s*(?:dryer|dry(?:ing)?\s*box|connector|welder)|ams\s+(?:dryer|heater|heizgerät|heizung)|升级烘干|烘干机|干燥箱|sécheur|trockner|essiccatore/i.test(name)) return 'machine';
  if (/\b(?:hspla|pla|petg|abs|asa|tpu|pva|hips)\b|filament|打印耗材/i.test(name)) return 'fdm';
  if (/resin|résine|resina|树脂|nozzle|buse|düse|ugello|喷嘴|build plate|accessor|replacement|配件/i.test(name)) return 'other';
  if (/\b3d[\s-]*(?:printer|drucker)\b|imprimante\s*3d|stampante\s*3d|3d\s*打印机/i.test(name)) return 'machine';
  return 'unknown';
}

function createUnitSummary(request) {
  const byId=id=>document.getElementById('product-units-'+id);
  const start=byId('start'), end=byId('end'), read=byId('read');
  const status=byId('status'), totals=byId('totals'), table=byId('table');
  const body=byId('body'), review=byId('review'), items=byId('items');
  let markets=[], active, initialized=false;
  const format=value=>Number.isSafeInteger(value)?countFormat.format(value):'—';

  async function readMarket(market, first, last, signal) {
    const row={name:market.name,status:'店铺未授权',official:null,byCategory:null,review:[]};
    if (!market.authorized || market.analyticsAuthorized===false) return row;
    const query=new URLSearchParams({market:market.code,start:first,end:last});
    const [sales,products]=await Promise.allSettled([
      request('/api/tiktok-shop/shop-sales-trend?'+query,signal),
      request('/api/tiktok-shop/product-performance?'+query,signal),
    ]);
    const completed=data=>data?.state==='ready'&&data.end===last&&latestProductDate(data)>=last;
    if (completed(sales.value)) {
      const days=(Date.parse(last)-Date.parse(sales.value.start))/dayMs+1;
      const complete=sales.value.shops.length&&sales.value.shops.every(shop=>
        new Set(shop.rows.filter(row=>Number.isSafeInteger(row.metrics?.units)).map(row=>row.date)).size===days);
      if (complete) {
        row.official=sales.value.shops.flatMap(shop=>shop.rows).reduce((sum,day)=>sum+day.metrics.units,0);
        row.officialStart=sales.value.start;
      }
    }
    if (completed(products.value)) {
      const breakdown=Object.fromEntries(unitCategories.map(([key])=>[key,0]));
      const rows=products.value.shops.flatMap(shop=>shop.rows);
      if (rows.every(product=>Number.isSafeInteger(product.metrics.units))) {
        for (const product of rows) {
          const units=product.metrics.units;
          if (units===0) continue;
          const key=unitCategory(product.title);
          breakdown[key]+=units;
          if (key==='machine'||key==='unknown') row.review.push({key,title:product.title||'商品 '+product.id,units});
        }
        row.byCategory=breakdown;
        row.categoryStart=products.value.start;
      }
    }
    if (row.official!==null&&row.byCategory&&row.officialStart===row.categoryStart) {
      const listed=Object.values(row.byCategory).reduce((a,b)=>a+b,0);
      row.status=listed===row.official?'已覆盖':'店铺与商品口径相差 '+format(row.official-listed)+' 件';
    } else if (row.official!==null||row.byCategory) row.status='部分数据可用';
    else if (sales.status==='rejected'||products.status==='rejected') row.status='读取失败';
    else if (sales.value?.state==='missing-scope'||products.value?.state==='missing-scope') row.status='分析权限不足';
    else if (sales.value?.state==='outside-lookback'||products.value?.state==='outside-lookback') row.status='超出平台历史回溯范围';
    else row.status='待平台更新或暂无数据';
    if (row.officialStart>first) row.status+=' · 成交件数自 '+row.officialStart;
    if (row.categoryStart>first) row.status+=' · 分类自 '+row.categoryStart;
    return row;
  }

  function render(rows, first, last) {
    const officialRows=rows.filter(row=>row.official!==null);
    const categoryRows=rows.filter(row=>row.byCategory);
    const fields=[['成交件数',officialRows,row=>row.official],...unitCategories.map(([key,label])=>
      [label,categoryRows,row=>row.byCategory[key]])];
    totals.replaceChildren(...fields.map(([label,covered,getValue])=>{
      const card=document.createElement('div'), title=document.createElement('span'), value=document.createElement('strong');
      card.className='product-detail-stat';
      const partial=covered.some(row=>(label==='成交件数'?row.officialStart:row.categoryStart)>first);
      title.textContent=label+(partial?' · 已覆盖日期小计':covered.length<rows.length&&covered.length?' · 已覆盖店铺小计':'');
      value.textContent=format(covered.length?covered.reduce((sum,row)=>sum+getValue(row),0):null);
      card.append(title,value);
      return card;
    }));
    body.replaceChildren(...rows.map(item=>{
      const row=document.createElement('tr');
      const label=document.createElement('th');
      label.scope='row';label.textContent=item.name;row.append(label);
      for (const value of [format(item.official),...unitCategories.map(([key])=>format(item.byCategory?.[key])),item.status]) {
        row.insertCell().textContent=value;
      }
      return row;
    }));
    items.replaceChildren(...rows.flatMap(row=>row.review.map(item=>{
      const line=document.createElement('li');
      line.textContent=row.name+' · '+(item.key==='machine'?'机器 / 设备':'待分类')+' · '+item.title+' · '+format(item.units)+' 件';
      return line;
    })));
    review.hidden=!items.childElementCount;
    totals.hidden=table.hidden=false;
    status.textContent=first+' 至 '+last+' · 全部店铺 · 成交件数覆盖 '+officialRows.length+' / '+rows.length+' 店 · 分类覆盖 '+categoryRows.length+' / '+rows.length+' 店';
  }

  async function load() {
    const first=start.value, last=end.value;
    active?.abort();
    totals.hidden=table.hidden=review.hidden=true;
    if (!first||!last||first>last||last>end.max||Date.parse(last)-Date.parse(first)>=maxAnalysisDays*dayMs) {
      status.textContent='请选择各店铺已结束的当地日期，最长 '+maxAnalysisDays+' 天。';
      return;
    }
    const controller=new AbortController();
    active=controller;
    status.textContent='正在汇总 '+first+' 至 '+last+' 的成交件数…';
    const rows=[];
    for (let index=0;index<markets.length;index+=2) {
      rows.push(...await Promise.all(markets.slice(index,index+2).map(market=>readMarket(market,first,last,controller.signal))));
      if (active!==controller || controller.signal.aborted) return;
    }
    render(rows,first,last);
  }
  read.onclick=()=>void load();
  return {setMarkets(next,initialDay){
    markets=next;
    if (!markets.length) return;
    start.max=end.max=isoDay(Date.parse(markets.map(market=>market.today).sort()[0])-dayMs);
    start.disabled=end.disabled=read.disabled=false;
    if (!initialized) {
      initialized=true;
      start.value=end.value=[initialDay,end.max].sort()[0];
      void load();
    }
  }};
}

function createSalesTrend(panel, title, metrics, request, plotTrend) {
  panel.append(document.getElementById('product-trend-template').content.cloneNode(true));
  panel.querySelector('h2').textContent=title;
  const select=panel.querySelector('.product-trend-indicator'), currency=panel.querySelector('.product-trend-currency');
  const status=panel.querySelector('[role=status]'), retry=panel.querySelector('button');
  const canvas=panel.querySelector('canvas'), plot=canvas.parentElement;
  const details=panel.querySelector('details'), table=details.querySelector('table');
  const detailsLabel=details.querySelector('summary');
  select.replaceChildren(...metrics.map(metric=>new Option(metric.label,metric.key)));
  const colors=['--chart-primary','--chart-secondary','--accent-ink'];
  let data, active, model;

  function draw() {
    if (model && canvas.clientWidth) plotTrend(canvas,model);
  }

  function render() {
    if (!data) return;
    const metric=metrics.find(item=>item.key===select.value);
    const dates=data.buckets?.map(span=>span.start)||[];
    if (!dates.length) {
      for (let time=Date.parse(data.start);time<=Date.parse(data.end);time+=dayMs) dates.push(isoDay(time));
    }
    let series=data.shops.map(shop=>({
      name:shop.shop,
      currency:shop.rows.find(row=>row.metrics?.gmv?.symbol)?.metrics.gmv.symbol,
      byDate:new Map(shop.rows.map(row=>[row.date,row.metrics?.[metric.key]])),
    }));
    if (data.scopeCount) {
      const groups=new Map();
      for (const shop of series) {
        const key=metric.money?shop.currency:'';
        if (metric.money&&!key) continue;
        if (!groups.has(key)) groups.set(key,[]);
        groups.get(key).push(shop);
      }
      series=[...groups].sort(([a],[b])=>a.localeCompare(b)).map(([symbol,shops])=>({
        name:symbol||'店铺合计',
        currency:symbol,
        byDate:new Map(dates.map(date=>{
          const values=shops.map(shop=>shop.byDate.get(date));
          if (metric.money) {
            if (!values.every(value=>value?.symbol===symbol&&Number.isFinite(value.amount))) return [date,null];
            const cents=values.reduce((sum,value)=>sum+Math.round(value.amount*100),0);
            return [date,{amount:cents/100,symbol}];
          }
          return [date,values.every(Number.isFinite)?values.reduce((sum,value)=>sum+value,0):null];
        })),
      }));
    }
    const currencyCodes=new Set(series.flatMap(shop=>dates.map(date=>shop.byDate.get(date)?.symbol)).filter(Boolean));
    const selectable=Boolean(data.scopeCount&&metric.money&&series.length>1);
    const selectedCurrency=currency.value;
    currency.replaceChildren(...series.filter(shop=>shop.currency).map(shop=>new Option(shop.currency,shop.currency)));
    if ([...currency.options].some(option=>option.value===selectedCurrency)) currency.value=selectedCurrency;
    else if ([...currency.options].some(option=>option.value==='USD')) currency.value='USD';
    currency.closest('label').hidden=!selectable;
    const mixed=!selectable&&metric.money&&currencyCodes.size>1;
    const plotted=selectable?series.filter(shop=>shop.currency===currency.value):series;
    const currentCurrency=selectable?currency.value:currencyCodes.size===1?[...currencyCodes][0]:'';
    const unit=metric.label+(currentCurrency?'（'+currentCurrency+'）':'');
    const seriesLabel=shop=>data.scopeCount||series.length>1?shop.name:metric.label;
    const lines=plotted.map((shop,index)=>({
      label:seriesLabel(shop),
      color:colors[index%colors.length],fill:plotted.length===1,
      values:dates.map(date=>{
        const value=shop.byDate.get(date);
        return metric.money?value?.amount??null:value??null;
      }),
      format:(_,index)=>cellText(shop.byDate.get(dates[index]),metric),
    }));
    const received=dates.filter((_,index)=>lines.length&&lines.every(line=>Number.isFinite(line.values[index]))).length;
    const hasValues=lines.some(line=>line.values.some(Number.isFinite));
    const scope=data.scopeCount?' · 店铺报表覆盖 '+data.marketCount+' / '+data.scopeCount:'';
    const clipped=data.requestedStart<data.start?' · 受平台历史范围限制':'';
    status.textContent=data.start+' 至 '+data.end+scope+clipped+' · '+received+' / '+dates.length+
      (data.buckets?' 个月份区间有数值':' 天有数值')+
      (mixed?' · 各币种原值见明细':hasValues?' · 空白区间为平台未返回':' · 所选指标暂无可绘制数据');
    plot.hidden=mixed||!hasValues;
    details.hidden=false;
    const thead=table.createTHead(), body=document.createElement('tbody');
    thead.replaceChildren();
    const head=thead.insertRow();
    detailsLabel.textContent=data.buckets?'查看各月数值':'查看每日数值';
    for (const label of [data.buckets?'当地日期区间':'当地日期',...series.map(seriesLabel)]) {
      const th=document.createElement('th');
      th.scope='col'; th.textContent=label; head.append(th);
    }
    for (const [index,date] of dates.entries()) {
      const row=body.insertRow();
      const span=data.buckets?.[index];
      row.insertCell().textContent=span?span.start+' 至 '+span.end:date;
      for (const shop of series) row.insertCell().textContent=cellText(shop.byDate.get(date),metric);
    }
    table.tBodies[0]?.remove();
    table.append(body);
    model=plot.hidden?null:{dates,unit,lines,integer:!metric.money};
    canvas.setAttribute('aria-label',title+' · '+unit);
    draw();
  }

  function clear() {
    active?.abort();
    active=undefined;
    data=model=undefined;
    panel.hidden=plot.hidden=details.hidden=retry.hidden=true;
    details.open=false;
    currency.closest('label').hidden=true;
  }

  async function load(fetchReport) {
    clear();
    panel.hidden=false;
    select.disabled=true;
    status.textContent='正在读取每日数据…';
    const controller=new AbortController();
    active=controller;
    retry.onclick=()=>void load(fetchReport);
    try {
      const result=await fetchReport(controller.signal);
      if (active!==controller) return;
      if (result.state!=='ready') throw new Error(result.state==='missing-scope'?'店铺尚未授予 TikTok Shop Analytics 权限。':
        result.state==='outside-lookback'?'所选日期超出 TikTok Shop 可回溯的历史范围。':'所选区间暂无可读的趋势数据。');
      data=result;
      select.disabled=false;
      render();
    } catch (error) {
      if (active!==controller) return;
      status.textContent=error.message||'趋势读取失败。';
      retry.hidden=false;
    }
  }
  select.onchange=render;
  currency.onchange=render;
  new ResizeObserver(draw).observe(plot);
  return {clear,load};
}

async function copyText(value, button) {
  try {
    await navigator.clipboard.writeText(value);
  } catch {
    const area=document.createElement('textarea');
    area.value=value;
    area.style.position='fixed';
    area.style.opacity='0';
    document.body.append(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  }
  if (!button) return;
  const original=button.textContent;
  button.textContent='已复制';
  button.dataset.copied='true';
  clearTimeout(button._copyTimer);
  button._copyTimer=setTimeout(()=>{
    button.textContent=original;
    delete button.dataset.copied;
  },1400);
}

export function createProductAnalysis({plotTrend}) {
  const byId=id=>document.getElementById('product-report-'+id);
  const status=byId('status');
  const search=byId('search'), clearBtn=byId('clear'), groupsRow=byId('groups'), head=byId('head'), body=byId('body'), period=byId('period');
  const market=byId('market'), start=byId('start'), end=byId('end'), read=byId('read');
  const mode=byId('mode'), note=byId('note');
  const analyticsNote=note.textContent;
  const retryBtn=byId('retry'), authLink=byId('auth'), tableBox=byId('table');
  const foot=byId('foot'), countEl=byId('count'), prevBtn=byId('prev'), nextBtn=byId('next'), pageEl=byId('page');
  const colToggle=document.getElementById('product-col-toggle');
  const colPanel=document.getElementById('product-col-panel');
  const colClose=document.getElementById('product-col-close');
  const colList=document.getElementById('product-col-list');
  const colAll=document.getElementById('product-col-all');
  const colCompact=document.getElementById('product-col-compact');
  const detailDialog=document.getElementById('product-detail-dialog');
  const detailTitle=document.getElementById('product-detail-title');
  const detailMeta=document.getElementById('product-detail-meta');
  const detailStats=document.getElementById('product-detail-stats');
  const detailCopy=document.getElementById('product-detail-copy');
  const storeTrend=createSalesTrend(byId('store-trend'),'店铺销售趋势',storeTrendMetrics,request,plotTrend);
  const linkTrend=createSalesTrend(document.getElementById('product-detail-trend'),'商品链接趋势',productMetrics,request,plotTrend);
  const historyTrendPanel=document.createElement('section');
  historyTrendPanel.className='product-trend-panel';
  historyTrendPanel.hidden=true;
  historyTrendPanel.setAttribute('aria-label','商品历史成交趋势');
  detailDialog.append(historyTrendPanel);
  const historyTrend=createSalesTrend(historyTrendPanel,'商品历史成交趋势',historyMetrics,request,plotTrend);
  const unitSummary=createUnitSummary(request);

  let sort='gmv', descending=true, page=0, loaded=false, loading=false, report;
  let shops=[], allMarkets=[], apiStatus='', apiError=false, needsAuth=false, activeRead, lastTrigger=null, activeDetailId='';

  function defaultVisibleCols() {
    try {
      const saved=JSON.parse(localStorage.getItem(colsStorageKey));
      if (Array.isArray(saved) && saved.length) {
        const valid=saved.filter(key=>productMetrics.some(m=>m.key===key));
        if (valid.length) return new Set(valid);
      }
    } catch { /* fallback below */ }
    return new Set(window.innerWidth<=767 ? compactKeys : productMetrics.map(m=>m.key));
  }
  let visibleCols=defaultVisibleCols();

  function saveVisibleCols() {
    try { localStorage.setItem(colsStorageKey,JSON.stringify([...visibleCols])); } catch { /* ignore */ }
  }

  function activeMetrics() {
    if (report?.historical) return historyMetrics;
    return productMetrics.filter(metric=>visibleCols.has(metric.key));
  }

  function renderColPicker() {
    colList.replaceChildren(...productMetrics.map(metric=>{
      const label=document.createElement('label');
      const box=document.createElement('input');
      box.type='checkbox';
      box.checked=visibleCols.has(metric.key);
      box.disabled=box.checked && visibleCols.size===1;
      box.onchange=()=>{
        if (box.checked) visibleCols.add(metric.key);
        else if (visibleCols.size>1) visibleCols.delete(metric.key);
        saveVisibleCols();
        renderColPicker();
        render();
      };
      label.append(box,document.createTextNode(metric.label));
      return label;
    }));
    const count=visibleCols.size;
    colToggle.textContent=count===productMetrics.length?'列显示（全部 9 项）':'列显示（'+count+' / '+productMetrics.length+'）';
  }

  function setColPanel(open, restoreFocus=false) {
    colPanel.hidden=!open;
    colToggle.setAttribute('aria-expanded',String(open));
    if (!open && restoreFocus) colToggle.focus();
  }
  colToggle.onclick=event=>{ event.stopPropagation(); setColPanel(colPanel.hidden); };
  colClose.onclick=()=>setColPanel(false,true);
  colAll.onclick=()=>{ visibleCols=new Set(productMetrics.map(m=>m.key)); saveVisibleCols(); renderColPicker(); render(); };
  colCompact.onclick=()=>{ visibleCols=new Set(compactKeys); saveVisibleCols(); renderColPicker(); render(); };
  document.addEventListener('click',event=>{
    if (!colPanel.hidden && !event.target.closest('.col-picker')) setColPanel(false);
  });
  document.addEventListener('keydown',event=>{
    if (event.key==='Escape' && !colPanel.hidden) { event.preventDefault(); setColPanel(false,true); }
  });

  function buildHeaders(cols) {
    groupsRow.replaceChildren();
    head.replaceChildren();
    const idGroup=document.createElement('th');
    idGroup.scope='colgroup';
    idGroup.textContent='识别';
    groupsRow.append(idGroup);
    for (const groupKey of ['total','channel','orders']) {
      const span=cols.filter(m=>metricMeta[m.key].group===groupKey).length;
      if (!span) continue;
      const th=document.createElement('th');
      th.scope='colgroup';
      th.colSpan=span;
      th.textContent=groupLabels[groupKey];
      if (groupKey==='channel') th.title='达人归因 GMV 与联盟视频归因 GMV 存在包含关系';
      groupsRow.append(th);
    }

    const productHeader=document.createElement('th');
    productHeader.scope='col';
    productHeader.textContent='商品名称 / ID';
    head.append(productHeader);

    for (const metric of cols) {
      const meta=metricMeta[metric.key];
      const th=document.createElement('th');
      th.scope='col';
      th.setAttribute('aria-sort',metric.key===sort?(descending?'descending':'ascending'):'none');
      const button=document.createElement('button');
      button.type='button';
      button.textContent=meta.short+(metric.key===sort?(descending?' ↓':' ↑'):'');
      button.title=metric.label+'：'+meta.help;
      button.onclick=()=>{
        descending=sort!==metric.key||!descending;
        sort=metric.key;
        page=0;
        render();
      };
      const help=document.createElement('span');
      help.className='th-help';
      help.textContent='?';
      help.title=meta.help;
      help.setAttribute('aria-hidden','true');
      th.append(button,help);
      head.append(th);
    }
  }

  function renderSkeleton(cols) {
    buildHeaders(cols);
    const frag=document.createDocumentFragment();
    for (let i=0;i<6;i++) {
      const tr=document.createElement('tr');
      const first=tr.insertCell();
      const b1=document.createElement('span');
      b1.className='skeleton-bar';
      b1.style.width=(64+(i%3)*12)+'%';
      const b2=document.createElement('span');
      b2.className='skeleton-bar';
      b2.style.width='42%';
      b2.style.display='block';
      b2.style.marginTop='6px';
      first.append(b1,b2);
      for (let c=0;c<cols.length;c++) {
        const td=tr.insertCell();
        const bar=document.createElement('span');
        bar.className='skeleton-bar';
        bar.style.width=(48+((i+c)%3)*14)+'px';
        td.append(bar);
      }
      frag.append(tr);
    }
    body.replaceChildren(frag);
    tableBox.hidden=false;
    foot.hidden=true;
  }

  function openDetail(product, trigger) {
    lastTrigger=trigger;
    activeDetailId=product.id;
    detailTitle.textContent=product.name;
    detailMeta.textContent=(report.all?product.marketName+' · ':'')+'商品 ID：'+product.id+(period.textContent?' · '+period.textContent:'');
    detailStats.replaceChildren(...(report.historical?historyMetrics:productMetrics).map(metric=>{
      const box=document.createElement('div');
      box.className='product-detail-stat';
      const label=document.createElement('span');
      label.textContent=metric.label;
      const val=document.createElement('strong');
      val.textContent=cellText(product.metrics[metric.key],metric);
      box.append(label,val);
      box.append(changeLabel(product,metric));
      return box;
    }));
    detailDialog.showModal();
    if (report.historical) {
      void historyTrend.load(async()=>({state:'ready',start:report.start,end:report.end,buckets:report.buckets,
        shops:[{shop:product.marketName,rows:product.points}]}));
      return;
    }
    const query=new URLSearchParams({market:product.market,start:report.start,end:report.end,shop:product.shopId,product:product.id});
    void linkTrend.load(signal=>request('/api/tiktok-shop/product-performance-trend?'+query,signal));
  }
  detailCopy.onclick=()=>copyText(activeDetailId,detailCopy);
  detailDialog.addEventListener('close',()=>{
    linkTrend.clear();
    historyTrend.clear();
    if (lastTrigger?.isConnected) lastTrigger.focus();
  });

  function render() {
    const cols=activeMetrics();
    clearBtn.hidden=!search.value.trim();
    const isBusy=Boolean(activeRead);
    read.classList.toggle('is-loading',isBusy);
    read.textContent=isBusy?'查询中…':'查询';
    retryBtn.hidden=!(apiError && !isBusy);
    authLink.hidden=!(needsAuth && !isBusy);
    status.toggleAttribute('data-error',apiError && !isBusy);
    colToggle.closest('.col-picker').hidden=Boolean(report?.historical);
    note.textContent=report?.historical
      ? '历史成交按店铺当地订单创建日统计，仅计已付款且未取消的商品行。金额按原币种展示。点击商品查看历史成交趋势。'
      : analyticsNote;

    if (isBusy && !report) {
      period.hidden=true;
      status.textContent=apiStatus;
      renderSkeleton(cols);
      return;
    }
    if (!report) {
      tableBox.hidden=true;
      foot.hidden=true;
      period.hidden=true;
      status.textContent=apiStatus;
      return;
    }

    buildHeaders(cols);
    const query=search.value.trim().toLowerCase();
    const visible=report.products.filter(row=>row.id.includes(query)||row.name.toLowerCase().includes(query));
    const valueOf=row=>row.metrics[sort];
    visible.sort((first,second)=>{
      const a=valueOf(first), b=valueOf(second);
      if (a==null||b==null) return Number(a==null)-Number(b==null);
      if (typeof a==='object'&&typeof b==='object') {
        return a.symbol.localeCompare(b.symbol)||(a.amount-b.amount)*(descending?-1:1);
      }
      return (a-b)*(descending?-1:1);
    });

    const pages=Math.max(1,Math.ceil(visible.length/pageSize));
    page=Math.min(page,pages-1);
    const slice=visible.slice(page*pageSize,(page+1)*pageSize);
    const rows=document.createDocumentFragment();
    for (const product of slice) {
      const row=document.createElement('tr');
      const item=row.insertCell();
      const titleBtn=document.createElement('button');
      titleBtn.type='button';
      titleBtn.className='product-cell-title';
      titleBtn.textContent=product.name;
      titleBtn.title=product.name;
      titleBtn.onclick=()=>openDetail(product,titleBtn);

      const meta=document.createElement('div');
      meta.className='product-cell-meta';
      const idSpan=document.createElement('span');
      idSpan.textContent=(report.all?product.marketName+' · ':'')+'ID '+product.id;
      const copyBtn=document.createElement('button');
      copyBtn.type='button';
      copyBtn.className='copy-id-btn';
      copyBtn.textContent='复制 ID';
      copyBtn.onclick=()=>copyText(product.id,copyBtn);
      meta.append(idSpan,copyBtn);
      item.append(titleBtn,meta);

      for (const metric of cols) {
        const cell=row.insertCell();
        cell.textContent=cellText(product.metrics[metric.key],metric);
        cell.append(changeLabel(product,metric));
      }
      rows.append(row);
    }

    if (!visible.length) {
      const row=document.createElement('tr'), cell=row.insertCell();
      cell.colSpan=cols.length+1;
      cell.style.textAlign='center';
      cell.style.padding='28px 16px';
      cell.style.color='var(--text-secondary)';
      cell.append(document.createTextNode(query?'当前搜索条件下没有匹配的商品。':'选定区间暂无商品记录，可调整日期后重新查询。'));
      if (query) {
        const reset=document.createElement('button');
        reset.type='button';
        reset.className='btn';
        reset.style.marginLeft='12px';
        reset.textContent='清空搜索';
        reset.onclick=()=>{ search.value=''; page=0; render(); search.focus(); };
        cell.append(reset);
      }
      rows.append(row);
    }

    body.replaceChildren(rows);
    tableBox.hidden=false;
    foot.hidden=false;
    countEl.textContent='共 '+countFormat.format(visible.length)+' / '+countFormat.format(report.products.length)+' 个商品（每页 '+pageSize+' 条）';
    pageEl.textContent=(page+1)+' / '+pages;
    prevBtn.disabled=page===0;
    nextBtn.disabled=page>=pages-1;
    period.hidden=false;
    period.textContent='本期 '+report.start+' 至 '+report.end+' · '+report.source+' · 金额按原币种显示';
    if (report.comparison) period.textContent+=' · 上期 '+report.comparison.start+' 至 '+report.comparison.end;
    status.textContent=visible.length+' / '+report.products.length+' 个商品'+(report.coverage?' · '+report.coverage:'');
  }

  search.oninput=()=>{ page=0; render(); };
  clearBtn.onclick=()=>{ search.value=''; page=0; render(); search.focus(); };
  prevBtn.onclick=()=>{ if (page>0) { page--; render(); tableBox.scrollTop=0; } };
  nextBtn.onclick=()=>{ page++; render(); tableBox.scrollTop=0; };

  async function request(path, signal) {
    const response=await fetch(path,{signal});
    const data=await response.json();
    if (!response.ok) throw new Error(data.message||'报表读取失败。');
    return data;
  }

  async function collectReports(path, scope, first, last, signal) {
    const responses=await Promise.allSettled(scope.map(async shop=>{
      const query=new URLSearchParams({market:shop.code,start:first,end:last});
      return request('/api/tiktok-shop/'+path+'?'+query,signal);
    }));
    const available=responses.flatMap(({value},index)=>value?.state==='ready'&&value.shops.length
      ? [{payload:value,market:scope[index]}] : []);
    const missing=responses.find(item=>item.value?.state==='missing-scope');
    const outside=responses.find(item=>item.value?.state==='outside-lookback');
    if (!available.length) return {
      state:missing?'missing-scope':outside?'outside-lookback':'unavailable', error:responses.find(item=>item.reason)?.reason,
      shops:[],marketCount:0,
    };
    return {
      state:'ready',requestedStart:first,start:available.map(item=>item.payload.start).sort().at(-1),
      end:available.map(item=>item.payload.end).sort()[0],
      source:available.every(item=>item.payload.source==='local')?'local':'live',
      shops:available.flatMap(({market,payload})=>payload.shops.map(shop=>({...shop,market,from:payload.start,through:payload.end}))),
      marketCount:available.length,
    };
  }

  async function loadHistoricalPeriod(scope, first, last, signal, onProgress) {
    const buckets=[];
    for (let from=first;from<=last;) {
      const nextMonth=isoDay(Date.parse(from.slice(0,8)+'01')+32*dayMs).slice(0,8)+'01';
      const to=[last,isoDay(Date.parse(nextMonth)-dayMs)].sort()[0];
      buckets.push({start:from,end:to});
      from=isoDay(Date.parse(to)+dayMs);
    }
    let completed=0;
    const outcomes=[];
    for (let index=0;index<scope.length;index+=2) {
      outcomes.push(...await Promise.allSettled(scope.slice(index,index+2).map(async market=>{
        const products=new Map();
        for (const span of buckets) {
          signal.throwIfAborted();
          const query=new URLSearchParams({market:market.code,start:span.start,end:span.end});
          const data=await request('/api/tiktok-shop/product-history?'+query,signal);
          if (data.state!=='ready'||data.start!==span.start||data.end!==span.end) throw new Error('历史区间覆盖不完整。');
          for (const shop of data.shops) {
            for (const row of shop.rows) {
              const key=market.code+':'+shop.id+':'+row.id;
              if (!products.has(key)) products.set(key,{key,id:row.id,market:market.code,marketName:market.name,
                name:row.title||'商品 '+row.id,points:[]});
              products.get(key).points.push({date:span.start,metrics:row.metrics});
            }
          }
          onProgress(++completed,buckets.length*scope.length);
        }
        return [...products.values()].map(product=>{
          const values=product.points.map(point=>point.metrics.orderAmount);
          const symbol=values[0]?.symbol;
          const orderAmount=symbol&&values.every(value=>value?.symbol===symbol)
            ? {symbol,amount:values.reduce((sum,value)=>sum+Math.round(value.amount*100),0)/100}:null;
          return {...product,metrics:{orderAmount,units:product.points.reduce((sum,point)=>sum+point.metrics.units,0)}};
        });
      })));
      signal.throwIfAborted();
    }
    const ready=outcomes.filter(result=>result.status==='fulfilled');
    return {products:ready.flatMap(result=>result.value),marketCount:ready.length,buckets,
      error:outcomes.find(result=>result.status==='rejected')?.reason};
  }

  async function showHistorical(scope, all, scopeName, first, last, controller) {
    const signal=controller.signal;
    const progress=(label,done,total)=>{
      if (activeRead!==controller) return;
      apiStatus=label+' · 已读取 '+done+' / '+total+' 个店铺月份';
      if (!report) status.textContent=apiStatus;
      else {
        report.coverage=apiStatus;
        status.textContent=apiStatus;
      }
    };
    progress('正在读取历史成交本期',0,scope.length);
    const current=await loadHistoricalPeriod(scope,first,last,signal,(done,total)=>progress('正在读取历史成交本期',done,total));
    if (activeRead!==controller) return;
    if (!current.marketCount) throw current.error||new Error('所选日期暂无可读取的历史订单。');
    const firstTime=Date.parse(first);
    const comparison={start:isoDay(firstTime-(Date.parse(last)-firstTime+dayMs)),end:isoDay(firstTime-dayMs)};
    const eligible=current.products.length?new Set(current.products.map(product=>product.market)):new Set();
    const previousScope=scope.filter(market=>eligible.has(market.code));
    const cover='历史订单覆盖 '+current.marketCount+' / '+(all?allMarkets.length:scope.length)+' 店';
    if (!historyMetrics.some(metric=>metric.key===sort)) {sort='orderAmount'; descending=true;}
    report={historical:true,all,start:first,end:last,comparison,buckets:current.buckets,
      products:current.products,source:scopeName+' · TikTok Shop 订单',coverage:cover};
    render();
    if (!previousScope.length) return;
    const prior=await loadHistoricalPeriod(previousScope,comparison.start,comparison.end,signal,
      (done,total)=>progress('正在读取历史成交上期',done,total));
    if (activeRead!==controller) return;
    const byKey=new Map(prior.products.map(row=>[row.key,row.metrics]));
    for (const product of report.products) product.previous=byKey.get(product.key);
    report.coverage=cover+(prior.marketCount<previousScope.length?' · 部分店铺上期订单未能读取':'');
  }

  function setDateBounds(reset) {
    const scope=market.value==='ALL'?shops:shops.filter(shop=>shop.code===market.value);
    if (!scope.length) return;
    const yesterday=isoDay(Date.parse(scope.map(shop=>shop.today).sort()[0])-dayMs);
    start.max=end.max=yesterday;
    if (reset) {
      start.value=yesterday.slice(0,8)+'01';
      end.value=yesterday;
    } else {
      if (start.value>yesterday) start.value=yesterday;
      if (end.value>yesterday) end.value=yesterday;
    }
  }

  async function queryApi() {
    if (!market.value) return;
    activeRead?.abort();
    activeRead=undefined;
    report=undefined;
    storeTrend.clear();
    apiError=false;
    needsAuth=false;
    page=0;
    const all=market.value==='ALL';
    const scope=all?shops:shops.filter(shop=>shop.code===market.value);
    const scopeName=all?'全部店铺':scope[0]?.name;
    const first=start.value, last=end.value;
    const reportMode=mode.value;
    if (!first||!last||first>last||last>end.max||Date.parse(last)-Date.parse(first)>=maxAnalysisDays*dayMs) {
      apiStatus='请选择店铺已结束的当地日期，最长 '+maxAnalysisDays+' 天。';
      apiError=true;
      render();
      return;
    }
    const controller=new AbortController();
    activeRead=controller;
    apiStatus='正在读取 '+scopeName+' 的商品表现…';
    render();
    void storeTrend.load(async signal=>{
      const trend=await collectReports('shop-sales-trend',scope,first,last,signal);
      if (trend.error) throw trend.error;
      return all?{...trend,scopeCount:allMarkets.length}:trend;
    });
    try {
      if (reportMode==='history') {
        await showHistorical(scope,all,scopeName,first,last,controller);
        return;
      }
      const loadPeriod=(from,to,markets=scope)=>collectReports('product-performance',markets,from,to,controller.signal);
      let data=await loadPeriod(first,last);
      if (activeRead!==controller) return;
      if (reportMode==='auto'&&(data.state==='outside-lookback'||data.start>first)) {
        await showHistorical(scope,all,scopeName,first,last,controller);
        return;
      }
      if (sort==='orderAmount') {sort='gmv';descending=true;}
      if (data.state!=='ready') {
        if (data.state==='missing-scope') needsAuth=true;
        if (data.error&&!needsAuth) throw data.error;
        throw new Error(data.state==='missing-scope'?'该店铺尚未授予 TikTok Shop Analytics 权限。':
          data.state==='outside-lookback'?'商品明细超出 TikTok Shop 的历史回溯范围，可查看仍有覆盖的店铺销售趋势。':
          '所选区间没有已结束的当地自然日。');
      }
      const initialCutoff=latestProductDate(data);
      const alignedEnd=initialCutoff&&initialCutoff>=data.start?[initialCutoff,data.end].sort()[0]:data.end;
      if (alignedEnd<data.end||data.shops.some(shop=>shop.from!==data.start||shop.through!==data.end)) {
        try {
          const aligned=await loadPeriod(data.start,alignedEnd);
          if (aligned.state==='ready' && latestProductDate(aligned)>=aligned.end) data=aligned;
        } catch {
          // The first report can still be displayed with its coverage warning.
        }
      }
      if (activeRead!==controller) return;
      const alignedShops=data.shops.filter(shop=>shop.from===data.start&&shop.through===data.end);
      data={...data,shops:alignedShops,marketCount:new Set(alignedShops.map(shop=>shop.market.code)).size};
      const latest=latestProductDate(data);
      const periodStart=Date.parse(data.start);
      const duration=Date.parse(data.end)-periodStart+dayMs;
      const comparison={start:isoDay(periodStart-duration),end:isoDay(periodStart-dayMs)};
      const previousShops=new Map();
      let comparisonStatus=data.start>first?'本期超出商品回溯范围，完整区间环比不可比':'本期覆盖未确认，环比暂不可比';
      if (data.start===first && latest && latest>=data.end) {
        comparisonStatus='上期数据暂不可比';
        const currentMarkets=new Set(data.shops.map(shop=>shop.market.code));
        try {
          const previous=await loadPeriod(comparison.start,comparison.end,scope.filter(shop=>currentMarkets.has(shop.code)));
          const comparable=previous.shops.filter(shop=>shop.from===comparison.start&&shop.through===comparison.end&&shop.latestDate>=comparison.end);
          for (const item of comparable) previousShops.set(item.market.code+':'+item.id,new Map(item.rows.map(row=>[row.id,row.metrics])));
          if (comparable.length===data.shops.length) comparisonStatus='';
          else if (comparable.length) comparisonStatus='部分店铺上期数据不可比';
          else if (previous.state==='outside-lookback'||previous.start>comparison.start) comparisonStatus='上期超出商品回溯范围，可切换历史成交';
          else if (previous.error) comparisonStatus='上期读取失败，可重新查询';
        } catch {
          comparisonStatus='上期读取失败，可重新查询';
        }
      }
      if (activeRead!==controller) return;
      const products=data.shops.flatMap(item=>item.rows.map(row=>({
        id:row.id,shopId:item.id,market:item.market.code,marketName:item.market.name,
        name:row.title||'商品 '+row.id,metrics:row.metrics,
        previous:previousShops.get(item.market.code+':'+item.id)?.get(row.id),
      })));
      const nowTime=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date());
      const coverage=data.start>first?'商品明细的历史数据自 '+data.start+' 起':
        data.end<last?'本期按平台覆盖截至 '+data.end
          :latest?(latest<data.end?'平台更新至 '+latest+'，区间尚未完整覆盖':'平台已完整覆盖至 '+data.end):'平台更新日期未确认';
      report={all,start:data.start,end:data.end,products,comparison:data.start===first?comparison:null,
        source:scopeName+' · TikTok Shop API'+(data.source==='local'?'（本地缓存）':'')+' · 读取于 '+nowTime,
        coverage:[all?'店铺报表覆盖 '+data.marketCount+' / '+allMarkets.length:'',coverage,comparisonStatus].filter(Boolean).join(' · '),
      };
    } catch (error) {
      if (activeRead===controller) {
        apiStatus=error.message;
        apiError=true;
      }
    } finally {
      if (activeRead===controller) {
        activeRead=undefined;
        render();
        unitSummary.setMarkets(allMarkets,report?.end||last);
      }
    }
  }

  read.onclick=queryApi;
  mode.onchange=()=>void queryApi();
  retryBtn.onclick=()=>market.value?queryApi():show();
  market.onchange=()=>{
    setDateBounds(false);
    void queryApi();
  };
  renderColPicker();

  async function show() {
    if (loaded||loading) return;
    loading=true;
    apiError=false;
    apiStatus='正在读取店铺连接…';
    render();
    try {
      const {markets}=await request('/api/tiktok-shop/status');
      allMarkets=markets;
      shops=markets.filter(shop=>shop.authorized&&shop.analyticsAuthorized!==false);
      market.replaceChildren(...shops.map(shop=>new Option(shop.name,shop.code)),
        ...(shops.length&&allMarkets.length>1?[new Option('全部店铺','ALL')]:[]));
      market.disabled=read.disabled=!shops.length;
      if (!shops.length) {
        apiStatus='暂无可读取商品分析的店铺，请检查店铺授权。';
        needsAuth=true;
      }
      setDateBounds(true);
      loaded=true;
    } catch (error) {
      apiStatus=error.message;
      apiError=true;
    } finally {
      loading=false;
      render();
      if (market.value) void queryApi();
    }
  }
  return {show};
}
