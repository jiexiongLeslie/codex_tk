const count = new Intl.NumberFormat('zh-CN');
const currency = (value, code) => new Intl.NumberFormat('zh-CN', {
  style: 'currency', currency: code, currencyDisplay: 'code',
}).format(value);
const dayMs = 86_400_000;
const formatTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short',
});
const text = (element, value) => { element.textContent = value; };
const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
function flashText(element, value) {
  const next = String(value ?? '');
  if (element.textContent === next) return;
  element.textContent = next;
  if (reducedMotion() || next === '—') return;
  element.classList.remove('value-updated');
  void element.offsetWidth;
  element.classList.add('value-updated');
}
const daysIn = (start, end) => Array.from({ length: Math.round((Date.parse(end) - Date.parse(start)) / dayMs) + 1 },
  (_, i) => new Date(Date.parse(start) + i * dayMs).toISOString().slice(0, 10));

async function get(path, signal) {
  const response = await fetch('/api/tiktok-shop/' + path, { signal });
  const data = await response.json();
  if (!response.ok) throw new Error(data.message || '店铺数据暂时无法读取。');
  return data;
}

function totals(rows) {
  const result = { orders: 0, paid: 0, canceled: 0, amounts: new Map(), missing: 0 };
  for (const row of rows) {
    result.orders += row.orders;
    result.paid += row.paidOrders;
    result.canceled += row.canceledOrders;
    result.missing += row.missingPaidAmounts;
    if (row.currency && row.paidOrders > row.missingPaidAmounts) {
      result.amounts.set(row.currency, (result.amounts.get(row.currency) || 0) + row.amountCents);
    }
  }
  return result;
}

function adDaily(rows, dates) {
  const totals = new Map();
  for (const row of rows) {
    if (Number.isFinite(row.spend)) totals.set(row.date, (totals.get(row.date) || 0) + row.spend);
  }
  return dates.map(day => totals.get(day) ?? null);
}

const trendStates = new WeakMap();
const compact = new Intl.NumberFormat('zh-CN', {notation:'compact',maximumFractionDigits:1});
const clamp = (value, first, last) => Math.min(last,Math.max(first,value));

function axisScale(values, integer) {
  const low = Math.min(0,...values);
  const high = Math.max(0,...values);
  const target = (high-low)/4 || (integer ? 1 : .25);
  const magnitude = 10 ** Math.floor(Math.log10(target));
  const step = Math.max(integer?1:0, ([1,2,2.5,5,10].find(value=>value*magnitude>=target) || 10)*magnitude);
  const min = Math.floor(low/step)*step;
  const max = Math.max(min+step,Math.ceil(high/step)*step);
  const ticks = Array.from({length:Math.round((max-min)/step)+1},(_,i)=>Number((min+i*step).toPrecision(10)));
  return {min,max,ticks};
}

function pathSegment(ctx, points) {
  ctx.moveTo(points[0].x,points[0].y);
  const differences = points.slice(1).map((point,i)=>point.y-points[i].y);
  const tangent = i => {
    if (i===0) return differences[0] || 0;
    if (i===points.length-1) return differences.at(-1);
    const a=differences[i-1], b=differences[i];
    return a*b>0 ? 2*a*b/(a+b) : 0;
  };
  for (let i=1;i<points.length;i++) {
    const a=points[i-1], b=points[i], third=(b.x-a.x)/3;
    ctx.bezierCurveTo(a.x+third,a.y+tangent(i-1)/3,b.x-third,b.y-tangent(i)/3,b.x,b.y);
  }
}

