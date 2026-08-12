import { createHash, randomBytes } from 'node:crypto';

const API_ORIGIN = 'https://api.bilibili.com';
const MIXIN_KEY_TABLE = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 25, 40, 57, 17, 0, 1, 54, 30, 4, 22, 51, 11, 20, 34, 55, 16, 36, 59, 21, 44, 56, 24, 6];
const REQUEST_GAP_MIN_MS = 1000;
const REQUEST_GAP_MAX_MS = 10000;
const SPEED_PROFILES = {
  low: { minGap: 7000, maxGap: 10000 },
  medium: { minGap: 4000, maxGap: 6000 },
  high: { minGap: REQUEST_GAP_MIN_MS, maxGap: 3000 }
};
const headers = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36',
  Referer: 'https://space.bilibili.com/',
  Accept: 'application/json, text/plain, */*'
};

const imagePattern = /(?:https?:)?\/\/[^\s"'<>]+(?:hdslb\.com|bilivideo\.com)[^\s"'<>]*/i;
const bvidPattern = /\b(BV[\w]{10})\b/i;
const videoFilePattern = /\.(?:mp4|m4s|flv|mov|webm|avi)(?:@|$)/i;

function requestHeaders(cookie = '') {
  return cookie ? { ...headers, Cookie: cookie } : headers;
}

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function createLimiter(maximum) {
  let active = 0;
  const waiting = [];
  return {
    async acquire() {
      if (active >= maximum) await new Promise((resolve) => waiting.push(resolve));
      active += 1;
      return () => {
        active -= 1;
        waiting.shift()?.();
      };
    }
  };
}

// Never allow more than three HTTP requests from this process at once, even
// when more than one local scan task is running.
const processRequestLimiter = createLimiter(3);

function requestPolicy(options = {}) {
  const speed = SPEED_PROFILES[options.scanSpeed] ? options.scanSpeed : 'medium';
  const profile = SPEED_PROFILES[speed];
  const parallel = options.customParallel ? Math.max(1, Math.min(Number(options.parallel) || 2, 3)) : 1;
  return { ...profile, parallel };
}

function createRequestScheduler(options = {}) {
  const policy = requestPolicy(options);
  const localLimiter = createLimiter(policy.parallel);
  let schedulingQueue = Promise.resolve();
  let lastRequestAt = 0;
  return async () => {
    const releaseLocal = await localLimiter.acquire();
    let releaseGlobal;
    try {
      let releaseSchedule;
      const previous = schedulingQueue;
      schedulingQueue = new Promise((resolve) => { releaseSchedule = resolve; });
      await previous;
      const minimumGap = policy.minGap + Math.floor(Math.random() * (policy.maxGap - policy.minGap + 1));
      const wait = Math.max(0, lastRequestAt + minimumGap - Date.now());
      if (wait) await sleep(wait);
      lastRequestAt = Date.now();
      releaseSchedule();
      releaseGlobal = await processRequestLimiter.acquire();
      return () => { releaseGlobal(); releaseLocal(); };
    } catch (error) {
      releaseGlobal?.();
      releaseLocal();
      throw error;
    }
  };
}

function throwIfCancelled(shouldCancel) {
  if (shouldCancel?.()) {
    const error = new Error('扫描已由用户停止。');
    error.code = 'SCAN_CANCELLED';
    throw error;
  }
}

async function getJson(url, cookie = '', takeRequest = createRequestScheduler()) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    let releaseRequest;
    try {
      releaseRequest = await takeRequest();
      const response = await fetch(url, { headers: requestHeaders(cookie), signal: controller.signal });
      if (!response.ok) {
        if ((response.status === 429 || response.status >= 500) && attempt < 2) {
          await sleep((attempt + 1) * 1000 + Math.floor(Math.random() * 400));
          continue;
        }
        if (response.status === 412) throw new Error('B 站返回 HTTP 412：当前会话或网络访问被拒绝，已停止请求。');
        throw new Error(`HTTP ${response.status}`);
      }
      const data = await response.json();
      if (data.code && data.code !== 0) {
        if (data.code === -412 || data.code === -352) throw new Error(`B 站返回 ${data.code}：当前会话或网络访问被拒绝，已停止请求。`);
        throw new Error(data.message || `接口返回 ${data.code}`);
      }
      return data.data;
    } catch (error) {
      lastError = error;
      if (attempt < 2 && error?.name === 'AbortError') {
        await sleep((attempt + 1) * 1000 + Math.floor(Math.random() * 400));
        continue;
      }
      throw error;
    } finally { releaseRequest?.(); clearTimeout(timer); }
  }
  throw lastError || new Error('网络请求失败。');
}

