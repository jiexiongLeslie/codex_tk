const labels = {impressions:'商品曝光',clicks:'商品点击',carts:'商品加购次数',conversion:'付款转化率'};
const colors = ['--chart-primary','--chart-secondary','--accent-ink'];
const metricColors = {impressions:'--chart-primary',clicks:'--chart-secondary',carts:'--trend-carts',conversion:'--trend-conversion'};
const conversionColors = [metricColors.conversion,'--trend-shop-2','--trend-shop-3','--trend-shop-4','--trend-shop-5'];
const indexFormat = new Intl.NumberFormat('zh-CN',{maximumFractionDigits:1});
const trendPath = key => key==='carts'?'cart-trend':'traffic-trend';
const numbers = new Intl.NumberFormat('zh-CN');
const rates = new Intl.NumberFormat('zh-CN',{style:'percent',minimumFractionDigits:2,maximumFractionDigits:2});
const changes = new Intl.NumberFormat('zh-CN',{style:'percent',minimumFractionDigits:2,maximumFractionDigits:2,signDisplay:'exceptZero'});
const axisPercent = new Intl.NumberFormat('zh-CN',{style:'percent',maximumFractionDigits:2});
const display = (value, key) => !Number.isFinite(value) ? '—' : (key==='conversion'||key==='ctr' ? rates : numbers).format(value);
const dailyChange = (value, previous) => Number.isFinite(value) && Number.isFinite(previous) && previous>0
  ? (value-previous)/previous : null;
const previousDay = date => new Date(Date.parse(date)-86_400_000).toISOString().slice(0,10);
const showChange = value => value===null ? '—' : changes.format(Math.abs(value)<0.00005 ? 0 : value);
const states = {'missing-scope':'店铺尚未授予 TikTok Shop Analytics 权限。','no-complete-day':'所选区间没有已结束的当地自然日。'};
const comparisonMetrics = ['impressions','clicks','ctr','carts','conversion'];
const productLabels = {...labels,conversion:'点击下单率',ctr:'点击率',units:'销量',gmv:'GMV'};
const productMetrics = ['impressions','clicks','ctr','carts','conversion','units','gmv'];
const coverageLabels = {ready:'已返回',partial:'部分指标或店铺缺数据',waiting:'待平台更新',
  missing:'日期有缺口',absent:'已更新但无商品记录',unfinished:'当地日期未结束',unknown:'更新状态未确认'};

function calendarDays(start,end) {
  const dates=[];
  for (let time=Date.parse(start);time<=Date.parse(end);time+=86_400_000) dates.push(new Date(time).toISOString().slice(0,10));
  return dates;
}

function dateCoverage(date,end,latest,received,expected) {
  if (date>end) return 'unfinished';
  if (received>0) return received===expected?'ready':'partial';
  if (!latest) return 'unknown';
  return date>latest?'waiting':'missing';
}

function dateRanges(dates) {
  const ranges=[];
  let first=dates[0], last=first;
  for (const date of dates.slice(1)) {
    if (previousDay(date)!==last) {
      ranges.push(first===last?first:first+' 至 '+last);
      first=date;
    }
    last=date;
  }
  ranges.push(first===last?first:first+' 至 '+last);
  return ranges.join('、');
}
const productSignals = [
  {volume:'impressions',denominator:'impressions',rate:'ctr',minimum:100,label:'高曝光 · 低点击率'},
  {volume:'clicks',denominator:'clicks',rate:'cartRate',minimum:20,label:'高点击 · 低加购率'},
  {volume:'carts',denominator:'clicks',rate:'conversion',minimum:10,label:'高加购 · 低点击下单率'},
];

function ratio(numerator, denominator) {
  return Number.isFinite(numerator) && denominator>0 ? numerator/denominator : null;
}

function productFlags(rows) {
  const flags=new Map(rows.map(row=>[row.id,[]]));
  const products=rows.map(row=>({...row,ctr:ratio(row.clicks,row.impressions),cartRate:ratio(row.carts,row.clicks)}));
  for (const {volume,denominator,rate,minimum,label} of productSignals) {
    const eligible=products.filter(row=>row[volume]>0 && row[denominator]>0 && Number.isFinite(row[rate]));
    if (eligible.length<2) continue;
    const volumes=eligible.map(row=>row[volume]).sort((a,b)=>a-b);
    const middle=Math.floor(volumes.length/2);
    const median=(volumes[middle]+volumes[Math.floor((volumes.length-1)/2)])/2;
    const threshold=Math.max(minimum,median);
    const weight=eligible.reduce((sum,row)=>sum+row[denominator],0);
    const baseline=eligible.reduce((sum,row)=>sum+row[rate]*row[denominator],0)/weight;
    for (const row of eligible) {
      if (row[volume]>=threshold && row[rate]<baseline*0.75) {
        flags.get(row.id).push({label,description:'量级 ≥ '+numbers.format(threshold)+'，比率低于同店基准的 75%（基准 '+rates.format(baseline)+'）'});
      }
    }
  }
  return flags;
}

