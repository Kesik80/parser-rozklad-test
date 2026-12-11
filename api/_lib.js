// api/_lib.js
// Спільний модуль (файли з "_" Vercel не робить ендпоінтами).
// Тут: Redis, завантаження сторінок (poizdato напряму, swrailway через ScrapingBee),
// парсери розкладу поїзда та кешування.

import { Redis } from '@upstash/redis';

export const redis = Redis.fromEnv();

// Розклад змінюється рідко; якщо змінився — є галочка "Ігнорувати кеш"
export const CACHE_TTL = 60 * 60 * 24 * 3; // 3 доби

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

export class HttpError extends Error {
  constructor(status, message, detail, upstream) {
    super(message);
    this.status = status;
    this.detail = detail;
    this.upstream = upstream; // HTTP-статус від джерела (якщо був)
  }
}

export const SOURCES = {
  poizdato: {
    idRe: /^[a-z0-9-]+$/i,
    timeoutMs: 12000,
    cacheKey: id => `ptimetable:${id}`,
    url: id => `https://poizdato.net/rozklad-elektrychky/${id}/`,
    parse: parseTimetablePoizdato,
  },
  sw: {
    idRe: /^\d+$/,
    timeoutMs: 18000,
    cacheKey: id => `sw:timetable:${id}`,
    url: id => `https://swrailway.gov.ua/timetable/eltrain3-5/?tid=${id}`,
    parse: parseTimetableSw,
  },
};

function retryable(e) {
  if (e instanceof HttpError) {
    // 429/5xx від джерела, обірвана відповідь — варто спробувати ще раз
    return e.upstream === 429 || e.upstream >= 500 || e.upstream === undefined;
  }
  return true; // мережа / таймаут
}

async function fetchHtmlOnce(source, targetUrl, timeoutMs) {
  let url;
  const opts = { signal: AbortSignal.timeout(timeoutMs) };
  if (source === 'sw') {
    const apiKey = process.env.SCRAPINGBEE_KEY;
    if (!apiKey) throw new HttpError(500, 'SCRAPINGBEE_KEY не налаштований', undefined, 400);
    url = `https://app.scrapingbee.com/api/v1/?api_key=${apiKey}&url=${encodeURIComponent(targetUrl)}&render_js=false`;
  } else {
    url = targetUrl;
    opts.headers = { 'User-Agent': UA };
  }
  const label = source === 'sw' ? 'ScrapingBee' : 'poizdato.net';
  let response;
  try {
    response = await fetch(url, opts);
  } catch (e) {
    const timeout = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
    throw new HttpError(502, timeout ? `${label}: таймаут` : `${label}: ${e.message}`);
  }
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 200);
    throw new HttpError(502, `${label} відповів ${response.status}`, detail, response.status);
  }
  const html = await response.text();
  if (!/<\/html>/i.test(html)) {
    throw new HttpError(502, 'Отримано обірвану (неповну) відповідь, спробуйте ще раз');
  }
  return html;
}

// Завантаження з одним повтором (429 / 5xx / обрив / таймаут), якщо вистачає часу до deadline
export async function fetchHtml(source, targetUrl, { deadline = Infinity } = {}) {
  const base = SOURCES[source].timeoutMs;
  const first = Math.min(base, deadline - Date.now() - 500);
  if (first < 2000) throw new HttpError(504, 'Не вистачило часу, повторіть');
  try {
    return await fetchHtmlOnce(source, targetUrl, first);
  } catch (e) {
    if (!retryable(e)) throw e;
    await new Promise(r => setTimeout(r, 800));
    const second = Math.min(base, deadline - Date.now() - 500);
    if (second < 3000) throw e;
    return await fetchHtmlOnce(source, targetUrl, second);
  }
}

// Завантажити і розпарсити розклад одного поїзда (без читання кешу)
export async function scrapeTimetable(source, id, opts) {
  const s = SOURCES[source];
  const html = await fetchHtml(source, s.url(id), opts);
  const result = s.parse(html, id);
  result.fetchedAt = new Date().toISOString();
  return result;
}

// Один поїзд із кешем (для одиночних ендпоінтів)
export async function loadTimetable(source, id, { refresh = false, deadline } = {}) {
  const s = SOURCES[source];
  const key = s.cacheKey(id);
  if (!refresh) {
    try {
      const cached = await redis.get(key);
      if (cached) return { data: cached, cache: 'HIT' };
    } catch (e) {
      console.warn('Redis GET помилка:', e.message);
    }
  }
  const data = await scrapeTimetable(source, id, { deadline });
  if (data.stations && data.stations.length > 0) {
    try {
      await redis.set(key, data, { ex: CACHE_TTL });
    } catch (e) {
      console.warn('Redis SET помилка:', e.message);
    }
  }
  return { data, cache: 'MISS' };
}

/* ========== ПАРСЕРИ ========== */

function cleanTd(html) {
  return html.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
}

// poizdato.net пише час через крапку: "06.44" -> "06:44"
function normTime(s) {
  const m = s.match(/^(\d{2})\.(\d{2})$/);
  return m ? `${m[1]}:${m[2]}` : null;
}

function isTime(s) { return /^\d{2}:\d{2}$/.test(s); }

export function parseTimetablePoizdato(html, slug) {
  const trainNum = slug.split('--')[0] || null;

  // Таблицю розкладу шукаємо за словом "Прибуття" в заголовку
  const headerIdx = html.indexOf('Прибуття');
  if (headerIdx === -1) return { slug, trainNum, stations: [] };

  const tableStart = html.lastIndexOf('<table', headerIdx);
  const tableEndTag = html.indexOf('</table>', headerIdx);
  if (tableStart === -1 || tableEndTag === -1) return { slug, trainNum, stations: [] };

  const tableHtml = html.slice(tableStart, tableEndTag + 8);

  const stations = [];
  const rowRegex = /<tr[^>]*>(.*?)<\/tr>/gis;
  let m;
  while ((m = rowRegex.exec(tableHtml)) !== null) {
    const tds = [];
    const tdRegex = /<td[^>]*>(.*?)<\/td>/gis;
    let td;
    while ((td = tdRegex.exec(m[1])) !== null) tds.push(cleanTd(td[1]));
    if (tds.length < 4) continue; // заголовок

    const name = tds[0];
    if (!/[А-ЯІЇЄа-яіїє]{2,}/.test(name)) continue;

    const arr = normTime(tds[1]);
    const dep = normTime(tds[3]);
    if (arr || dep) stations.push({ name, arr, dep });
  }
  return { slug, trainNum, stations };
}

export function parseTimetableSw(html, tid) {
  const trainNumMatch = html.match(/<b>(\d{4})<\/b>/);
  const trainNum = trainNumMatch ? trainNumMatch[1] : null;

  const stations = [];
  const rowRegex = /<tr[^>]*>(.*?)<\/tr>/gis;
  let m;
  while ((m = rowRegex.exec(html)) !== null) {
    const tds = [];
    const tdRegex = /<td[^>]*>(.*?)<\/td>/gis;
    let td;
    while ((td = tdRegex.exec(m[1])) !== null) tds.push(cleanTd(td[1]));

    if (tds.length < 4) continue;
    if (!/^\d+$/.test(tds[0])) continue;
    const name = tds[1];
    if (!/[А-ЯІЇЄа-яіїє]{2,}/.test(name)) continue;

    const arr = isTime(tds[2]) ? tds[2] : null;
    const dep = isTime(tds[3]) ? tds[3] : null;
    if (arr || dep) stations.push({ name, arr, dep });
  }
  return { tid, trainNum, stations };
}