async function firstAvailable(urls, cookie = '', takeRequest) {
  let lastError;
  for (const url of urls) {
    try { return await getJson(url, cookie, takeRequest); }
    catch (error) { lastError = error; }
  }
  throw lastError || new Error('数据接口暂不可用。');
}

function fileKey(url) {
  try { return new URL(url).pathname.split('/').pop().split('.')[0]; }
  catch { return ''; }
}

function mixinKey(origin) {
  return MIXIN_KEY_TABLE.map((index) => origin[index] || '').join('').slice(0, 32);
}

function signedQuery(parameters, key) {
  const params = { ...parameters, wts: Math.floor(Date.now() / 1000) };
  const normalized = Object.fromEntries(Object.entries(params).map(([name, value]) => [name, String(value).replace(/[!'()*]/g, '')]));
  const query = new URLSearchParams(Object.entries(normalized).sort(([left], [right]) => left.localeCompare(right))).toString();
  const wRid = createHash('md5').update(`${query}${key}`).digest('hex');
  return `${query}&w_rid=${wRid}`;
}

function buildUrl(pathname, parameters = {}) {
  const query = new URLSearchParams(Object.entries(parameters).filter(([, value]) => value !== '' && value !== undefined && value !== null)).toString();
  return `${API_ORIGIN}${pathname}${query ? `?${query}` : ''}`;
}

function deviceQuery() {
  const noise = (bytes) => randomBytes(bytes).toString('base64').replace(/=+$/g, '');
  return {
    dm_img_list: '[]',
    dm_img_str: noise(28),
    dm_cover_img_str: noise(52),
    dm_img_inter: '{"ds":[],"wh":[6093,6631,31],"of":[430,760,380]}'
  };
}

function createBiliClient(cookie, options = {}) {
  const takeRequest = createRequestScheduler(options);
  let wbiKeyPromise;
  async function getWbiKey() {
    if (!wbiKeyPromise) {
      wbiKeyPromise = getJson(buildUrl('/x/web-interface/nav'), cookie, takeRequest).then((data) => {
        const key = mixinKey(`${fileKey(data.wbi_img?.img_url)}${fileKey(data.wbi_img?.sub_url)}`);
        if (key.length !== 32) throw new Error('无法获取 WBI 签名密钥，请更新 Cookie 后重试。');
        return key;
      });
    }
    return wbiKeyPromise;
  }
  return {
    get: (pathname, parameters = {}) => getJson(buildUrl(pathname, parameters), cookie, takeRequest),
    wbi: async (pathname, parameters = {}) => getJson(`${API_ORIGIN}${pathname}?${signedQuery(parameters, await getWbiKey())}`, cookie, takeRequest),
    document: (url) => getDocument(url, cookie, takeRequest)
  };
}

function absolute(url) {
  if (!url || typeof url !== 'string') return null;
  return url.startsWith('//') ? `https:${url}` : url;
}

function cleanedUrl(url) {
  const value = absolute(url);
  if (!value || !/^https?:\/\//i.test(value)) return null;
  return value.replace(/[),.;]+$/, '');
}

export function isImageCandidateUrl(url) {
  const image = cleanedUrl(url);
  if (!image || !imagePattern.test(image)) return false;
  try {
    return !videoFilePattern.test(new URL(image).pathname);
  } catch { return false; }
}

// Bilibili's CDN commonly appends an `@...` processing suffix to thumbnails.
// Persist the source asset instead, so duplicate sizes map to one archive item
// and the downloader asks for the full image rather than the display variant.
export function normalizeOriginalImageUrl(url) {
  const cleaned = cleanedUrl(url);
  if (!cleaned) return { url: null, confidence: 'unknown' };
  try {
    const parsed = new URL(cleaned);
    const isBiliCdn = /(?:^|\.)(?:hdslb\.com|bilivideo\.com)$/i.test(parsed.hostname);
    const marker = isBiliCdn ? parsed.pathname.lastIndexOf('@') : -1;
    if (marker > parsed.pathname.lastIndexOf('/')) {
      parsed.pathname = parsed.pathname.slice(0, marker);
      return { url: parsed.toString(), confidence: 'confirmed' };
    }
    return { url: parsed.toString(), confidence: 'unknown' };
  } catch {
    return { url: cleaned, confidence: 'unknown' };
  }
}

function walk(value, callback, seen = new WeakSet(), depth = 0) {
  if (depth > 9 || value === null || value === undefined) return;
  if (typeof value === 'string') { callback(value); return; }
  if (typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  for (const child of Array.isArray(value) ? value : Object.values(value)) walk(child, callback, seen, depth + 1);
}

function pickText(item) {
  const dynamic = item.modules?.module_dynamic || {};
  const desc = item.modules?.module_dynamic?.desc?.text || item.modules?.module_desc?.text || '';
  const opus = dynamic.major?.opus?.summary?.text || dynamic.major?.opus?.title || '';
  const archive = dynamic.major?.archive?.title || dynamic.major?.article?.title || '';
  return (opus || archive || desc || item.id_str || '未命名动态').replace(/\s+/g, ' ').trim();
}

function dynamicCreatedAt(item) {
  const timestamp = Number(item?.modules?.module_author?.pub_ts);
  return Number.isFinite(timestamp) && timestamp > 0 ? timestamp * 1000 : null;
}

function videoCreatedAt(video) {
  const timestamp = Number(video?.created);
  return Number.isFinite(timestamp) && timestamp > 0 ? timestamp * 1000 : null;
}

export function isWithinCollectionRange(value, options = {}) {
  const timestamp = typeof value === 'number' ? value : Date.parse(value || '');
  if (!Number.isFinite(timestamp)) return !options.startAt && !options.endAt;
  return (!options.startAt || timestamp >= Number(options.startAt)) && (!options.endAt || timestamp <= Number(options.endAt));
}

function dynamicUrl(item) {
  const id = item.id_str || item.id;
  return id ? `https://t.bilibili.com/${id}` : 'https://space.bilibili.com/';
}

function isArticle(item) {
  const type = `${item.type || ''} ${item.modules?.module_dynamic?.major?.type || ''}`.toLowerCase();
  return type.includes('article') || type.includes('opus');
}

function makeId(type, value) {
  let hash = 5381;
  for (const char of `${type}:${value}`) hash = ((hash << 5) + hash) ^ char.charCodeAt(0);
  return `${type}-${(hash >>> 0).toString(36)}`;
}

function makeImage(url, context) {
  const image = cleanedUrl(url);
  if (!image || !isImageCandidateUrl(image)) return null;
  const original = normalizeOriginalImageUrl(image);
  const type = context.type || (context.article ? 'article_image' : 'image');
  return {
    id: makeId(type, original.url || image), type, source: context.source || (context.article ? '专栏 / 图文动态' : '动态图片'),
    title: context.title, url: original.url || image, originalUrl: original.url || image, thumbnail: context.thumbnail || image,
    originalConfidence: original.confidence, postUrl: context.postUrl, createdAt: context.createdAt, description: context.description
  };
}

async function getDocument(url, cookie = '', takeRequest = createRequestScheduler()) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  let releaseRequest;
  try {
    releaseRequest = await takeRequest();
    const response = await fetch(url, { headers: requestHeaders(cookie), signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.text();
  } finally { releaseRequest?.(); clearTimeout(timer); }
}

function makeLink(url, context) {
  const link = cleanedUrl(url);
  if (!link || imagePattern.test(link) || /bilibili\.com\/video\//i.test(link)) return null;
  return {
    id: makeId('link', link), type: 'link', source: context.article ? '专栏 / 图文外链' : '动态外链',
    title: context.title, url: link, thumbnail: null, postUrl: context.postUrl,
    createdAt: context.createdAt, description: context.description
  };
}

function makeVideo(bvid, context, cover = null) {
  const id = String(bvid || '').trim();
  if (!/^BV[\w]{10}$/i.test(id)) return null;
  const url = `https://www.bilibili.com/video/${id}`;
  return {
    id: makeId('video', id), type: 'video', source: context.source || '动态视频',
    title: context.title, url, thumbnail: absolute(cover), postUrl: context.postUrl || url,
    createdAt: context.createdAt, description: context.description, bvid: id
  };
}

function resourcesFromDynamic(item, scope = new Set()) {
  const context = {
    article: isArticle(item), title: pickText(item), postUrl: dynamicUrl(item),
    createdAt: item.modules?.module_author?.pub_ts ? new Date(item.modules.module_author.pub_ts * 1000).toISOString() : null,
    description: item.modules?.module_dynamic?.desc?.text || ''
  };
  const out = [];
  const urls = new Set();
  const bvids = new Set();
  walk(item.modules?.module_dynamic || item, (text) => {
    for (const match of text.matchAll(/https?:\/\/[^\s"'<>]+|\/\/[^\s"'<>]+/g)) urls.add(match[0]);
    const bv = text.match(bvidPattern);
    if (bv) bvids.add(bv[1]);
  });
  for (const url of urls) {
    const image = makeImage(url, context);
    if (image && scope.has(image.type)) out.push(image);
    else {
      const link = makeLink(url, context);
      if (link && scope.has('link')) out.push(link);
    }
  }
  const major = item.modules?.module_dynamic?.major || {};
  const cover = major.archive?.cover || major.article?.covers?.[0];
  for (const bvid of bvids) {
    const video = makeVideo(bvid, context, cover);
    if (video && scope.has('video')) out.push(video);
  }
  return out;
}

function articleContext(item) {
  return {
    article: true, title: pickText(item), postUrl: dynamicUrl(item),
    createdAt: item.modules?.module_author?.pub_ts ? new Date(item.modules.module_author.pub_ts * 1000).toISOString() : null,
    description: item.modules?.module_dynamic?.desc?.text || ''
  };
}

function articlePageUrl(item) {
  const major = item.modules?.module_dynamic?.major || {};
  const candidate = major.article?.jump_url || major.opus?.jump_url || major.opus?.url || '';
  const url = cleanedUrl(candidate);
  return url && /bilibili\.com\/(?:read\/cv|opus\/)/i.test(url) ? url : null;
}

async function resourcesFromArticlePage(url, context, client) {
  const document = await client.document(url);
  const out = [];
  const urls = new Set(document.match(/(?:https?:)?\/\/[^\s"'<>\\]+(?:hdslb\.com|bilivideo\.com)[^\s"'<>\\]*/gi) || []);
  for (const imageUrl of urls) {
    const image = makeImage(imageUrl, context);
    if (image) out.push({ ...image, source: '专栏正文图片' });
  }
  return out;
}

function commentImages(reply, video) {
  const out = [];
  const urls = new Set();
  walk(reply, (text) => {
    for (const match of text.matchAll(/https?:\/\/[^\s"'<>]+|\/\/[^\s"'<>]+/g)) urls.add(match[0]);
  });
  const context = {
    type: 'comment_image', source: '视频评论图片', title: `${video.title} · 评论图片`,
    postUrl: video.url, createdAt: reply.ctime ? new Date(reply.ctime * 1000).toISOString() : video.createdAt,
    description: reply.content?.message || ''
  };
  for (const url of urls) {
    const image = makeImage(url, context);
    if (image) out.push(image);
  }
  return out;
}

async function loadCommentImages(videos, client, maxPages, maxImages, shouldCancel, onBatch) {
  const records = [];
  for (const video of videos) {
    if (!video.aid || records.length >= maxImages) continue;
    let next = 0;
    for (let page = 0; page < maxPages && records.length < maxImages; page += 1) {
      throwIfCancelled(shouldCancel);
      const data = await client.wbi('/x/v2/reply/wbi/main', { type: 1, oid: video.aid, mode: 3, next, ps: 20, ...deviceQuery() });
      const replies = Array.isArray(data.replies) ? data.replies : [];
      const batch = replies.flatMap((reply) => commentImages(reply, video));
      records.push(...batch);
      onBatch?.(batch, records.length);
      next = data.cursor?.next;
      if (!replies.length || data.cursor?.is_end || next === undefined) break;
    }
  }
  return dedupe(records).slice(0, maxImages);
}

async function loadDynamics(mid, maxItems, client, onBatch, shouldCancel, checkpoint = {}, options = {}) {
  const items = [];
  let offset = checkpoint.offset || '';
  const priorLoaded = Math.max(0, Number(checkpoint.loaded) || 0);
  let pages = 0;
  const pageLimit = Math.min(600, Math.max(2, Math.ceil(maxItems / 8)));
  while (priorLoaded + items.length < maxItems && pages < pageLimit) {
    throwIfCancelled(shouldCancel);
    const data = await client.wbi('/x/polymer/web-dynamic/v1/feed/space', {
      host_mid: mid, offset, features: 'itemOpusStyle', web_location: 333.999, ...deviceQuery()
    });
    const batch = Array.isArray(data.items) ? data.items : [];
    items.push(...batch);
    offset = data.offset || '';
    onBatch?.(batch, priorLoaded + items.length, { offset, loaded: priorLoaded + items.length });
    pages += 1;
    const allOlderThanStart = options.startAt && batch.length && batch.every((item) => {
      const createdAt = dynamicCreatedAt(item);
      return createdAt && createdAt < Number(options.startAt);
    });
    if (!data.has_more || !offset || !batch.length || allOlderThanStart) break;
  }
  return items.slice(0, Math.max(0, maxItems - priorLoaded));
}

async function loadVideos(mid, limit, client, onBatch, shouldCancel, checkpoint = {}, options = {}) {
  const videos = [];
  const startPage = Math.max(1, Number(checkpoint.page) || 1);
  const priorLoaded = Math.max(0, Number(checkpoint.loaded) || 0);
  const pages = Math.min(100, Math.ceil(limit / 50));
  for (let page = startPage; page <= pages && priorLoaded + videos.length < limit; page += 1) {
    throwIfCancelled(shouldCancel);
    let data;
    try {
      data = await client.wbi('/x/space/wbi/arc/search', {
        keyword: '', mid, order: 'pubdate', order_avoided: 'true', platform: 'web', pn: page, ps: 50, tid: 0, web_location: 1550101, ...deviceQuery()
      });
    } catch {
      data = await client.get('/x/space/arc/search', { mid, pn: page, ps: 50, order: 'pubdate', platform: 'web' });
    }
    const batch = data.list?.vlist || [];
    videos.push(...batch);
    onBatch?.(batch, priorLoaded + videos.length, { page: page + 1, loaded: priorLoaded + videos.length });
    const allOlderThanStart = options.startAt && batch.length && batch.every((video) => {
      const createdAt = videoCreatedAt(video);
      return createdAt && createdAt < Number(options.startAt);
    });
    if (batch.length < 50 || allOlderThanStart) break;
  }
  return videos.slice(0, Math.max(0, limit - priorLoaded));
}

function dedupe(items) {
  const map = new Map();
  for (const item of items) if (item?.id && !map.has(item.id)) map.set(item.id, item);
  return [...map.values()];
}

function recordsFromVideos(videos, mid) {
  return videos.map((video) => {
    const record = makeVideo(video.bvid, {
    source: '投稿视频', title: video.title || video.bvid, postUrl: `https://space.bilibili.com/${mid}/video`,
    createdAt: video.created ? new Date(video.created * 1000).toISOString() : null, description: video.description || ''
    }, video.pic);
    return record ? { ...record, aid: video.aid || null } : null;
  }).filter(Boolean);
}

function countsFor(items) {
  return Object.fromEntries(['image', 'article_image', 'comment_image', 'video', 'link'].map((type) => [type, items.filter((item) => item.type === type).length]));
}

export async function scanCreator(mid, limit, scanCookie = '', options = {}) {
  const scope = new Set(options.scope || ['image', 'article_image', 'video', 'link']);
  const needsDynamics = scope.has('image') || scope.has('article_image') || scope.has('link');
  const needsVideos = scope.has('video') || scope.has('comment_image');
  const warnings = [];
  const client = createBiliClient(scanCookie, options);
  let profileForProgress = { mid: String(mid), name: `UID ${mid}`, face: null, sign: '', level: 0 };
  let dynamicScanned = Math.max(0, Number(options.checkpoint?.dynamics?.loaded) || 0);
  let videosScanned = Math.max(0, Number(options.checkpoint?.videos?.loaded) || 0);
  let liveItems = dedupe(options.seedItems || []);
  const keepDynamic = (item) => isWithinCollectionRange(dynamicCreatedAt(item), options);
  const keepVideo = (video) => isWithinCollectionRange(videoCreatedAt(video), options);
  const keepRecord = (record) => isWithinCollectionRange(record?.createdAt, options);
  const publish = (phase, records = []) => {
    if (options.shouldCancel?.()) return;
    if (records.length) liveItems = dedupe([...liveItems, ...records]);
    const direction = options.sort === 'oldest' ? 1 : -1;
    liveItems.sort((a, b) => direction * ((a.createdAt || '').localeCompare(b.createdAt || '') || a.id.localeCompare(b.id)));
    options.onProgress?.({
      phase, profile: profileForProgress, items: liveItems, counts: countsFor(liveItems),
      scanned: { dynamics: dynamicScanned, videos: videosScanned }, limit
    });
  };
  const profilePromise = client.wbi('/x/space/wbi/acc/info', { mid }).catch(() => client.get('/x/space/acc/info', { mid }));
  profilePromise.then((profile) => {
    profileForProgress = { mid: String(mid), name: profile.name || `UID ${mid}`, face: absolute(profile.face), sign: profile.sign || '', level: profile.level || 0 };
    publish('profile');
  }).catch(() => {});
  const dynamicTask = needsDynamics
    ? loadDynamics(mid, limit, client, (batch, total, checkpoint) => {
      dynamicScanned = total;
      options.onCheckpoint?.({ dynamics: checkpoint, videos: options.checkpoint?.videos || {} });
      publish('dynamics', batch.filter(keepDynamic).flatMap((item) => resourcesFromDynamic(item, scope)));
    }, options.shouldCancel, options.checkpoint?.dynamics, options)
    : Promise.resolve([]);
  const videosTask = needsVideos
    ? loadVideos(mid, limit, client, (batch, total, checkpoint) => {
      videosScanned = total;
      options.onCheckpoint?.({ dynamics: options.checkpoint?.dynamics || {}, videos: checkpoint });
      publish('videos', scope.has('video') ? recordsFromVideos(batch.filter(keepVideo), mid) : []);
    }, options.shouldCancel, options.checkpoint?.videos, options)
    : Promise.resolve([]);
  const [profileResult, dynamicResult, videosResult] = await Promise.allSettled([
    profilePromise,
    dynamicTask,
    videosTask
  ]);
  throwIfCancelled(options.shouldCancel);
  if (profileResult.status === 'rejected') warnings.push(`账号资料：${profileResult.reason.message}`);
  if (needsDynamics && dynamicResult.status === 'rejected') warnings.push(`动态：${dynamicResult.reason.message}`);
  if (needsVideos && videosResult.status === 'rejected') warnings.push(`投稿视频：${videosResult.reason.message}`);
  const requestedResults = [profileResult, ...(needsDynamics ? [dynamicResult] : []), ...(needsVideos ? [videosResult] : [])];
  if (requestedResults.every((result) => result.status === 'rejected')) {
    const details = requestedResults.map((result) => result.reason?.message).filter(Boolean).join('；');
    throw new Error(`B 站拒绝了公开接口请求（${details || '可能触发访问校验'}）。请填写本机浏览器中已登录 B 站账号的 Cookie 后重试，或降低扫描数量。`);
  }

  const items = [...liveItems];
  const dynamics = dynamicResult.status === 'fulfilled' ? dynamicResult.value.filter(keepDynamic) : [];
  const articlePages = scope.has('article_image') ? dynamics.map((item) => ({ url: articlePageUrl(item), context: articleContext(item) })).filter((item) => item.url).slice(0, 60) : [];
  if (articlePages.length) {
    const articleResults = await Promise.allSettled(articlePages.map(({ url, context }) => resourcesFromArticlePage(url, context, client)));
    const failed = articleResults.filter((result) => result.status === 'rejected').length;
    if (failed) warnings.push(`${failed} 篇专栏正文未读取（可能需要登录或接口限流）`);
    for (const result of articleResults) if (result.status === 'fulfilled') items.push(...result.value);
  }
  const videoRecords = recordsFromVideos(videosResult.status === 'fulfilled' ? videosResult.value.filter(keepVideo) : [], mid);
  if (scope.has('comment_image')) {
    const commentRecords = await loadCommentImages(videoRecords, client, Math.max(1, Math.min(Number(options.commentPages) || 1, 10)), Math.max(1, Math.min(Number(options.commentImageLimit) || 500, 5000)), options.shouldCancel, (batch) => publish('comments', batch.filter(keepRecord)));
    items.push(...commentRecords.filter(keepRecord));
  }
  const direction = options.sort === 'oldest' ? 1 : -1;
  const unique = dedupe(items).sort((a, b) => direction * ((a.createdAt || '').localeCompare(b.createdAt || '') || a.id.localeCompare(b.id)));
  const counts = countsFor(unique);
  const profile = profileResult.status === 'fulfilled' ? profileResult.value : { mid, name: `UID ${mid}` };
  const result = {
    profile: { mid: String(mid), name: profile.name || `UID ${mid}`, face: absolute(profile.face), sign: profile.sign || '', level: profile.level || 0 },
    items: unique, counts, warnings,
    scanned: { dynamics: dynamicResult.status === 'fulfilled' ? dynamicResult.value.length : 0, videos: videosResult.status === 'fulfilled' ? videosResult.value.length : 0 }
  };
  options.onProgress?.({ ...result, phase: 'completed', complete: true, limit });
  return result;
}
