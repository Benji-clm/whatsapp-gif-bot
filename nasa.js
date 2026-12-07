const london = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', hourCycle: 'h23',
});
const parts = date => Object.fromEntries(london.formatToParts(date).map(p => [p.type, p.value]));
export const londonDate = date => {
  const p = parts(date);
  return `${p.year}-${p.month}-${p.day}`;
};

// At 09:00 UTC London is either 09:00 GMT or 10:00 BST, including transition days.
export function nextNasaPost(now = Date.now()) {
  const p = parts(now);
  for (let day = 0; day < 2; day++) {
    const nineUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day) + day, 9);
    const candidate = nineUtc - (Number(parts(nineUtc).hour) - 9) * 3_600_000;
    if (candidate > now) return candidate;
  }
}

function httpUrl(value) {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) ? url.href : null;
  } catch { return null; }
}

function plainText(value) {
  const entities = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' };
  return String(value ?? '').replace(/<br\s*\/?\s*>/gi, '\n').replace(/<[^>]*>/g, '')
    .replace(/&(#x[\da-f]+|#\d+|amp|quot|apos|lt|gt|nbsp);/gi, (match, entity) => {
      if (!entity.startsWith('#')) return entities[entity.toLowerCase()];
      const code = entity[1].toLowerCase() === 'x'
        ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }).replace(/\u00a0/g, ' ').trim();
}

export const NASA_IMAGE_MAX_BYTES = 48 * 1024 * 1024;

function isGenericNasaImage(apod) {
  return /^NASA(?: Science)?$/i.test(plainText(apod.title)) ||
    [apod.hdurl, apod.url].some(url => typeof url === 'string' &&
      /(?:nasa[-_]logo|\/wp-content\/themes\/)/i.test(url));
}