function latestComplete(report, shopKey) {
  if (report?.state!=='ready' || !report[shopKey]?.length) return null;
  const dates=report[shopKey].map(shop=>shop.latestDate);
  return dates.every(Boolean) ? dates.sort()[0] : null;
}

function comparisonTotals(traffic, products, end) {
  const sum = (rows,key) => rows.every(row=>Number.isFinite(row[key])) ? rows.reduce((total,row)=>total+row[key],0) : null;
  const trafficReady=latestComplete(traffic,'rows')>=end;
  const productsReady=latestComplete(products,'shops')>=end;
  const impressions=trafficReady?sum(traffic.rows,'impressions'):null;
  const clicks=trafficReady?sum(traffic.rows,'clicks'):null;
  return {impressions,clicks,ctr:impressions>0&&clicks!==null?clicks/impressions:null,
    carts:productsReady?sum(products.shops.flatMap(shop=>shop.rows),'carts'):null,
    conversion:trafficReady&&traffic.rows.length===1?traffic.rows[0].conversion:null};
}

export function createShopFunnel({request,plotTrend}) {
  const el = suffix => document.getElementById('funnel-'+suffix);
  const panel = document.getElementById('shop-funnel');
  const picker = el('market'), metric = el('metric'), mode = el('mode'), canvas = el('chart');
  const dailyDetails = el('daily-details');
  let session, selected, productDetail;

  function node(tag, content) {
    const result = document.createElement(tag);
    if (content !== undefined) result.textContent = content;
    return result;
  }

  function showCoverage(target,title,dates,states) {
    const details=el(target+'-coverage');
    const summary=node('summary',title+' · '+dates.length+' 天');
    const badges=node('span'), list=node('ul');
    badges.className='data-coverage-summary';
    for (const [state,label] of Object.entries(coverageLabels)) {
      const days=dates.filter(date=>states.get(date)===state);
      if (!days.length) continue;
      const badge=node('span',label+' '+days.length+' 天');
      badge.className='badge';
      badge.dataset.state=state==='ready'?'ready':'notice';
      badges.append(badge);
      list.append(node('li',label+' '+dateRanges(days)));
    }
    summary.append(badges);
    details.replaceChildren(summary,list);
    details.hidden=false;
  }

  function markComparisonSelection() {
    for (const button of el('comparison-rows').querySelectorAll('button[data-market]')) {
      const active=button.dataset.market===picker.value;
      button.setAttribute('aria-pressed',String(active));
      button.closest('tr').toggleAttribute('data-selected',active);
    }
  }

  function comparisonTable(outcomes) {
    const body=document.createDocumentFragment();
    for (const item of outcomes) {
      const tr=node('tr'), title=node('td'), button=node('button',item.market.name);
      button.type='button';button.className='market-link';button.dataset.market=item.market.code;
      button.onclick=()=>{
        if (picker.value!==item.market.code) { picker.value=item.market.code; selectMarket(); }
        el('title').focus();
      };
      title.append(button);tr.append(title);
      for (const key of comparisonMetrics) {
        const td=node('td'), current=item.current?.[key], previous=item.previous?.[key];
        const change=dailyChange(current,previous), delta=node('small',showChange(change));
        if (change>=0.00005) delta.dataset.direction='up';
        if (change<=-0.00005) delta.dataset.direction='down';
        td.append(node('strong',display(current,key)),delta);tr.append(td);
      }
      const state=node('td',item.status);
      if (item.cutoff) {
        const cutoff=node('small','店铺流量更新至 '+item.cutoff);
        cutoff.className='market-note';
        state.append(cutoff);
      }
      tr.append(state);body.append(tr);
    }
    el('comparison-rows').replaceChildren(body);
    markComparisonSelection();
  }

  async function showComparison() {
    const run=session;
    const {start,end,markets,comparisonController}=run;
    const panel=el('comparison'), period=el('comparison-period');
    panel.hidden=markets.length<2;
    if (panel.hidden) return;
    const outcomes=markets.map(market=>({market,status:market.authorized?'正在读取':'店铺待授权'}));
    comparisonTable(outcomes);
    period.textContent='正在核对各店已更新的完整自然日…';
    const load=async (path,market,first,last)=>{
      try {return await request(path+'?'+new URLSearchParams({market,start:first,end:last}),{signal:comparisonController.signal});}
      catch {return null;}
    };
    const active=outcomes.filter(item=>item.market.authorized);
    await Promise.all(active.map(async item=>{
      item.probe=await load('traffic',item.market.code,start,end);
      item.cutoff=latestComplete(item.probe,'rows');
      if (item.cutoff && item.probe.end) item.cutoff=[item.cutoff,item.probe.end,end].sort()[0];
      if (!item.cutoff || item.cutoff<start) {
        item.cutoff=null;
        item.status=states[item.probe?.state]||(item.probe?'区间暂无完整流量数据':'店铺流量读取失败');
      }
    }));
    if (session!==run) return;
    const comparable=active.filter(item=>item.cutoff);
    if (!comparable.length) {
      period.textContent='所选区间暂无可比较的完整日期。';
      comparisonTable(outcomes);return;
    }
    const cutoff=comparable.map(item=>item.cutoff).sort()[0];
    const duration=(Date.parse(cutoff)-Date.parse(start))/86_400_000+1;
    const previousEnd=previousDay(start);
    const previousStart=new Date(Date.parse(start)-duration*86_400_000).toISOString().slice(0,10);
    period.textContent='本期 '+start+' 至 '+cutoff+' · 上期 '+previousStart+' 至 '+previousEnd+' · 各 '+duration+' 天'+
      (cutoff<end?' · 已按各店共同覆盖日期对齐，所选区间余下 '+(calendarDays(start,end).length-duration)+' 天未纳入比较':'');
    await Promise.all(comparable.map(async item=>{
      const market=item.market.code;
      const [currentTraffic,currentProducts,previousTraffic,previousProducts]=await Promise.all([
        item.probe.end===cutoff ? item.probe : load('traffic',market,start,cutoff),
        load('product-funnel',market,start,cutoff),load('traffic',market,previousStart,previousEnd),
        load('product-funnel',market,previousStart,previousEnd),
      ]);
      item.current=comparisonTotals(currentTraffic,currentProducts,cutoff);
      item.previous=comparisonTotals(previousTraffic,previousProducts,previousEnd);
      const complete=values=>comparisonMetrics.every(key=>Number.isFinite(values[key]));
      item.status=complete(item.current)&&complete(item.previous)?'两期已读取'
        : complete(item.current)?'上期数据不完整':'本期部分指标缺失';
    }));
    if (session===run) comparisonTable(outcomes);
  }

  function report(path,start=session.start,end=session.end,market=selected.market) {
    const {controller}=session, cache=selected.reports;
    const key=[path,market,start,end].join(':');
    if (!cache.has(key)) {
      cache.set(key,request(path+'?'+new URLSearchParams({market,start,end}),{signal:controller.signal})
        .catch(error=>{cache.delete(key);throw error;}));
    }
    return cache.get(key);
  }

  async function trendReport(path, compare, market=selected.market) {
    const {start,end}=session;
    const current=report(path,start,end,market);
    const before=previousDay(start);
    const prior=compare ? report(path,before,before,market).catch(()=>null) : null;
    const [data,previous]=await Promise.all([current,prior]);
    const dates=calendarDays(start,end);
    const shops=data.shops.map(shop=>{
      const baseline=previous?.shops?.find(row=>row.id===shop.id)?.rows.find(row=>row.date===before);
      return {...shop,byDate:new Map([...(baseline?[[before,baseline]]:[]),...shop.rows.map(row=>[row.date,row])])};
    });
    return {...data,dates,shops};
  }

  function draw() {
    const model = selected?.model;
    if (!model || panel.hidden) return;
    plotTrend(canvas,model);
  }

  function drawMixedTrend(dates, series, view, multipleShops) {
    const compare=view==='change', indexed=view==='index';
    const unit=compare?'日环比':indexed?'相对走势（基准 100）':labels[series[0].key];
    const percent=compare||(!indexed&&series[0].key==='conversion');
    const lines=series.map(({key,shop,shopIndex,label:seriesLabel,color})=>{
      const original=dates.map(date=>shop.byDate.get(date)?.[key]??null);
      const baseline=indexed?original.findIndex(value=>Number.isFinite(value)&&value>0):-1;
      const label=seriesLabel||labels[key]+(multipleShops?' · '+shop.shop:'');
      return {label,color:color||metricColors[key],dash:shopIndex>0,fill:series.length===1&&!indexed&&!color,
        baselineDate:dates[baseline],values:original.map((value,index)=>{
          if (compare) return dailyChange(value,shop.byDate.get(previousDay(dates[index]))?.[key]);
          if (indexed) return Number.isFinite(value)&&baseline>=0 ? value/original[baseline]*100 : null;
          return value;
        }),
        format(value,index){
          const raw=display(original[index],key);
          if (!indexed&&!compare) return raw;
          const adjusted=Number.isFinite(value)?(indexed?indexFormat.format(value):showChange(value)):'—';
          return Number.isFinite(original[index]) ? adjusted+'（原值 '+raw+'）' : adjusted;
        }};
    });
    const entries=lines.map(line=>{
      const item=node('li',line.label+(indexed?(line.baselineDate?' · '+line.baselineDate.slice(5)+' = 100':' · 暂无非零基准'):''));
      item.style.setProperty('--series-color','var('+line.color+')');
      item.toggleAttribute('data-dashed',line.dash);
      return item;
    });
    el('trend-legend').replaceChildren(...entries);
    canvas.setAttribute('aria-label',unit+' · '+lines.map(line=>line.label).join('、'));
    selected.model={dates,unit,lines,integer:view==='value'&&!percent,
      axisFormat:percent?value=>axisPercent.format(value):undefined};
    canvas.closest('figure').hidden=false;
    draw();
  }

  function drawDaily(traffic,carts) {
    const data=traffic?.state==='ready'?traffic:carts?.state==='ready'?carts:null;
    if (!data) return;
    const cartByShop=new Map((carts?.shops||[]).map(shop=>[shop.id,shop]));
    const header = node('tr');
    const headers=['日期',...(data.shops.length>1?['店铺']:[]),...Object.entries(labels).flatMap(([key,label])=>
      [label,({impressions:'曝光',clicks:'点击',carts:'加购',conversion:'转化率'})[key]+'环比'])];
    for (const text of headers) {
      const th=node('th',text);
      th.scope='col';header.append(th);
    }
    const table=node('table'), head=node('thead'), body=node('tbody');
    head.append(header);
    for (const date of data.dates) {
      const before=previousDay(date);
      for (const shop of data.shops) {
        const tr=node('tr');
        tr.append(node('td',date));
        if (data.shops.length>1) tr.append(node('td',shop.shop));
        for (const key of Object.keys(labels)) {
          const byDate=key==='carts'?cartByShop.get(shop.id)?.byDate:shop.byDate;
          const value=byDate?.get(date)?.[key];
          const change=dailyChange(value,byDate?.get(before)?.[key]);
          const cell=node('td',showChange(change));
          if (change>=0.00005) cell.dataset.direction='up';
          if (change<=-0.00005) cell.dataset.direction='down';
          tr.append(node('td',display(value,key)),cell);
        }
        body.append(tr);
      }
    }
    table.append(head,body);
    el('daily').replaceChildren(table);
  }

  async function showDaily() {
    if (!dailyDetails.open || !selected) return;
    const choice=selected, status=el('daily-status');
    el('daily-coverage').hidden=true;
    if (!choice.authorized) {status.textContent='店铺待授权。';return;}
    status.textContent='正在读取每日流量与加购数据…';
    const traffic=trendReport('traffic-trend',true).catch(()=>null);
    const carts=trendReport('cart-trend',true).catch(()=>null);
    const trafficData=await traffic;
    if (selected!==choice) return;
    drawDaily(trafficData,null);
    const cartData=await carts;
    if (selected!==choice) return;
    drawDaily(trafficData,cartData);
    if (trafficData?.state!=='ready' && cartData?.state!=='ready') {
      status.textContent=states[trafficData?.state]||'暂时无法读取每日数据。';
    } else {
      const data=trafficData?.state==='ready'?trafficData:cartData;
      const cartsByShop=new Map((cartData?.shops||[]).map(shop=>[shop.id,shop]));
      const trafficByShop=new Map((trafficData?.shops||[]).map(shop=>[shop.id,shop]));
      const trafficEnd=latestComplete(trafficData,'shops'), cartsEnd=latestComplete(cartData,'shops');
      const cutoff=trafficEnd&&cartsEnd?[trafficEnd,cartsEnd].sort()[0]:null;
      const coverage=new Map(data.dates.map(date=>{
        let received=0;
        for (const shop of data.shops) {
          const traffic=trafficByShop.get(shop.id)?.byDate.get(date);
          const carts=cartsByShop.get(shop.id)?.byDate.get(date)?.carts;
          received += [traffic?.impressions,traffic?.clicks,traffic?.conversion,carts].filter(Number.isFinite).length;
        }
        return [date,dateCoverage(date,data.end,cutoff,received,data.shops.length*4)];
      }));
      showCoverage('daily','每日明细数据覆盖',data.dates,coverage);
      status.textContent=cartData?.state==='ready'&&trafficData?.state==='ready'?'':'部分报表未返回，表格中留空。';
    }
  }

  async function showAllTrend(choice, keys, view, run, status) {
    const {availableMarkets:markets,start,end}=session;
    const paths=[...new Set(keys.map(trendPath))];
    const reports=new Map();
    const active=markets.filter(market=>market.authorized);
    for (let index=0;index<active.length;index+=2) {
      await Promise.all(active.slice(index,index+2).map(async market=>{
        const results=await Promise.allSettled(paths.map(path=>trendReport(path,view==='change',market.code)));
        reports.set(market.code,new Map(paths.map((path,index)=>[path,results[index].value])));
      }));
      if (selected!==choice || choice.trendRun!==run) return;
    }
    const dates=calendarDays(start,end);
    const getReport=(market,key)=>reports.get(market.code)?.get(trendPath(key));
    const valuesFor=(market,key,date)=>{
      const shops=getReport(market,key)?.shops;
      const values=shops?.map(shop=>shop.byDate.get(date)?.[key]);
      return values?.length&&values.every(Number.isFinite)?values:null;
    };
    const series=[];
    for (const key of keys) {
      if (key==='conversion') {
        markets.forEach((market,index)=>{
          const shops=getReport(market,key)?.shops||[];
          for (const shop of shops) {
            if (!dates.some(date=>Number.isFinite(shop.byDate.get(date)?.[key]))) continue;
            const suffix=shops.length>1?'（'+shop.shop+'）':'';
            series.push({key,shop,label:market.name+' · '+labels[key]+suffix,color:conversionColors[index%conversionColors.length]});
          }
        });
        continue;
      }
      const byDate=new Map([previousDay(start),...dates].map(date=>{
        const values=markets.map(market=>valuesFor(market,key,date));
        return [date,{[key]:values.every(Boolean)?values.flat().reduce((sum,value)=>sum+value,0):null}];
      }));
      if (dates.some(date=>Number.isFinite(byDate.get(date)[key]))) {
        series.push({key,shop:{byDate},label:'合计'+labels[key]});
      }
    }
    const cutoffs=markets.flatMap(market=>keys.map(key=>latestComplete(getReport(market,key),'shops')));
    const latest=cutoffs.every(Boolean)?cutoffs.sort()[0]:null;
    const localEnd=[end,...markets.filter(market=>market.today).map(market=>previousDay(market.today))].sort()[0];
    const expected=keys.length*markets.length;
    const coverage=new Map(dates.map(date=>{
      const received=markets.reduce((count,market)=>count+
        keys.filter(key=>valuesFor(market,key,date)).length,0);
      return [date,received>0&&received<expected?'partial':dateCoverage(date,localEnd,latest,received,expected)];
    }));
    showCoverage('trend','全部店铺数据覆盖',dates,coverage);
    const missing=keys.filter(key=>!series.some(line=>line.key===key));
    const unavailable=markets.filter(market=>keys.some(key=>getReport(market,key)?.state!=='ready'));
    status.textContent=[
      latest?'各店共同更新至 '+[latest,localEnd].sort()[0]:'',
      keys.some(key=>key!=='conversion')?'按各店当地日期求和，店铺数据未齐的日期留空。':'',
      keys.includes('conversion')?'付款转化率按店铺展示。':'',
      unavailable.length?'部分报表未返回 '+unavailable.map(market=>market.name).join('、'):'',
      missing.length?'暂无可绘制数据 '+missing.map(key=>labels[key]).join('、'):'',
      view==='index'?'每条曲线以首个非零日期为 100，悬停可查看原值。':'',
      view==='change'?'前一自然日缺失或为零时，环比留空。':'',
    ].filter(Boolean).join(' · ');
    if (series.length) drawMixedTrend(dates,series,view,false);
  }

  async function showTrend() {
    const choice=selected;
    if (!choice) return;
    const keys=[...metric.querySelectorAll('input:checked')].map(input=>input.value);
    const rawOption=mode.querySelector('[value="value"]');
    rawOption.disabled=keys.length>1;
    if (rawOption.disabled&&mode.value==='value') mode.value='index';
    const view=mode.value, run={};
    choice.trendRun=run;
    choice.model=null;
    canvas.closest('figure').hidden=true;
    const status=el('status');
    el('trend-coverage').hidden=true;
    if (!keys.length) { status.textContent='请选择至少一个指标。'; return; }
    if (!choice.all&&!choice.authorized) { status.textContent='店铺待授权。'; return; }
    status.textContent='正在读取所选指标…';
    if (choice.all) {
      await showAllTrend(choice,keys,view,run,status);
      return;
    }
    const paths=[...new Set(keys.map(trendPath))];
    const outcomes=await Promise.allSettled(paths.map(path=>trendReport(path,view==='change')));
    if (selected!==choice || choice.trendRun!==run) return;
    const reports=new Map(paths.map((path,index)=>[path,outcomes[index].value]));
    const ready=[...reports.values()].filter(data=>data?.state==='ready');
    if (!ready.length) {
      const outcome=outcomes[0];
      status.textContent=outcome.reason?.message||states[outcome.value?.state]||'暂无可用报表。';
      return;
    }
    const {dates,end}=ready[0];
    const shopIds=[...new Set(ready.flatMap(data=>data.shops.map(shop=>shop.id)))];
    const cutoffs=ready.map(data=>latestComplete(data,'shops'));
    const latest=ready.length===paths.length&&cutoffs.every(Boolean)?cutoffs.sort()[0]:null;
    const series=keys.flatMap(key=>(reports.get(trendPath(key))?.shops||[]).map(shop=>({key,shop,shopIndex:shopIds.indexOf(shop.id)})));
    const available=series.filter(({key,shop})=>dates.some(date=>Number.isFinite(shop.byDate.get(date)?.[key])));
    const missing=keys.filter(key=>!available.some(line=>line.key===key));
    const coverage=new Map(dates.map(date=>{
      const received=available.filter(({key,shop})=>Number.isFinite(shop.byDate.get(date)?.[key])).length;
      return [date,dateCoverage(date,end,latest,received,keys.length*shopIds.length)];
    }));
    showCoverage('trend',(keys.length===1?labels[keys[0]]:'所选指标')+'数据覆盖',dates,coverage);
    status.textContent=[
      latest?'所选指标共同更新至 '+[latest,end].sort()[0]:'',
      missing.length?'暂无可绘制数据：'+missing.map(key=>labels[key]).join('、'):'',
      view==='index'?'每条曲线以首个非零日期为基准 100，图例标出基准日，可悬停查看原值。':'',
      view==='change'?'前一自然日缺失或为零时，环比留空。':'',
    ].filter(Boolean).join(' · ');
    if (available.length) drawMixedTrend(dates,available,view,shopIds.length>1);
  }

  function renderProducts() {
    const data=selected?.products;
    el('products-scroll').hidden=!data;
    if (!data) return;
    const query=el('search').value.trim().toLowerCase(), key=el('sort').value;
    const rows=selected.productRows;
    const visible=rows.filter(row=>[row.id,row.title||'',row.shop].some(value=>value.toLowerCase().includes(query)))
      .sort((a,b)=>(b[key]??-1)-(a[key]??-1) || a.id.localeCompare(b.id));
    const body=document.createDocumentFragment();
    for (const product of visible) {
      const tr=node('tr'), label=node('td'), link=node('a','打开商品页');
      const button=node('button',product.title||'商品 '+product.id);
      button.type='button';button.className='market-link product-title';button.dataset.product=product.id;
      button.setAttribute('aria-controls','funnel-product-detail');
      button.onclick=()=>void openProduct(product,button);
      const url=new URL('https://shop.tiktok.com/view/product/'+product.id);
      if (product.region) url.searchParams.set('region',product.region);
      link.href=url.href; link.target='_blank'; link.rel='noopener noreferrer';
      link.className='product-source';
      const note=node('small',product.shop+' · '+product.id);
      note.className='market-note';
      label.append(button,note,link);
      tr.append(label);
      for (const metric of Object.keys(labels)) tr.append(node('td',display(product[metric],metric)));
      const cell=node('td'), flags=node('div');
      flags.className='product-flags';
      for (const flag of product.flags) {
        const badge=node('span',flag.label);
        badge.className='badge';badge.title=flag.description;flags.append(badge);
      }
      cell.append(product.flags.length?flags:'—');tr.append(cell);
      body.append(tr);
    }
    if (!visible.length) {const tr=node('tr'),td=node('td',query?'没有匹配的商品。':'所选日期暂无商品流量。');td.colSpan=6;tr.append(td);body.append(tr);}
    el('products').replaceChildren(body);
    const latest=latestComplete(data,'shops');
    const complete=Boolean(latest&&latest>=data.end&&rows.every(row=>row.carts!==null));
    const carts=complete?' · 区间商品加购 '+numbers.format(rows.reduce((total,row)=>total+row.carts,0))+' 次':'';
    const coverage=latest?'平台更新至 '+[latest,data.end].sort()[0]+(latest<data.end?'，剩余已结束日期待更新':''):'平台更新日期未确认';
    const unfinished=data.end<session.end?' · '+calendarDays(data.end,session.end).slice(1).length+' 天当地日期未结束':'';
    el('products-status').textContent=visible.length+' / '+rows.length+' 个商品链接 · '+coverage+unfinished+carts;
  }

  function closeProduct(restoreFocus=false) {
    const detail=productDetail;
    detail?.controller.abort();
    productDetail=undefined;
    el('product-detail').hidden=true;
    if (restoreFocus) (detail?.button.isConnected ? detail.button : el('search')).focus();
  }

  function formatProduct(value,key,currency) {
    if (key!=='gmv') return display(value,key);
    if (!Number.isFinite(value)) return '—';
    return currency ? new Intl.NumberFormat('zh-CN',{style:'currency',currency,currencyDisplay:'code'}).format(value) : numbers.format(value);
  }

  function drawProduct() {
    const model=productDetail?.model;
    if (!model || panel.hidden || el('product-charts').hidden) return;
    for (const group of ['traffic','sales']) {
      const key=el('product-'+group).value, chart=el('product-'+group+'-chart');
      const percent=key==='ctr'||key==='conversion';
      const currency=key==='gmv'&&model.currencies.length===1?model.currencies[0]:null;
      const title=productLabels[key]+(currency?'（'+currency+'）':'');
      chart.setAttribute('aria-label',title+'每日趋势');
      const format=value=>formatProduct(value,key,currency);
      plotTrend(chart,{dates:model.dates,unit:title,integer:!percent&&key!=='gmv',format,
        axisFormat:percent?value=>axisPercent.format(value):undefined,
        lines:[{label:title,color:colors[group==='traffic'?0:1],fill:true,values:model.dates.map(date=>{
          if (key==='gmv' && model.currencies.length>1) return null;
          return model.byDate.get(date)?.[key]??null;
        })}]});
    }
  }

  async function openProduct(product,button) {
    closeProduct();
    const detail={controller:new AbortController(),button};
    productDetail=detail;
    const title=el('product-title'), status=el('product-status');
    const daily=el('product-daily'), charts=el('product-charts');
    title.textContent=product.title||'商品 '+product.id;
    el('product-context').textContent=product.shop+' · '+product.id+' · '+session.start+' 至 '+session.end;
    status.textContent='正在读取商品的每日流量和销售…';
    charts.hidden=true;
    el('product-coverage').hidden=true;
    el('product-coverage').open=false;
    daily.hidden=true;
    daily.open=false;
    el('product-detail').hidden=false;
    title.focus();
    const {start,end}=session;
    const query=new URLSearchParams({market:selected.market,start,end,product:product.id,shop:product.shopId});
    try {
      const data=await request('product-trend?'+query,{signal:detail.controller.signal});
      if (productDetail!==detail) return;
      if (data.state!=='ready') {status.textContent=states[data.state]||'暂无商品每日数据。';return;}
      const shop=data.shops[0];
      const dates=calendarDays(start,end);
      const byDate=new Map(shop.rows.map(row=>[row.date,{...row,ctr:ratio(row.clicks,row.impressions)}]));
      // Older cached reports are stored only when all completed dates are covered.
      const covered=new Set(shop.coveredDates??calendarDays(data.start,data.end));
      const coverage=new Map(dates.map(date=>{
        const row=byDate.get(date);
        if (covered.has(date) && !row) return [date,'absent'];
        const received=productMetrics.filter(key=>Number.isFinite(row?.[key])).length;
        return [date,dateCoverage(date,data.end,shop.latestDate,received,productMetrics.length)];
      }));
      const currencies=[...new Set(shop.rows.map(row=>row.currency).filter(Boolean))];
      detail.model={dates,byDate,currencies};
      status.textContent='平台已更新 '+shop.coveredDays+' / '+dates.length+' 天 · 商品有记录 '+byDate.size+' 天'+
        (shop.latestDate?' · 数据截至 '+shop.latestDate:'')+(currencies.length>1?' · GMV 按币种查看每日明细':'');
      showCoverage('product','商品数据覆盖',dates,coverage);
      const body=document.createDocumentFragment();
      for (const date of dates) {
        const tr=node('tr'), row=byDate.get(date);
        tr.append(node('td',date));
        for (const key of productMetrics) tr.append(node('td',formatProduct(row?.[key],key,row?.currency)));
        tr.append(node('td',coverageLabels[coverage.get(date)]));
        body.append(tr);
      }
      el('product-days').replaceChildren(body);
      daily.hidden=false;
      charts.hidden=byDate.size===0;
      drawProduct();
    } catch (error) {
      if (productDetail===detail) status.textContent=error.message;
    }
  }

  async function showProducts() {
    const choice=selected;
    const status=el('products-status');
    el('products-scroll').hidden=true;
    if (!choice.authorized) { status.textContent='店铺待授权。'; return; }
    status.textContent='正在读取商品链接流量…';
    try {
      const data=await report('product-funnel');
      if (selected!==choice) return;
      if (data.state!=='ready') { status.textContent=states[data.state]||'暂无商品链接流量。'; return; }
      choice.products=data;
      choice.productRows=data.shops.flatMap(shop=>{
        const flags=productFlags(shop.rows);
        return shop.rows.map(row=>({...row,shop:shop.shop,shopId:shop.id,region:shop.region,flags:flags.get(row.id)}));
      });
      renderProducts();
    } catch (error) { if (selected===choice) status.textContent=error.message; }
  }

  function selectMarket() {
    closeProduct();
    session.controller.abort();
    session.controller=new AbortController();
    const all=picker.value==='ALL';
    if (!all) session.detailMarket=session.availableMarkets.find(market=>market.code===picker.value);
    const detail=session.detailMarket;
    selected={all,market:detail.code,authorized:detail.authorized,reports:new Map(),model:null};
    el('daily-shop').textContent=all?' · '+detail.name:'';
    el('products-shop').hidden=!all;
    el('products-shop').textContent=all?'商品链接明细 · '+detail.name:'';
    markComparisonSelection();
    el('daily').replaceChildren();
    void showTrend();
    void showProducts();
    void showDaily();
  }

  picker.onchange=selectMarket;
  metric.onchange=showTrend;
  mode.onchange=showTrend;
  dailyDetails.ontoggle=showDaily;
  el('search').oninput=renderProducts;
  el('sort').onchange=renderProducts;
  el('product-close').onclick=()=>closeProduct(true);
  el('product-traffic').onchange=drawProduct;
  el('product-sales').onchange=drawProduct;
  let drawRaf=0, productDrawRaf=0;
  new ResizeObserver(()=>{
    if (drawRaf || !canvas.clientWidth) return;
    drawRaf=requestAnimationFrame(()=>{ drawRaf=0; draw(); });
  }).observe(canvas.parentElement);
  new ResizeObserver(()=>{
    if (productDrawRaf || el('product-charts').hidden) return;
    productDrawRaf=requestAnimationFrame(()=>{ productDrawRaf=0; drawProduct(); });
  }).observe(el('product-charts'));

  return {
    clear(){ closeProduct(); session?.controller.abort(); session?.comparisonController.abort(); session=undefined; selected=undefined; panel.hidden=true; },
    show(markets,start,end,availableMarkets=markets){
      const previous=picker.value;
      const detailMarket=markets.find(market=>market.code===previous)||markets.find(market=>market.authorized)||markets[0];
      session={markets,availableMarkets,detailMarket,start,end,controller:new AbortController(),comparisonController:new AbortController()};
      const options=availableMarkets.map(market=>new Option(market.name,market.code));
      if (availableMarkets.length>1) options.unshift(new Option('全部店铺','ALL'));
      picker.replaceChildren(...options);
      picker.value=previous==='ALL'&&availableMarkets.length>1 ? 'ALL' : detailMarket.code;
      picker.disabled=options.length===1;
      panel.hidden=false;
      selectMarket();
      void showComparison();
    },
  };
}