function renderPlot(canvas,state) {
  const {dates,format,unit,integer,lines,active,tooltip,announcement,axisFormat}=state;
  const width=canvas.clientWidth, height=canvas.clientHeight;
  if (!width || !height) return;
  const ratio=Math.min(window.devicePixelRatio || 1,3);
  canvas.width=Math.round(width*ratio);
  canvas.height=Math.round(height*ratio);
  const ctx=canvas.getContext('2d');
  if (!ctx) return;
  const style=getComputedStyle(canvas);
  const color=name=>style.getPropertyValue(name).trim();
  ctx.scale(ratio,ratio);
  ctx.font=(style.fontSize || '13px')+' '+(color('--figures') || '"Segoe UI", sans-serif');
  ctx.fillStyle=color('--muted');
  const numbers=lines.flatMap(line=>line.values.filter(Number.isFinite));
  if (!numbers.length) {
    ctx.textAlign='center';
    ctx.fillText('此日期区间暂无数据',width/2,height/2);
    tooltip.hidden=true;
    state.bounds=null;
    return;
  }
  const {min,max,ticks}=axisScale(numbers,integer);
  const labels=ticks.map(value=>axisFormat?axisFormat(value):compact.format(value));
  const left=Math.max(36,...labels.map(label=>ctx.measureText(label).width+14));
  const right=Math.max(left+1,width-16), top=38, bottom=height-35;
  const x=index=>dates.length===1?(left+right)/2:left+index*(right-left)/(dates.length-1);
  const y=value=>bottom-(value-min)*(bottom-top)/(max-min);
  state.bounds={left,right,top,bottom};
  ctx.fillText(unit,4,16);
  ctx.textAlign='right';
  for (const [i,value] of ticks.entries()) {
    const level=y(value);
    ctx.strokeStyle=value===0?color('--line-strong'):color('--line');
    ctx.beginPath(); ctx.moveTo(left,level); ctx.lineTo(right,level); ctx.stroke();
    ctx.fillText(labels[i],left-9,level+4);
  }
  const tickCount=Math.min(dates.length,Math.max(2,Math.floor((right-left)/65)+1));
  ctx.textAlign='center';
  for (let i=0;i<tickCount;i++) {
    const index=Math.round(i*(dates.length-1)/Math.max(1,tickCount-1));
    ctx.fillText(dates[index].slice(5),clamp(x(index),22,width-22),height-11);
  }
  const progress = clamp(state.progress ?? 1, 0, 1);
  ctx.save();
  if (progress < 1) {
    ctx.beginPath();
    ctx.rect(left - 8, top - 16, (right - left + 16) * progress, bottom - top + 28);
    ctx.clip();
  }
  ctx.lineJoin=ctx.lineCap='round';
  for (const line of lines) {
    const stroke=color(line.color);
    const segments=[];
    let current=[];
    for (const [index,value] of line.values.entries()) {
      if (Number.isFinite(value)) current.push({x:x(index),y:y(value)});
      else if (current.length) { segments.push(current); current=[]; }
    }
    if (current.length) segments.push(current);
    for (const segment of segments) {
      ctx.beginPath();
      pathSegment(ctx,segment);
      if (line.fill && segment.length>1) {
        const gradient=ctx.createLinearGradient(0,top,0,bottom);
        gradient.addColorStop(0,color(line.color+'-area'));
        gradient.addColorStop(1,'transparent');
        ctx.lineTo(segment.at(-1).x,y(0)); ctx.lineTo(segment[0].x,y(0)); ctx.closePath();
        ctx.fillStyle=gradient; ctx.fill();
        ctx.beginPath(); pathSegment(ctx,segment);
      }
      ctx.strokeStyle=stroke;
      ctx.lineWidth=line.dash?1.8:2.5;
      ctx.setLineDash(line.dash?[5,5]:[]);
      ctx.stroke();
      if (dates.length<=14 || segment.length===1) {
        ctx.fillStyle=stroke;
        for (const point of segment) { ctx.beginPath();ctx.arc(point.x,point.y,2.8,0,Math.PI*2);ctx.fill(); }
      }
    }
  }
  ctx.restore();
  ctx.setLineDash([]);
  if (active==null || !dates[active] || progress < 0.85) { tooltip.hidden=true; return; }
  const cursor=x(active);
  ctx.strokeStyle=color('--line-strong');ctx.lineWidth=1;ctx.setLineDash([3,4]);
  ctx.beginPath();ctx.moveTo(cursor,top);ctx.lineTo(cursor,bottom);ctx.stroke();ctx.setLineDash([]);
  const entries=lines.slice().reverse().map(line=>{
    const value=line.values[active];
    const seriesColor=color(line.color);
    if (Number.isFinite(value)) {
      ctx.save();
      ctx.beginPath();ctx.arc(cursor,y(value),9.5,0,Math.PI*2);
      ctx.fillStyle=seriesColor;ctx.globalAlpha=0.2;ctx.fill();
      ctx.restore();
      ctx.beginPath();ctx.arc(cursor,y(value),4.6,0,Math.PI*2);
      ctx.fillStyle=seriesColor;ctx.fill();
      ctx.lineWidth=2.2;ctx.strokeStyle=color('--surface');ctx.stroke();
    }
    const displayed=line.format ? line.format(value,active) : Number.isFinite(value)?format(value):'—';
    return [line.label,displayed,line.dates?.[active],seriesColor];
  });
  const heading=document.createElement('strong');
  text(heading,dates[active]);
  tooltip.replaceChildren(heading,...entries.map(([label,value,date,seriesColor])=>{
    const detail=document.createElement('span');
    detail.className='tt-row';
    const dot=document.createElement('span');
    dot.className='tt-dot';
    dot.style.background=seriesColor;
    detail.append(dot, document.createTextNode(label+' '+value+(date?' · '+date:'')));
    return detail;
  }));
  tooltip.hidden=false;
  const size=tooltip.offsetWidth;
  tooltip.style.left=clamp(cursor+12+size>width?cursor-size-12:cursor+12,2,Math.max(2,width-size-2))+'px';
  if (document.activeElement===canvas) text(announcement,tooltip.textContent);
}

