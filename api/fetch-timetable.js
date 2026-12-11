// api/fetch-timetable.js
// Повний маршрут конкретного поїзда з poizdato.net (одиночний запит; пакетний — /api/batch)
// GET /api/fetch-timetable?slug=6538--kobeliaky--poltava-pivdenna
// GET /api/fetch-timetable?slug=...&refresh=1

import { loadTimetable, HttpError } from './_lib.js';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET');

  const { slug, refresh } = req.query;
  if (!slug || !/^[a-z0-9-]+$/i.test(slug)) {
    return res.status(400).json({ error: 'Потрібен параметр slug' });
  }

  try {
    const { data, cache } = await loadTimetable('poizdato', slug, {
      refresh: refresh === '1' || refresh === 'true',
    });
    res.setHeader('X-Cache', cache);
    res.setHeader('Cache-Control', 's-maxage=21600, stale-while-revalidate');
    return res.status(200).json(data);
  } catch (e) {
    return res.status(e instanceof HttpError ? e.status : 502).json({ error: e.message });
  }
}
