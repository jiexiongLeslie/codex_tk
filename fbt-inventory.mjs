const fields = ['统计日期','FBT 货品 ID','仓点','产品类别'];
const ageCeilings = [30,60,90,120,Infinity];
const ageHeaders = ['0–30 天','31–60 天','61–90 天','91–120 天','121 天以上'];
const headers = [...fields,...ageHeaders];
const detailHeaders = [...fields,'库龄天数','在库数量'];
const legacyKey = 'sunlu-fbt-us-hk-aging-v1';
const storageKey = 'sunlu-fbt-us-hk-aging-v2';
const unclassified = '未分类';
const count = new Intl.NumberFormat('zh-CN');

function productCategory({name, reference}) {
  const text = name + ' ' + reference;
  if (/光敏|树脂|\bresin\b|(?:^|-)RESIN(?:-|$)/i.test(text)) return '光敏树脂';
  if (/烘干|干燥箱|filadryer|filament dryer/i.test(text)) return '耗材烘干设备';
  if (/3D打印机|3d printer(?!\s+filament)/i.test(text)) return '3D 打印机';
  if (/喷嘴|热端|打印板|配件|\bnozzle\b/i.test(text)) return '配件';
  if (/PETG/i.test(text)) return 'PETG 耗材';
  if (/\bPLA\b/i.test(text)) return 'PLA 系列耗材';
  if (/\b(?:ABS|ASA|TPU|PVA|PA|PC|HIPS)\b|耗材|filament/i.test(text)) return '其他打印耗材';
  return unclassified;
}

function splitCsv(text) {
  const rows = [];
  let cells = [], value = '', quoted = false;
  const endRow = () => {
    cells.push(value);
    if (cells.some(cell => cell.trim())) rows.push(cells);
    cells = []; value = '';
  };
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === '"') {
      if (quoted && text[index + 1] === '"') { value += '"'; index++; }
      else if (quoted || !value) quoted = !quoted;
      else throw new Error('CSV 引号格式有误。');
    } else if (!quoted && char === ',') { cells.push(value); value = ''; }
    else if (!quoted && (char === '\n' || char === '\r')) {
      if (char === '\r' && text[index + 1] === '\n') index++;
      endRow();
    } else value += char;
  }
  if (quoted) throw new Error('CSV 引号未闭合。');
  endRow();
  return rows;
}

export function parseFbtAging(text) {
  const [heading, ...body] = splitCsv(text.replace(/^\uFEFF/, ''));
  const normalize = value => value.replace(/[–—至]/g, '-').replace(/\s/g, '').toLowerCase();
  const matches = columns => heading?.length === columns.length &&
    heading.every((value,index) => normalize(value) === normalize(columns[index]));
  const isDetail = matches(detailHeaders);
  if (!isDetail && !matches(headers)) {
    throw new Error('请使用新的分档模板或库龄天数模板。旧区间无法拆分成新的 30 天区间。');
  }
  if (!body.length || body.length > 15000) throw new Error('请导入 1 至 15,000 行有效明细。');
  const unique = new Set();
  const goods = new Map();
  const rows = [];
  let date;
  for (const [index, cells] of body.entries()) {
    const [day, id, warehouse, category, ...values] = cells.map(value => value.trim());
    const parsed = Date.parse(day);
    if (cells.length !== heading.length || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(parsed) ||
        new Date(parsed).toISOString().slice(0,10) !== day || !/^\d{5,30}$/.test(id) || warehouse.length > 100 || category.length > 80 ||
        values.some(value => !/^\d{1,9}$/.test(value))) {
      throw new Error('第 ' + (index + 2) + ' 行有无效的日期、货品 ID 或库存数量。');
    }
    date ??= day;
    if (date !== day) throw new Error('每份报表只能包含一个统计日期。');
    const location = warehouse.toLowerCase();
    const existing = goods.get(id);
    const [days, quantity] = values.map(Number);
    const key = JSON.stringify([id, location, isDetail ? days : null]);
    if (unique.has(key) || (existing && Boolean(location) === existing.hasCombined)) {
      throw new Error('货品 ' + id + ' 有重复明细，或混用了跨仓汇总与分仓数据。');
    }
    if (category && existing?.category && category !== existing.category) throw new Error('货品 ' + id + ' 的产品类别不一致。');
    unique.add(key);
    goods.set(id,{hasCombined:!location,category:category || existing?.category});
    const bucket = ageCeilings.findIndex(end => days <= end);
    const age = isDetail ? ageCeilings.map((_,index) => index === bucket ? quantity : 0) : values.map(Number);
    rows.push({id, age});
  }
  return {date, rows:rows.map(row => ({...row,category:goods.get(row.id).category || ''}))};
}

