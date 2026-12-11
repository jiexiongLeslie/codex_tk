const decoder = new TextDecoder();
const maxXmlSize = 16_000_000;
const rangedFields = ['0-30 Days','31-60 Days','61-90 Days','91-120 Days','121-180 Days','181-270 Days','271-365 Days','over 365 Days']
  .map(range => 'Inventory Aged ' + range);

function zipEntries(buffer) {
  const data = new DataView(buffer);
  const uint16 = offset => data.getUint16(offset,true);
  const uint32 = offset => data.getUint32(offset,true);
  let end = data.byteLength - 22;
  const first = Math.max(0,end-65535);
  while (end >= first && (uint32(end) !== 0x06054b50 || end+22+uint16(end+20) !== data.byteLength)) end--;
  if (end < first || uint16(end+4) || uint16(end+6)) throw new Error('无法读取 XLSX 文件，请使用未加密的原始导出表。');
  const entries = new Map();
  const count = uint16(end+10), directory = uint32(end+16), directoryEnd = directory+uint32(end+12);
  if (count > 5000 || directoryEnd > end) throw new Error('XLSX 文件目录不完整。');
  let cursor = directory;
  for (let index = 0; index < count; index++) {
    if (cursor+46 > directoryEnd || uint32(cursor) !== 0x02014b50) throw new Error('XLSX 文件目录损坏。');
    const nameLength = uint16(cursor+28);
    const next = cursor+46+nameLength+uint16(cursor+30)+uint16(cursor+32);
    if (next > directoryEnd) throw new Error('XLSX 文件目录损坏。');
    const name = decoder.decode(new Uint8Array(buffer,cursor+46,nameLength));
    if (entries.has(name)) throw new Error('XLSX 文件包含重复的内部路径。');
    entries.set(name,{flags:uint16(cursor+8),method:uint16(cursor+10),size:uint32(cursor+24),
      compressed:uint32(cursor+20),offset:uint32(cursor+42)});
    cursor = next;
  }
  return async name => {
    const entry = entries.get(name);
    if (!entry) return null;
    const {flags,method,size,compressed,offset} = entry;
    if ((flags & 1) || ![0,8].includes(method) || size > maxXmlSize || offset+30 > directory || uint32(offset) !== 0x04034b50) {
      throw new Error('XLSX 工作表加密、损坏或解压后过大。');
    }
    const start = offset+30+uint16(offset+26)+uint16(offset+28);
    if (start+compressed > directory) throw new Error('XLSX 工作表不完整。');
    const bytes = new Uint8Array(buffer,start,compressed);
    if (method === 0) {
      if (size !== compressed) throw new Error('XLSX 工作表长度不一致。');
      return decoder.decode(bytes);
    }
    const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
    const output = new Uint8Array(size);
    let length = 0;
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      if (length+value.length > size) {
        await reader.cancel();
        throw new Error('XLSX 工作表长度不一致。');
      }
      output.set(value,length);
      length += value.length;
    }
    if (length !== size) throw new Error('XLSX 工作表长度不一致。');
    return decoder.decode(output);
  };
}

function xml(source) {
  if (!source || /<!DOCTYPE|<!ENTITY/i.test(source)) throw new Error('XLSX 缺少工作表或包含不支持的 XML。');
  const doc = new DOMParser().parseFromString(source,'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('XLSX 工作表 XML 无法读取。');
  return doc;
}

const elements = (node, name) => Array.from(node.getElementsByTagNameNS('*',name));
const joinedText = node => elements(node,'t').map(text => text.textContent).join('');
const normalize = text => text.trim().replace(/[–—]/g,'-').replace(/\s+/g,' ').toLowerCase();

export async function readFbtWorkbook(file, selectedDate) {
  const date = /(?:^|\D)(\d{4}-\d{2}-\d{2})T(?=\d{2}[_:])/i.exec(file.name)?.[1] || selectedDate;
  const time = Date.parse(date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !Number.isFinite(time) || new Date(time).toISOString().slice(0,10) !== date) {
    throw new Error('未能从文件名识别报表日期，请先选择报表日期，再导入。');
  }

  const entry = zipEntries(await file.arrayBuffer());
  const workbook = xml(await entry('xl/workbook.xml'));
  const relationships = xml(await entry('xl/_rels/workbook.xml.rels'));
  const sheets = elements(workbook,'sheet');
  const matching = sheets.find(sheet => /inventory\s+health/i.test(sheet.getAttribute('name') || ''));
  const sheet = matching || (sheets.length === 1 ? sheets[0] : null);
  const id = sheet && Array.from(sheet.attributes).find(attribute => attribute.localName === 'id')?.value;
  const relationship = elements(relationships,'Relationship').find(item => item.getAttribute('Id') === id);
  const target = relationship?.getAttribute('Target');
  const path = target?.startsWith('/') ? target.slice(1) : 'xl/'+target;
  if (!/^xl\/worksheets\/[A-Za-z0-9_-]+\.xml$/i.test(path)) throw new Error('没有找到 FBT Inventory Health 工作表。');

  const sharedSource = await entry('xl/sharedStrings.xml');
  const shared = sharedSource ? elements(xml(sharedSource),'si').map(joinedText) : [];
  const sheetRows = elements(xml(await entry(path)),'row');
  const cellValues = row => new Map(elements(row,'c').map(cell => {
    const type = cell.getAttribute('t');
    const value = elements(cell,'v')[0]?.textContent || '';
    const text = type === 's' ? shared[Number(value)] || '' : type === 'inlineStr' ? joinedText(cell) : value;
    return [cell.getAttribute('r')?.match(/^[A-Z]+/)?.[0],text];
  }));
  const first = sheetRows.findIndex(row => [...cellValues(row).values()].some(value => normalize(value)==='goods id'));
  if (first < 0) throw new Error('表格缺少 FBT Goods ID 列。');
  const columns = new Map([...cellValues(sheetRows[first])].map(([key,value])=>[normalize(value),key]));
  const goodsId = columns.get('goods id');
  const ageColumns = rangedFields.map(field => columns.get(normalize(field)));
  if (ageColumns.some(column => !column)) throw new Error('表格缺少完整的 FBT 库龄区间列。');

  const rows = [], seen = new Set();
  for (const row of sheetRows.slice(first+1)) {
    const cells = cellValues(row);
    const id = cells.get(goodsId)?.trim();
    const values = ageColumns.map(column => cells.get(column)?.trim() || '');
    if (!id && values.every(value => !value)) continue;
    if (!/^\d{5,30}$/.test(id || '') || values.some(value => !/^\d{1,9}$/.test(value))) {
      throw new Error('第 '+row.getAttribute('r')+' 行的货品 ID 或库龄数量无效。');
    }
    if (seen.has(id)) throw new Error('报表中存在重复的 FBT 货品 ID。');
    seen.add(id);
    const aging = values.map(Number);
    const over90 = cells.get(columns.get('inventory aged over 90 days'))?.trim();
    if (over90 && Number(over90) !== aging.slice(3).reduce((sum,value)=>sum+value,0)) {
      throw new Error('第 '+row.getAttribute('r')+' 行的 90 天以上合计与分档数量不一致。');
    }
    rows.push({id,name:cells.get(columns.get('goods name')) || '',reference:cells.get(columns.get('goods reference code')) || '',
      productName:cells.get(columns.get('product name')) || '',age:[...aging.slice(0,4),aging.slice(4).reduce((a,b)=>a+b,0)]});
  }
  if (!rows.length || rows.length > 15000) throw new Error('报表应包含 1 至 15,000 行 FBT 货品。');
  return {date,rows};
}
