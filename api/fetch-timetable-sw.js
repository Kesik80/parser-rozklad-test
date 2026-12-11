// api/fetch-timetable-sw.js
// Джерело: swrailway.gov.ua (через ScrapingBee). Одиночний запит; пакетний — /api/batch
// GET /api/fetch-timetable-sw?tid=28320

import { loadTimetable, HttpError } from './_lib.js';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET');

  const { tid, refresh } = req.query;
  if (!tid || !/^\d+$/.test(tid)) {
    return res.status(400).json({ error: 'Потрібен параметр tid (число)' });
  }

  try {
    const { data, cache } = await loadTimetable('sw', tid, {
      refresh: refresh === '1' || refresh === 'true',
    });
    res.setHeader('X-Cache', cache);
    res.setHeader('Cache-Control', 's-maxage=21600, stale-while-revalidate');
    return res.status(200).json(data);
  } catch (e) {
    const body = { error: e.message };
    if (e instanceof HttpError && e.detail) body.detail = e.detail;
    return res.status(e instanceof HttpError ? e.status : 502).json(body);
  }
}