export function mountFbtInventory() {
  const el = suffix => document.getElementById('fbt-' + suffix);
  const selector = el('category');
  let live, aging;
  let ageError = '';
  let legacyAvailable = false;
  try {
    aging = JSON.parse(localStorage.getItem(storageKey)) || undefined;
    legacyAvailable = !aging && Boolean(localStorage.getItem(legacyKey));
  } catch { /* Use an empty report. */ }

  function row(label, cells) {
    const tr = document.createElement('tr');
    const th = document.createElement('th');
    th.scope = 'row'; th.textContent = label; tr.append(th);
    for (const value of cells) {
      const td = document.createElement('td');
      td.textContent = value == null ? '—' : count.format(value);
      tr.append(td);
    }
    return tr;
  }

  function render() {
    const mapped = new Map(aging?.rows.filter(item => item.category).map(item => [item.id,item.category]));
    const categories = new Map();
    function group(category) {
      if (!categories.has(category)) categories.set(category,{goods:new Set(), total:0, available:0, transit:0, age:null});
      return categories.get(category);
    }
    const byId = new Map();
    const goodsNames = new Map(aging?.rows.filter(item => item.name).map(item => [item.id,item.name]));
    for (const item of live?.rows || []) {
      const category = mapped.get(item.id) || byId.get(item.id) || productCategory(item);
      byId.set(item.id,category);
      if (item.name && !goodsNames.has(item.id)) goodsNames.set(item.id,item.name);
      const summary = group(category);
      summary.goods.add(item.id);
      summary.total += item.total; summary.available += item.available; summary.transit += item.transit;
    }
    const ageByGoods = new Map();
    for (const item of aging?.rows || []) {
      const category = item.category || byId.get(item.id) || unclassified;
      if (!ageByGoods.has(item.id)) ageByGoods.set(item.id,{category,age:ageHeaders.map(() => 0)});
      item.age.forEach((value,index) => { ageByGoods.get(item.id).age[index] += value; });
    }
    for (const {category,age} of ageByGoods.values()) {
      const summary = group(category);
      summary.age ??= ageHeaders.map(() => 0);
      age.forEach((value,index) => { summary.age[index] += value; });
    }
    const names = [...categories.keys()].sort((a,b) => a.localeCompare(b,'zh-CN'));
    const previous = selector.value;
    selector.replaceChildren(new Option('全部类别',''), ...names.map(category => new Option(category,category)));
    selector.value = categories.has(previous) ? previous : '';
    const selected = names.filter(category => !selector.value || category === selector.value);
    const sum = values => values.reduce((total,value) => total+value,0);
    const entries = selected.map(category => [category,categories.get(category)]);
    const ageRows = entries.map(([name,value]) => row(name,value.age ? [...value.age,sum(value.age)] : Array(6).fill(null)));
    el('age-rows').replaceChildren(...(ageRows.length ? ageRows : [row('全部类别',Array(6).fill(null))]));
    const withAge = entries.filter(([,value]) => value.age);
    const ageTotals = ageHeaders.map((_,index) => sum(withAge.map(([,value]) => value.age[index])));
    el('age-total').replaceChildren(row('合计',withAge.length ? [...ageTotals,sum(ageTotals)] : Array(6).fill(null)));
    el('age-status').textContent = ageError || (aging
      ? '库龄报表日期 ' + aging.date + '，覆盖 ' + count.format(ageByGoods.size) + ' 种 FBT 货品。未覆盖的类别显示为「—」。'
      : legacyAvailable ? '旧版库龄报表仍在本浏览器中。请导入原始库龄天数或新分档数据。' : '暂无库龄明细，导入 FBT 报表后自动分档。');
    const goodsAging = [...ageByGoods].filter(([,item]) => !selector.value || item.category === selector.value)
      .sort((a,b) => b[1].age.at(-1) - a[1].age.at(-1) || sum(b[1].age) - sum(a[1].age));
    el('goods-aging').hidden = !goodsAging.length;
    el('goods-age-rows').replaceChildren(...goodsAging.map(([id,item]) =>
      row([goodsNames.get(id),id,item.category].filter(Boolean).join(' · '),[...item.age,sum(item.age)])));
    el('stock-rows').replaceChildren(...entries.map(([name,item]) => row(name,item.goods.size
      ? [item.goods.size,item.total,item.available,item.transit] : Array(4).fill(null))));
    const metrics = el('metrics');
    metrics.hidden = !live;
    metrics.replaceChildren();
    if (live) for (const [key,label] of [['total','在库'],['available','可售'],['transit','在途']]) {
      const card = document.createElement('div'), number = document.createElement('strong');
      card.className = 'metric';
      const stock = entries.filter(([,value]) => value.goods.size);
      number.textContent = stock.length || !selector.value ? count.format(sum(stock.map(([,value]) => value[key]))) + ' 件' : '—';
      card.append(label,document.createElement('br'),number);
      metrics.append(card);
    }
  }

  async function load(refresh = false) {
    const button = el('refresh'), status = el('live-status');
    button.disabled = true;
    status.textContent = refresh ? '正在分页读取 FBT 库存…' : '正在读取最近一次库存快照…';
    try {
      const response = await fetch('/api/tiktok-shop/fbt-inventory' + (refresh ? '?refresh=1' : ''));
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || '无法读取 FBT 库存。');
      const states = {empty:'暂无库存快照，点击「同步库存」读取。',pending:'美国美学店尚未授权。','missing-scope':'美国美学店的授权未包含 FBT Info。'};
      if (data.state === 'ready') {
        live = data;
        const clock = new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',dateStyle:'medium',timeStyle:'medium'});
        status.textContent = '库存同步于 ' + clock.format(new Date(data.updatedAt)) + '（北京时间）。';
        render();
      } else status.textContent = states[data.state] || '暂无库存数据。';
    } catch (error) {
      status.textContent = error.message + (live ? ' 当前显示上次成功同步的库存。' : '');
    } finally { button.disabled = false; }
  }

  function downloadTemplate(columns, name) {
    const url = URL.createObjectURL(new Blob(['\uFEFF'+columns.join(',')+'\r\n'],{type:'text/csv;charset=utf-8'}));
    const link = document.createElement('a'); link.href = url; link.download = name; link.click();
    setTimeout(() => URL.revokeObjectURL(url),1000);
  }
  el('template').onclick = () => downloadTemplate(detailHeaders,'FBT-库龄天数模板.csv');
  el('bucket-template').onclick = () => downloadTemplate(headers,'FBT-库龄分档模板.csv');
  el('file').onchange = async event => {
    const input = event.target;
    const [file] = input.files;
    if (!file) return;
    const selectedDate = el('report-date').value;
    input.disabled = true;
    el('age-status').textContent = '正在读取库龄报表…';
    try {
      if (file.size > 5_000_000) throw new Error('报表文件不能超过 5 MB。');
      let next;
      if (/\.xlsx$/i.test(file.name)) {
        const {readFbtWorkbook} = await import('./fbt-xlsx.mjs');
        const workbook = await readFbtWorkbook(file,selectedDate);
        next = {date:workbook.date,rows:workbook.rows.map(item => {
          const primary = productCategory(item);
          const category = primary === unclassified && item.productName
            ? productCategory({name:item.productName,reference:item.reference}) : primary;
          return {id:item.id,name:item.name || item.productName,category,age:item.age};
        })};
      } else if (/\.csv$/i.test(file.name)) {
        next = parseFbtAging(await file.text());
      } else throw new Error('请选择 FBT 导出的 XLSX 或 UTF-8 CSV。');
      localStorage.setItem(storageKey,JSON.stringify(next));
      el('report-date').value = '';
      aging = next; ageError = '';
    } catch (error) { ageError = error.message; }
    finally { input.value = ''; input.disabled = false; }
    render();
  };
  selector.onchange = render;
  el('refresh').onclick = () => load(true);
  render();
  void load();
}