export function plotTrend(canvas,model) {
  let state=trendStates.get(canvas);
  if (!state) {
    const tooltip=document.createElement('div'), announcement=document.createElement('div');
    tooltip.className='trend-tooltip';
    tooltip.hidden=true;
    announcement.className='chart-announcement';
    announcement.setAttribute('aria-live','polite');
    canvas.setAttribute('aria-description','使用左右方向键查看每日数值，Home 和 End 跳转至起止日期。');
    canvas.after(tooltip,announcement);
    state={tooltip,announcement,active:null,progress:1,raf:0,dataKey:''};
    trendStates.set(canvas,state);
    const select=index=>{
      if (state.active===index) return;
      state.active=index;
      renderPlot(canvas,state);
    };
    const point=event=>{
      const {bounds,dates}=state;
      if (!bounds) return;
      const cursor=event.clientX-canvas.getBoundingClientRect().left;
      const fraction=(cursor-bounds.left)/(bounds.right-bounds.left);
      select(clamp(Math.round(fraction*(dates.length-1)),0,dates.length-1));
    };
    canvas.addEventListener('pointermove',event=>{ if (event.pointerType!=='touch') point(event); });
    canvas.addEventListener('pointerdown',event=>{
      if (event.pointerType==='touch') {
        state.locked=true;
        point(event);
      } else {
        point(event);
      }
    });
    canvas.addEventListener('pointerleave',()=>{if(!state.locked && document.activeElement!==canvas)select(null);});
    canvas.addEventListener('blur',()=>{ state.locked=false; select(null); });
    document.addEventListener('pointerdown',event=>{
      if (state.locked && event.target!==canvas) { state.locked=false; select(null); }
    });
    canvas.addEventListener('keydown',event=>{
      if (!state.bounds) return;
      const end=state.dates.length-1;
      const target={ArrowLeft:(state.active??end)-1,ArrowRight:(state.active??-1)+1,Home:0,End:end};
      if (event.key==='Escape') {state.locked=false;select(null);return;}
      if (!Object.hasOwn(target,event.key)) return;
      event.preventDefault();
      select(clamp(target[event.key],0,end));
    });
  }
  const date=state.dates?.[state.active];
  Object.assign(state,model);
  const index=model.dates.indexOf(date);
  state.active=index<0?null:index;
  const hasValues=model.lines.some(line=>line.values.some(Number.isFinite));
  const nextKey=model.dates.join(',')+'|'+model.unit+'|'+model.lines.map(line=>line.label+':'+line.values.map(v=>v??'').join(',')).join(';');
  const shouldAnimate=!reducedMotion() && hasValues && nextKey!==state.dataKey && canvas.clientWidth>0;
  state.dataKey=nextKey;
  if (shouldAnimate) {
    if (state.raf) cancelAnimationFrame(state.raf);
    const started=performance.now(), duration=260;
    const step=now=>{
      const t=clamp((now-started)/duration,0,1);
      state.progress=1-(1-t)**3;
      renderPlot(canvas,state);
      if (t<1) state.raf=requestAnimationFrame(step);
      else state.raf=0;
    };
    state.progress=0;
    state.raf=requestAnimationFrame(step);
  } else {
    if (!state.raf) state.progress=1;
    renderPlot(canvas,state);
  }
}

function chart(canvas,dates,values,asMoney,baseline=[],previousDates=[]) {
  const format=asMoney?value=>currency(value,'USD'):count.format;
  const unit=asMoney?'花费（USD）':'付款订单（单）';
  const lines=[{label:baseline.length?'本期':unit,values,color:'--chart-primary',fill:true}];
  if (baseline.length) lines.unshift({label:'上期',values:baseline,dates:previousDates,color:'--chart-comparison',dash:true});
  plotTrend(canvas,{dates,format,unit,integer:!asMoney,lines});
}

