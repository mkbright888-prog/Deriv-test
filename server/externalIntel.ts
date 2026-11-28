import type { MacroIntel } from './types.js';

let cachedIntel: MacroIntel | null = null;
const CACHE_TTL_MS = 180_000;

async function fetchCryptoFearGreed(): Promise<{ value: number; label: string }> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const resp = await fetch('https://api.alternative.me/fng/?limit=1', {
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!resp.ok) throw new Error('FNG HTTP error');
    const json = (await resp.json()) as {
      data?: Array<{ value?: string; value_classification?: string }>;
    };
    const row = json.data?.[0];
    return {
      value: Number(row?.value ?? 50),
      label: row?.value_classification ?? 'Neutral',
    };
  } catch {
    return { value: 50, label: 'Neutral' };
  }
}

function parseRssItems(xml: string, source: string): MacroIntel['headlines'] {
  const items: MacroIntel['headlines'] = [];
  const itemMatches = xml.match(/<item>[\s\S]*?<\/item>/gi) ?? [];
  for (const item of itemMatches.slice(0, 4)) {
    const titleMatch = item.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i);
    const pubMatch = item.match(/<pubDate>([\s\S]*?)<\/pubDate>/i);
    const title = (titleMatch?.[1] ?? '').replace(/<[^>]+>/g, '').trim();
    const pubDate = (pubMatch?.[1] ?? new Date().toUTCString()).trim();
    if (!title) continue;
    const lower = title.toLowerCase();
    const impact: 'HIGH' | 'MEDIUM' | 'LOW' =
      lower.includes('fed') ||
      lower.includes('cpi') ||
      lower.includes('fomc') ||
      lower.includes('nfp') ||
      lower.includes('rate') ||
      lower.includes('powell') ||
      lower.includes('sec') ||
      lower.includes('bitcoin')
        ? 'HIGH'
        : 'MEDIUM';
    items.push({ title, source, pubDate, impact });
  }
  return items;
}

async function fetchRssFeed(url: string, source: string): Promise<MacroIntel['headlines']> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const resp = await fetch(url, {
      headers: { 'User-Agent': 'DerivQuantSyndicate/1.0' },
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!resp.ok) return [];
    const xml = await resp.text();
    return parseRssItems(xml, source);
  } catch {
    return [];
  }
}

export async function getExternalMacroIntel(force = false): Promise<MacroIntel> {
  if (!force && cachedIntel && Date.now() - cachedIntel.fetchedAt < CACHE_TTL_MS) {
    return cachedIntel;
  }

  const [fng, fxNews, cryptoNews] = await Promise.all([
    fetchCryptoFearGreed(),
    fetchRssFeed('https://www.fxstreet.com/rss/news', 'FXStreet'),
    fetchRssFeed('https://www.coindesk.com/arc/outboundfeeds/rss/', 'CoinDesk'),
  ]);

  const headlines = [...fxNews, ...cryptoNews].slice(0, 6);
  let macroBias: MacroIntel['macroBias'] = 'NEUTRAL';
  if (fng.value >= 62) macroBias = 'RISK_ON';
  else if (fng.value <= 38) macroBias = 'RISK_OFF';

  cachedIntel = {
    fetchedAt: Date.now(),
    fearGreedValue: fng.value,
    fearGreedLabel: fng.label,
    macroBias,
    headlines,
  };
  return cachedIntel;
}
