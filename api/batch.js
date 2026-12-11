// api/batch.js
// Пакетне завантаження розкладів кількох поїздів за один запит.
// GET /api/batch?source=sw&ids=28320,28379,...        (swrailway через ScrapingBee, id = tid)
// GET /api/batch?source=poizdato&ids=slug1,slug2,...  (poizdato.net, id = slug)
// GET ...&refresh=1 — обхід кешу
//
// Кеш читається одним mget, відсутні поїзди завантажуються паралельно (обмежено),
// нові результати записуються в Redis одним pipeline.
// Відповідь: { source, results: {id: дані}, errors: {id: текст}, stats }

import { redis, CACHE_TTL, SOURCES, scrapeTimetable } from './_lib.js';

const MAX_IDS = 24;
const BUDGET_MS = 52000; // maxDuration у vercel.json = 60 с

function concurrency(source) {
  if (source === 'sw') {
    const n = parseInt(process.env.SW_CONCURRENCY, 10);
    return n > 0 ? Math.min(n, 10) : 4;
  }
  return 5;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET');
  res.setHeader('Cache-Control', 'no-store');

  const t0 = Date.now();
  const deadline = t0 + BUDGET_MS;

  const source = req.query.source;
  if (!SOURCES[source]) {
    return res.status(400).json({ error: 'Потрібен параметр source (sw або poizdato)' });
  }
  const cfg = SOURCES[source];

  const ids = [...new Set(String(req.query.ids || '').split(',').map(s => s.trim()).filter(Boolean))];
  if (!ids.length) return res.status(400).json({ error: 'Потрібен параметр ids' });
  if (ids.length > MAX_IDS) return res.status(400).json({ error: `Забагато id (максимум ${MAX_IDS})` });
  if (!ids.every(id => cfg.idRe.test(id))) return res.status(400).json({ error: 'Некоректний id' });

  const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
  const results = {};
  const errors = {};
  let hits = 0;

  // 1. Кеш одним запитом
  let todo = ids;
  if (!refresh) {
    try {
      const cached = await redis.mget(...ids.map(cfg.cacheKey));
      todo = [];
      ids.forEach((id, i) => {
        const c = cached && cached[i];
        if (c && c.stations && c.stations.length) { results[id] = c; hits++; }
        else todo.push(id);
      });
    } catch (e) {
      console.warn('Redis MGET помилка:', e.message);
      todo = ids;
    }
  }

  // 2. Решту — з джерела, з обмеженим паралелізмом
  const fresh = [];
  const queue = [...todo];
  async function worker() {
    while (queue.length) {
      const id = queue.shift();
      if (deadline - Date.now() < 3000) { errors[id] = 'Не вистачило часу, повторіть'; continue; }
      try {
        const data = await scrapeTimetable(source, id, { deadline });
        if (!data.stations || !data.stations.length) {
          errors[id] = 'Порожній розклад (сторінку не вдалось розпарсити)';
        } else {
          results[id] = data;
          fresh.push([cfg.cacheKey(id), data]);
        }
      } catch (e) {
        errors[id] = e.message;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency(source), todo.length) }, worker));

  // 3. Запис нових результатів в кеш
  if (fresh.length) {
    try {
      const p = redis.pipeline();
      fresh.forEach(([key, data]) => p.set(key, data, { ex: CACHE_TTL }));
      await p.exec();
    } catch (e) {
      console.warn('Redis pipeline помилка:', e.message);
    }
  }

  return res.status(200).json({
    source,
    results,
    errors,
    stats: { requested: ids.length, cached: hits, scraped: fresh.length, failed: Object.keys(errors).length, ms: Date.now() - t0 },
  });
}
