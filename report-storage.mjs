import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const dayMs = 86_400_000;
export const shiftReportDay = (date, offset) => new Date(Date.parse(date) + offset * dayMs).toISOString().slice(0, 10);
const queues = new Map();
let db;

function database() {
  if (db) return db;
  const directory = join(process.env.LOCALAPPDATA || homedir(), 'SUNLU-TikTok-Dashboard');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  db = new DatabaseSync(join(directory, 'reports.sqlite'), { timeout: 5000 });
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS report_cache (
      namespace TEXT NOT NULL,
      period TEXT NOT NULL,
      payload TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (namespace, period)
    ) WITHOUT ROWID;
  `);
  return db;
}

export function readStoredReport(namespace, period) {
  const row = database().prepare('SELECT payload FROM report_cache WHERE namespace = ? AND period = ?').get(namespace, period);
  return row && JSON.parse(row.payload);
}

export function readStoredDailyRange(prefix, first, last) {
  return database().prepare(
    'SELECT namespace, period, payload FROM report_cache WHERE namespace GLOB ? AND period BETWEEN ? AND ? ORDER BY namespace, period',
  ).all(prefix + '*', first, last).map(record => ({
    namespace:record.namespace, date:record.period, rows:JSON.parse(record.payload),
  }));
}

export function readOrderProductTitles() {
  return database().prepare(`
    SELECT json_extract(product.value, '$.id') AS id,
           json_extract(product.value, '$.name') AS title,
           report.namespace AS namespace
    FROM report_cache report, json_each(report.payload, '$.catalogs') shop,
         json_each(shop.value, '$.products') product
    WHERE report.namespace GLOB 'orders:v1:*'
      AND json_extract(product.value, '$.name') <> json_extract(product.value, '$.id')
    ORDER BY report.period DESC, report.updated_at DESC
  `).all();
}

function storeReports(namespace, entries) {
  if (!entries.length) return;
  const storage = database();
  const put = storage.prepare(`INSERT INTO report_cache VALUES (?, ?, ?, ?)
    ON CONFLICT(namespace, period) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at`);
  const now = new Date().toISOString();
  storage.exec('BEGIN');
  try {
    for (const [period, payload] of entries) put.run(namespace, period, JSON.stringify(payload), now);
    storage.exec('COMMIT');
  } catch (error) {
    storage.exec('ROLLBACK');
    throw error;
  }
}

export function storeReport(namespace, period, payload) {
  storeReports(namespace, [[period, payload]]);
}

export async function readDailyReports({ namespace, first, last, today, load, split }) {
  const prior = queues.get(namespace) || Promise.resolve();
  const work = prior.catch(() => {}).then(async () => {
    const cached = database().prepare(
      'SELECT period, payload FROM report_cache WHERE namespace = ? AND period BETWEEN ? AND ? AND period < ?',
    ).all(namespace, first, last, today);
    const days = new Map(cached.map(row => [row.period, JSON.parse(row.payload)]));
    const localDays = days.size;
    for (let start = first; start <= last;) {
      if (days.has(start)) {
        start = shiftReportDay(start, 1);
        continue;
      }
      let end = start;
      for (let next = shiftReportDay(end, 1); next <= last && !days.has(next); next = shiftReportDay(next, 1)) end = next;
      const data = await load(start, end);
      const entries = [];
      for (let day = start; day <= end; day = shiftReportDay(day, 1)) {
        const result = split(data, day);
        days.set(day, result);
        if (day < today) entries.push([day, result]);
      }
      storeReports(namespace, entries);
      start = shiftReportDay(end, 1);
    }
    return { days: [...days].sort(([a], [b]) => a.localeCompare(b)).map(([, report]) => report), localDays };
  });
  queues.set(namespace, work);
  try {
    return await work;
  } finally {
    if (queues.get(namespace) === work) queues.delete(namespace);
  }
}