async function fetchApodJson(endpoint, stage, fetchImpl, onStage) {
  const started = Date.now();
  onStage(`${stage}: requesting ${endpoint.origin}${endpoint.pathname} (30-second timeout).`);
  try {
    const response = await fetchImpl(endpoint, { signal: AbortSignal.timeout(30_000) });
    onStage(`${stage}: HTTP ${response.status} after ${Date.now() - started}ms.`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } catch (error) {
    const reason = error.name === 'TimeoutError' || error.name === 'AbortError'
      ? '30-second timeout'
      : error.cause?.code || (error.message?.startsWith('HTTP ') ? error.message : error.name);
    throw new Error(`${stage} failed after ${Date.now() - started}ms: ${reason}.`);
  }
}

export async function nasaMessage(date, { apiKey, fetchImpl = fetch, onStage = () => {} } = {}) {
  if (!apiKey?.trim()) throw new Error('Set NASA_API_KEY in .env to enable NASA posts.');
  const endpoint = new URL('https://api.nasa.gov/planetary/apod');
  endpoint.searchParams.set('api_key', apiKey);
  endpoint.searchParams.set('date', date);
  let apod;
  try {
    apod = await fetchApodJson(endpoint, 'NASA APOD API', fetchImpl, onStage);
    if (isGenericNasaImage(apod) || apod.date !== date || !apod.title || !apod.explanation) {
      throw new Error('NASA API returned an incomplete or incorrect APOD.');
    }
  } catch (error) {
    console.warn(`${error.message} Trying the NASA Science APOD source.`);
    const source = new URL(`https://science.nasa.gov/wp-json/wp/v2/apod-basic/${date.replaceAll('-', '').slice(2)}`);
    try {
      apod = await fetchApodJson(source, 'NASA Science APOD source', fetchImpl, onStage);
    } catch (sourceError) {
      throw new Error(`${error.message} Fallback also failed: ${sourceError.message}`);
    }
    if (isGenericNasaImage(apod)) throw new Error('NASA returned a logo instead of the daily picture.');
  }
  if (apod.date !== date || !apod.title || !apod.explanation) {
    throw new Error('NASA has not returned a complete APOD for today.');
  }
  const link = httpUrl(apod.permalink) || httpUrl(apod.url);
  const caption = [
    `NASA Astronomy Picture of the Day — ${date}`, plainText(apod.title), plainText(apod.explanation),
    apod.copyright ? `Credit: ${plainText(apod.copyright)}` : null, link,
  ].filter(Boolean).join('\n\n');
  if (apod.media_type !== 'image') {
    if (!link) throw new Error('NASA returned no usable media link.');
    return { text: caption };
  }
  // New responses use url for the article; older responses use it for the image.
  const imageUrl = httpUrl(apod.hdurl) || (!apod.permalink && httpUrl(apod.url));
  const fallbackText = !link && imageUrl ? `${caption}\n\n${imageUrl}` : caption;
  const started = Date.now();
  onStage(`NASA APOD media: downloading image from ${imageUrl ? new URL(imageUrl).hostname : 'missing URL'} (30-second timeout).`);
  const content = await nasaImageOrText(imageUrl, fallbackText, fetchImpl);
  onStage(`NASA APOD media: ${content.image ? 'image ready' : 'using text fallback'} after ${Date.now() - started}ms.`);
  return content;
}

async function nasaImageOrText(imageUrl, caption, fetchImpl) {
  try {
    if (!imageUrl) throw new Error('NASA returned no image URL.');
    return { image: await downloadNasaImage(imageUrl, fetchImpl), caption };
  } catch (error) {
    console.warn(`NASA image unavailable; using a text post: ${error.message}`);
    return { text: caption };
  }
}

// A failed attachment must not prevent delivery of the day's APOD description.
// If the text send also fails, let the scheduler retry after reconnecting.
export async function sendNasaMessage(send, content) {
  try {
    return await send(content);
  } catch (error) {
    if (!content.image) throw error;
    console.warn('NASA image send failed; trying a text post.');
    return send({ text: content.caption });
  }
}

async function downloadNasaImage(imageUrl, fetchImpl) {
  const media = await fetchImpl(imageUrl, { signal: AbortSignal.timeout(30_000) });
  if (!media.ok || !media.headers.get('content-type')?.startsWith('image/')) {
    throw new Error('Could not download the NASA image.');
  }
  if (Number(media.headers.get('content-length')) > NASA_IMAGE_MAX_BYTES) {
    await media.body?.cancel();
    throw new Error('NASA image exceeds the 48 MiB download limit.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of media.body) {
    size += chunk.length;
    if (size > NASA_IMAGE_MAX_BYTES) throw new Error('NASA image exceeds the 48 MiB download limit.');
    chunks.push(chunk);
  }
  if (!size) throw new Error('NASA returned an empty image.');
  return Buffer.concat(chunks);
}

const TOPICS = [
  'nebula', 'galaxy', 'jupiter', 'saturn', 'moon', 'earth', 'astronaut',
  'artemis', 'hubble', 'james webb', 'rocket launch',
];
const random = items => items[Math.floor(Math.random() * items.length)];

export async function randomNasaMessage(query = '', { fetchImpl = fetch } = {}) {
  const topic = query.trim() || random(TOPICS);
  const endpoint = new URL('https://images-api.nasa.gov/search');
  endpoint.search = new URLSearchParams({ q: topic, media_type: 'image', page_size: '100', page: '1' });
  const search = async page => {
    endpoint.searchParams.set('page', String(page));
    const response = await fetchImpl(endpoint, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`NASA image search returned HTTP ${response.status}.`);
    return (await response.json()).collection;
  };
  // Check the result count first so narrow queries never select a nonexistent page.
  let collection = await search(1);
  const pages = Math.min(5, Math.max(1, Math.ceil((Number(collection?.metadata?.total_hits) || 0) / 100)));
  const page = Math.floor(Math.random() * pages) + 1;
  if (page > 1) collection = await search(page);
  const items = Array.isArray(collection?.items) ? collection.items : [];
  const valid = items.filter(item => item.data?.[0]?.title &&
    item.links?.some(link => link.render === 'image' && httpUrl(link.href)));
  if (!valid.length) return { text: 'No NASA images found. Try another search, such as nasa galaxy.' };
  const item = random(valid);
  const meta = item.data[0];
  const imageUrl = item.links.find(link => link.render === 'image' && httpUrl(link.href)).href;
  const caption = [
    plainText(meta.title), plainText(meta.description || meta.description_508),
    meta.photographer ? `Credit: ${plainText(meta.photographer)}` : null,
    meta.nasa_id ? `https://images.nasa.gov/details/${encodeURIComponent(meta.nasa_id)}` : imageUrl,
  ].filter(Boolean).join('\n\n');
  return nasaImageOrText(imageUrl, caption, fetchImpl);
}

export function createNasaScheduler(post, {
  now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
  onError = error => console.error('Daily NASA post failed:', error.message),
  firstRunDelayMs,
  lastPostedDate = null,
  savePostedDate = async () => {},
  onSchedule = () => {},
} = {}) {
  let timer;
  let stopped = true;
  let running;
  const eligible = time => Number(parts(time).hour) >= 9 && londonDate(time) !== lastPostedDate;
  const schedule = (retry = false) => {
    if (stopped) return;
    const time = now();
    const forced = firstRunDelayMs !== undefined;
    const due = forced ? time + firstRunDelayMs
      : retry ? time + 5 * 60_000
      : eligible(time) ? time : nextNasaPost(time);
    firstRunDelayMs = undefined;
    onSchedule(due);
    timer = setTimer(() => {
      if (stopped) return;
      running = (async () => {
        let failed = false;
        // Evaluate the current day after a delayed timer; never replay yesterday.
        if (forced || eligible(now())) {
          const date = londonDate(now());
          try {
            await post(date);
            lastPostedDate = date;
            // Keep the in-memory success even if disk persistence fails.
            try { await savePostedDate(date); }
            catch (error) { onError(new Error(`Post sent, but could not save its date: ${error.message}`)); }
          } catch (error) {
            failed = true;
            onError(error);
          }
        }
        schedule(failed);
      })();
      return running;
    }, Math.max(0, due - now()));
  };
  return {
    start() {
      if (!stopped) return;
      stopped = false;
      schedule();
    },
    async stop() {
      stopped = true;
      clearTimer(timer);
      await running;
    },
  };
}