function downloadCsv(name, rows) {
  const escape = value => {
    const field = String(value ?? '');
    const safe = /^[=+@\-\t\r]/.test(field) && !/^[-+]?\d+(?:\.\d+)?%?$/.test(field) ? "'" + field : field;
    return '"' + safe.replaceAll('"','""') + '"';
  };
  const url = URL.createObjectURL(new Blob(['\uFEFF'+rows.map(row => row.map(escape).join(',')).join('\r\n')],{ type:'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name + '.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function createOverview({ openShop, openAds }) {
  const el = id => document.getElementById(id);
  let controller, current, requestKey, markets, results = [];
  let metric = 'orders';
  const filter = el('home-market-filter');
  const valid = () => results.filter(item => item.report);
  const adSelected = () => metric !== 'orders';
  function renderTrend() {
    if (!current) return;
    const { start, end, snapshot } = current;
    const dates = daysIn(start, end);
    const ready = valid();
    const rows = ready.flatMap(item => item.report.rows);
    const byDay = new Map();
    for (const row of rows) byDay.set(row.date, (byDay.get(row.date) || 0) + row.paidOrders);
    const values = adSelected() ? adDaily(snapshot[metric], dates) : dates.map(day =>
      ready.some(item => day <= item.end) ? (byDay.get(day) || 0) : null);
    chart(el('home-trend'), dates, values, adSelected());
    const chartLabel = {orders:'店铺付款订单',gmv:'GMV Max 花费',standard:'常规广告花费'}[metric];
    el('home-trend').setAttribute('aria-label', chartLabel + '每日趋势');
    text(el('home-trend-note'), adSelected() ? '广告报表日期 · USD · 缺失日期断开显示'
      : '按各站当地订单创建日汇总 · 仅含已读取站点，盘中数据可能变化');
    const table = document.createElement('table');
    table.className = 'table';
    const head = table.createTHead().insertRow();
    for (const [index,label] of ['日期', chartLabel].entries()) {
      const col = document.createElement('th'); col.scope = 'col'; text(col, label); head.append(col);
      if (index) col.className = 'num';
    }
    const body = table.createTBody();
    dates.forEach((day, i) => {
      const row = body.insertRow();
      text(row.insertCell(), day);
      const cell = row.insertCell();
      cell.className = 'num';
      text(cell, values[i] == null ? '—' : adSelected() ? currency(values[i], 'USD') : count.format(values[i]));
    });
    el('home-trend-data').replaceChildren(table);
  }

  function render() {
    if (!current) return;
    const {start,end,snapshot} = current;
    const ready = valid();
    const sums = totals(ready.flatMap(item => item.report.rows));
    const amounts = [...sums.amounts].sort(([a],[b]) => a.localeCompare(b));
    const spend = key => {
      const found = snapshot[key].filter(row => row.date >= start && row.date <= end && Number.isFinite(row.spend));
      return found.length ? currency(found.reduce((sum,row) => sum + row.spend, 0), 'USD') : '—';
    };
    const coverage = results.length ? ready.length + ' / ' + results.length + ' 家店铺已读取' : '正在检查店铺';
    flashText(el('home-paid'), ready.length ? count.format(sums.paid) : '—');
    const amount = el('home-amount');
    amount.classList.toggle('multicurrency', amounts.length>1);
    const amountKey = amounts.map(([code,cents]) => code + ':' + cents).join('|');
    amount.replaceChildren(...amounts.map(([code,cents]) => {
      const value = document.createElement('span');
      text(value,currency(cents/100,code));
      return value;
    }));
    if (!amounts.length) text(amount, '—');
    else if (amount.dataset.key !== amountKey && !reducedMotion()) {
      amount.classList.remove('value-updated');
      void amount.offsetWidth;
      amount.classList.add('value-updated');
    }
    amount.dataset.key = amountKey;
    flashText(el('home-gmv'), spend('gmv'));
    flashText(el('home-standard'), spend('standard'));
    text(el('home-order-caption'), coverage);
    text(el('home-amount-caption'), sums.missing ? sums.missing + ' 笔缺少金额或币种' : '按原币种展示 · 未扣退款');
    text(el('home-shop-health'), coverage);
    const waiting = results.filter(item => item.state === 'loading').length;
    const failed = results.filter(item => item.state === 'error').length;
    const analytics = (markets || []).filter(item => item.analyticsAuthorized === true).length;
    text(el('home-shop-note'), failed ? failed + ' 家店铺读取失败' : waiting ? waiting + ' 家店铺正在读取' : '以店铺表的实际日期为准');
    const comparableEnd = ready.length ? [end, ...ready.map(item =>
      new Date(Date.parse(item.market.today)-dayMs).toISOString().slice(0,10))].sort()[0] : '';
    const comparablePrevious = comparableEnd ? new Date(Date.parse(comparableEnd)-dayMs).toISOString().slice(0,10) : '';
    const paidOn = day => ready.flatMap(item => item.report.rows).reduce((sum,row) => sum + (row.date === day ? row.paidOrders : 0), 0);
    if (ready.length && !waiting && comparablePrevious >= start) {
      const previous = paidOn(comparablePrevious);
      const next = paidOn(comparableEnd);
      const change = next - previous;
      text(el('home-change'), comparableEnd.slice(5) + ' 付款订单 ' + count.format(next) + ' 单');
      text(el('home-change-note'), '较前一日 ' + (change > 0 ? '+' : '') + count.format(change) + ' 单 · ' + ready.length + ' 站');
    } else {
      text(el('home-change'), '付款订单日变化');
      text(el('home-change-note'), '需要两个已结束且有覆盖的日期');
    }
    text(el('home-analytics'), markets?.length ? analytics + ' / ' + markets.length + ' 家店铺已获流量权限' : '正在检查权限');
    el('home-analytics').parentElement.dataset.tone = markets?.length && analytics < markets.length ? 'warn' : 'ready';
    const days = snapshot.days || [];
    text(el('home-ad-health'), snapshot.asOf ? '广告快照已加载' : '广告快照不可用');
    text(el('home-ad-note'), snapshot.asOf && days.length
      ? days[0] + ' 至 ' + days.at(-1) + ' · 北京时间 ' + formatTime.format(new Date(snapshot.asOf))
      : '暂无广告数据日期');
    const gapsBox = el('home-coverage-gaps');
    const gapsList = el('home-coverage-gaps-list');
    const gapsSummary = el('home-coverage-gaps-summary');
    if (gapsBox && gapsList) {
      const gapNotes = [];
      for (const item of results) {
        if (item.state === 'error') gapNotes.push(item.market.name + '：读取失败（' + (item.error || '请稍后重试') + '）');
        else if (item.state === 'pending') gapNotes.push(item.market.name + '：店铺待授权');
        else if (item.state === 'outside') gapNotes.push(item.market.name + '：所选区间超出当地可用日期');
        else if (item.state === 'ready' && item.end < end) gapNotes.push(item.market.name + '：当地时间覆盖至 ' + item.end + '（晚于所选结束日的前段未满）');
      }
      gapsBox.hidden = !gapNotes.length;
      if (gapNotes.length) {
        if (gapsSummary) text(gapsSummary, gapNotes.length + ' 项覆盖提醒，展开查看日期与站点');
        gapsList.replaceChildren(...gapNotes.map(note => { const li = document.createElement('li'); text(li, note); return li; }));
      }
    }
    const marketRows = document.createDocumentFragment();
    if (!results.length) {
      const tr = document.createElement('tr');
      const td = tr.insertCell(); td.colSpan = 7;
      text(td, current.error || '正在读取店铺状态…'); marketRows.append(tr);
    }
    for (const item of results) {
      const row = document.createElement('tr');
      const name = row.insertCell();
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'link';
      text(button, item.market.name);
      button.onclick = () => openShop(item.market.code);
      name.append(button);
      const state = row.insertCell();
      state.className = 'market-state';
      state.dataset.tone = {ready:'ready',error:'error',pending:'warn'}[item.state] || 'neutral';
      const t = item.report ? totals(item.report.rows) : null;
      const label = {ready:t?.orders ? '已读取' : '零订单',loading:'读取中',error:'读取失败',pending:'待授权',outside:'无可查日期'}[item.state];
      text(state, label);
      if (item.error) state.title = item.error;
      const values = [
        t && count.format(t.orders), t && count.format(t.paid), t && count.format(t.canceled),
        t && ([...t.amounts].map(([code,cents]) => currency(cents / 100,code)).join(' / ') || '—'),
        t && (start + ' 至 ' + item.end + (item.report.localDays ? ' · 本地 ' + item.report.localDays + ' 天' : '')),
      ];
      for (const value of values) {
        const cell = row.insertCell(); cell.className = 'num'; text(cell, value ?? '—');
      }
      marketRows.append(row);
    }
    el('home-markets').replaceChildren(marketRows);
    renderTrend();
  }

  function show({ start, end, snapshot, refresh = false }) {
    current = {start,end,snapshot};
    const key = [start,end,filter.value].join(':');
    if (!refresh && requestKey === key) { render(); return; }
    requestKey = key;
    controller?.abort();
    controller = new AbortController();
    const {signal} = controller;
    results = [];
    render();
    void (async () => {
      try {
        const status = await get('status',signal);
        if (signal.aborted) return;
        markets = status.markets;
        const selected = filter.value;
        filter.replaceChildren(new Option('全部店铺',''), ...markets.map(market => new Option(market.name,market.code)));
        filter.value = selected;
        filter.disabled = false;
        results = markets.filter(market => !selected || market.code === selected).map(market => {
          const last = end < market.today ? end : market.today;
          return {market,end:last,state:!market.authorized ? 'pending' : start > last ? 'outside' : 'loading'};
        });
        render();
        await Promise.all(results.filter(item => item.state === 'loading').map(async item => {
          try {
            item.report = await get('summary?' + new URLSearchParams({market:item.market.code,start,end:item.end}),signal);
            item.state = 'ready';
          } catch (error) {
            item.state = 'error'; item.error = error.message;
          }
          if (!signal.aborted) render();
        }));
      } catch (error) {
        if (signal.aborted) return;
        current.error = error.message;
        requestKey = undefined;
        render();
      }
    })();
  }

  filter.onchange = () => show(current);
  el('home-ad-open').onclick = openAds;
  el('home-trend-controls').addEventListener('click', event => {
    const button = event.target.closest('[data-home-metric]');
    if (!button) return;
    metric = button.dataset.homeMetric;
    for (const tab of el('home-trend-controls').querySelectorAll('button')) {
      tab.setAttribute('aria-pressed', String(tab === button));
    }
    renderTrend();
  });
  let homeResizeRaf = 0;
  new ResizeObserver(() => {
    if (homeResizeRaf || !el('home-trend').clientWidth) return;
    homeResizeRaf = requestAnimationFrame(() => { homeResizeRaf = 0; renderTrend(); });
  }).observe(el('home-trend'));
  function exportMarkets() {
    if (!results.length) return false;
    const rows = [['站点','开始日期','结束日期','状态','订单','付款订单','取消订单','币种','付款金额']];
    for (const item of results) {
      if (!item.report) {
        rows.push([item.market.name,current.start,item.end,{loading:'读取中',error:'读取失败',pending:'待授权',outside:'无可查日期'}[item.state]]);
        continue;
      }
      const t = totals(item.report.rows);
      const amounts = t.amounts.size ? [...t.amounts] : [['',null]];
      for (const [index,[code,cents]] of amounts.entries()) {
        rows.push([item.market.name,current.start,item.end,t.orders?'已读取':'零订单',
          ...(index ? ['', '', ''] : [t.orders,t.paid,t.canceled]), code, cents == null ? '' : (cents/100).toFixed(2)]);
      }
    }
    downloadCsv('SUNLU-站点对比-' + current.start + '-' + current.end, rows);
    return true;
  }
  return { show, exportMarkets };
}

const dayOffset = (day, offset) => new Date(Date.parse(day) + offset * dayMs).toISOString().slice(0, 10);
const shanghaiDay = new Intl.DateTimeFormat('en-CA', {timeZone:'Asia/Shanghai', year:'numeric', month:'2-digit', day:'2-digit'});
const percent = new Intl.NumberFormat('zh-CN', { style:'percent', maximumFractionDigits:1 });
const signedPercent = new Intl.NumberFormat('zh-CN', { style:'percent', maximumFractionDigits:1, signDisplay:'exceptZero' });
const change = (current, previous) => previous > 0 ? signedPercent.format((current - previous) / previous) : current > 0 ? '上期为 0' : '—';
const cancellation = summary => summary?.orders ? summary.canceled / summary.orders : null;
const amountText = summary => [...(summary?.amounts || [])].sort(([a],[b]) => a.localeCompare(b))
  .map(([code,cents]) => currency(cents / 100, code)).join(' / ') || '—';
const valueText = (value, format) => value == null ? '—' : format(value);
const usd = value => currency(value, 'USD');

function comparisonPeriod(start, end, lastComplete) {
  const last = end < lastComplete ? end : lastComplete;
  if (last < start) return null;
  const dates = daysIn(start, last);
  const previousEnd = dayOffset(start, -1);
  const previousStart = dayOffset(start, -dates.length);
  return { start, end:last, previousStart, previousEnd, dates, previousDates:daysIn(previousStart, previousEnd) };
}

const periodText = period => period
  ? '本期 ' + period.start + ' 至 ' + period.end + ' · 上期 ' + period.previousStart + ' 至 ' + period.previousEnd
  : '所选区间暂无已结束的日期';

function adComparison({ snapshot, account, family, start, end }) {
  const gmv = family === 'gmv';
  const [outcome, denominator] = gmv ? ['orders', 'spend'] : ['clicks', 'impressions'];
  const numerator = gmv ? 'revenue' : 'clicks';
  const keys = [...new Set(['spend', outcome, denominator, numerator])];
  const zero = () => Object.fromEntries(keys.map(key => [key,0]));
  const period = comparisonPeriod(start, end, dayOffset(shanghaiDay.format(new Date(snapshot.asOf)), -1));
  const selected = snapshot.accounts.filter(([id]) => !account || id === account);
  const rows = new Map(snapshot[family].map(row => [row.account + ':' + row.date, row]));
  const current = zero(), previous = zero();
  let pairs = 0;
  const accountRows = selected.map(([id, name]) => {
    const now = zero(), before = zero();
    let days = 0;
    period?.dates.forEach((date, index) => {
      const left = rows.get(id + ':' + date);
      const right = rows.get(id + ':' + period.previousDates[index]);
      if (!keys.every(key => Number.isFinite(left?.[key]) && Number.isFinite(right?.[key]))) return;
      days++;
      for (const key of keys) { now[key] += left[key]; before[key] += right[key]; }
    });
    pairs += days;
    for (const key of keys) { current[key] += now[key]; previous[key] += before[key]; }
    return {id,name,days,current:now,previous:before};
  }).sort((a,b) => b.current.spend - a.current.spend);
  return {
    period, accountRows, totalPairs: selected.length * (period?.dates.length || 0), pairs, current, previous,
    outcome, outcomeLabel:gmv ? '归因订单' : '广告点击', efficiencyLabel:gmv ? 'GMV Max ROI' : '广告 CTR',
    efficiency: values => values[denominator] > 0 ? values[numerator] / values[denominator] : null,
    efficiencyText: value => gmv ? value.toFixed(2) + '×' : percent.format(value),
  };
}

function fillRows(body, rows, columnCount, emptyLabel) {
  body.replaceChildren();
  if (!rows.length) {
    const cell = body.insertRow().insertCell();
    cell.colSpan = columnCount;
    text(cell, emptyLabel);
  }
  const columnLabels = Array.from(body.parentElement.tHead.rows[0].cells);
  for (const values of rows) {
    const row = body.insertRow();
    for (const [index,value] of values.entries()) {
      const cell = row.insertCell();
      if (columnLabels[index]?.classList.contains('num')) cell.className = 'num';
      if (value instanceof Node) cell.append(value);
      else text(cell, value);
    }
  }
}

export function createAnalysis({ openShop, openAccount }) {
  const el = id => document.getElementById('analysis-' + id);
  const filter = el('market');
  let current, requestKey, controller, period, results = [], loading = false, problem = '';
  let selectedMarket = '';
  let series = {dates:[], past:[], now:[], before:[]};
  let exportParts = [];
  const action = (name, onClick) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'link';
    text(button, name);
    button.onclick = onClick;
    return button;
  };

  function drawTrend() { chart(el('trend'), series.dates, series.now, false, series.before, series.past); }

  function renderShop() {
    const comparable = results.filter(item => item.now && item.before);
    const nowRows = comparable.flatMap(item => item.now.rows);
    const beforeRows = comparable.flatMap(item => item.before.rows);
    const now = totals(nowRows), before = totals(beforeRows);
    const rate = cancellation(now), oldRate = cancellation(before);
    flashText(el('paid'), comparable.length ? count.format(now.paid) : '—');
    text(el('paid-note'), comparable.length ? '较上期 ' + change(now.paid,before.paid) + ' · ' + comparable.length + ' 站' : '等待两期都有订单报表的站点');
    flashText(el('cancel'), valueText(rate,percent.format));
    text(el('cancel-note'), oldRate == null ? '取消订单 ÷ 订单总量' : '上期 ' + percent.format(oldRate));
    const coverage = comparable.length + ' / ' + results.length + ' 站可对比';
    text(el('shop-period'), problem || (loading && !results.length ? '正在检查店铺状态…'
      : periodText(period) + (results.length ? ' · ' + coverage : '') + (loading ? ' · 正在读取' : '') + ' · 按站点当地订单创建日'));

    function paidSeries(rows, dates) {
      const byDate = new Map();
      for (const row of rows) byDate.set(row.date,(byDate.get(row.date) || 0) + row.paidOrders);
      return dates.map(day => comparable.length ? byDate.get(day) || 0 : null);
    }
    const dates = period?.dates || [], past = period?.previousDates || [];
    series = {dates,past,now:paidSeries(nowRows,dates),before:paidSeries(beforeRows,past)};
    drawTrend();
    const table = document.createElement('table');
    table.className = 'table';
    const heading = table.createTHead().insertRow();
    for (const [index,label] of ['本期日期','付款订单','上期对应日期','付款订单'].entries()) {
      const cell = document.createElement('th'); cell.scope = 'col'; text(cell,label); heading.append(cell);
      if (index%2) cell.className = 'num';
    }
    fillRows(table.createTBody(), dates.map((day,i) => [day,valueText(series.now[i],count.format),past[i],valueText(series.before[i],count.format)]),4,'暂无可对比日期');
    el('trend-data').replaceChildren(table);

    const alerts = [];
    const shopRows = results.map(item => {
      const here = item.now && totals(item.now.rows);
      const prior = item.before && totals(item.before.rows);
      const cancel = cancellation(here);
      const name = item.market.name;
      const comparison = here && prior ? change(here.paid,prior.paid) : '—';
      if (here && prior && prior.paid - here.paid >= 5 && here.paid / prior.paid <= .7) alerts.push(name + '付款订单较上期 ' + comparison + '（' + prior.paid + ' → ' + here.paid + ' 单）');
      if (here?.orders >= 20 && cancel >= .1) alerts.push(name + '取消率 ' + percent.format(cancel) + '（' + here.canceled + ' / ' + here.orders + ' 单）');
      let status = item.state;
      if (here && prior) status = '两期齐全';
      else if (item.error) status = here ? '上期读取失败' : prior ? '本期读取失败' : '读取失败';
      return [name,valueText(here?.paid,count.format),valueText(prior?.paid,count.format),comparison,amountText(here),amountText(prior),valueText(cancel,percent.format),status];
    });
    const messages = alerts.length ? alerts : [loading ? '正在读取站点数据' : comparable.length ? '可比站点未触发提醒' : '目前缺少可比站点数据'];
    el('alerts').replaceChildren(...messages.map(message => {
      const item = document.createElement('li');
      if (alerts.length) item.dataset.tone = 'warn';
      text(item,message);
      return item;
    }));
    fillRows(el('sites'),shopRows.map(([name,...cells],i) => [action(name, () => openShop(results[i].market.code)),...cells]),8,problem || (loading ? '正在读取站点…' : '暂无站点'));
    return shopRows;
  }

  function render() {
    const shopRows = renderShop();
    const ad = adComparison(current);
    const { pairs, totalPairs, current:now, previous:before, outcomeLabel, efficiencyLabel, efficiency, efficiencyText } = ad;
    flashText(el('spend'), pairs ? usd(now.spend) : '—');
    text(el('spend-note'), pairs ? '较上期 ' + change(now.spend,before.spend) + ' · USD' : '暂无可配对花费');
    text(el('efficiency-label'),efficiencyLabel);
    flashText(el('efficiency'),pairs ? valueText(efficiency(now),efficiencyText) : '—');
    text(el('efficiency-note'),pairs ? '上期 ' + valueText(efficiency(before),efficiencyText) : '暂无可配对记录');
    text(el('ad-outcome'),'本期' + outcomeLabel);
    text(el('ad-efficiency'),'本期' + efficiencyLabel);
    text(el('ad-period'),periodText(ad.period) + (totalPairs ? ' · ' + pairs + ' / ' + totalPairs + ' 个账户日可比' : '') + ' · USD');
    const adRows = ad.accountRows.map(({name,days,current:row,previous},i) => [
      name,days + ' / ' + (ad.period?.dates.length || 0),days ? usd(row.spend) : '—',days ? usd(previous.spend) : '—',
      days ? change(row.spend,previous.spend) : '—',days ? count.format(row[ad.outcome]) : '—',days ? valueText(efficiency(row),efficiencyText) : '—',
    ]);
    fillRows(el('accounts'),adRows.map(([name,...cells],i)=>[action(name,()=>openAccount(ad.accountRows[i].id)),...cells]),7,'暂无广告账户');
    const dates = p => p ? [p.start,p.end,p.previousStart,p.previousEnd] : ['','','',''];
    exportParts = [
      { label:'站点', period:dates(period), header:['站点','本期付款订单','上期付款订单','付款订单变化','本期付款金额','上期付款金额','本期取消率','数据状态'], rows:shopRows },
      { label:current.family === 'gmv' ? 'GMV Max' : '常规广告', period:dates(ad.period), header:['广告账户','配对天数','本期花费','上期花费','花费变化','本期'+outcomeLabel,'本期'+efficiencyLabel], rows:adRows },
    ];
  }

  function show({refresh, ...context}) {
    current = context;
    const {start,end} = current;
    const key = [start,end,selectedMarket].join(':');
    if (!refresh && key === requestKey) { render(); return; }
    requestKey = key;
    controller?.abort();
    controller = new AbortController();
    const {signal} = controller;
    period = null;
    results = [];
    problem = '';
    loading = Date.parse(end) - Date.parse(start) < 92 * dayMs;
    if (!loading) problem = '店铺分析最多查询 92 天，请缩短日期区间。';
    render();
    if (!loading) return;
    void (async () => {
      try {
        const {markets} = await get('status',signal);
        if (signal.aborted) return;
        filter.replaceChildren(new Option('全部站点',''), ...markets.map(market => new Option(market.name,market.code)));
        if (!markets.some(market => market.code === selectedMarket)) selectedMarket = '';
        filter.value = selectedMarket;
        filter.disabled = false;
        requestKey = [start,end,selectedMarket].join(':');
        const selected = markets.filter(market => !selectedMarket || market.code === selectedMarket);
        const today = selected.filter(market => market.authorized).map(market => market.today).sort()[0];
        period = today ? comparisonPeriod(start,end,dayOffset(today,-1)) : null;
        results = selected.map(market => ({ market, state:!market.authorized ? '待授权' : period ? '读取中' : '无已结束日期' }));
        const range = period;
        const report = (market, first, last) => get('summary?' + new URLSearchParams({market,start:first,end:last}),signal);
        if (range) await Promise.all(results.filter(item => item.market.authorized).map(async item => {
          const [left,right] = await Promise.allSettled([report(item.market.code,range.start,range.end),report(item.market.code,range.previousStart,range.previousEnd)]);
          if (signal.aborted) return;
          item.now = left.value;
          item.before = right.value;
          item.error = left.status === 'rejected' || right.status === 'rejected';
          render();
        }));
      } catch (error) {
        if (!signal.aborted) { problem = error.message; requestKey = undefined; }
      } finally {
        if (!signal.aborted) { loading = false; render(); }
      }
    })();
  }
  filter.onchange = () => { selectedMarket = filter.value; show(current); };
  let analysisResizeRaf = 0;
  new ResizeObserver(() => {
    if (analysisResizeRaf || !el('trend').clientWidth) return;
    analysisResizeRaf = requestAnimationFrame(() => { analysisResizeRaf = 0; drawTrend(); });
  }).observe(el('trend'));

  return {
    show,
    selectMarket: code => { selectedMarket = code; },
    market: () => selectedMarket,
    exportReport() {
      if (loading || !exportParts.some(part => part.rows.length)) return false;
      downloadCsv('SUNLU-运营分析-' + current.start + '-' + current.end, exportParts.flatMap(part => [
        [part.label,'本期开始',part.period[0],'本期结束',part.period[1],'上期开始',part.period[2],'上期结束',part.period[3]],
        part.header, ...part.rows, [],
      ]));
      return true;
    },
  };
}
