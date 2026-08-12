import http from 'node:http';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanCreator } from './lib/bilibili.mjs';
import { configureDownloadStore, createDownloadJob, getJob, loadDownloadJobs, retryDownloadJob } from './lib/downloads.mjs';
import { createScanStore } from './lib/scan-store.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(root, 'public');
const PORT = Number(process.env.PORT || 4317);
let latestScan = null;
const scanCache = new Map();
const SCAN_CACHE_TTL = 15 * 60 * 1000;
const scanJobs = new Map();
const SCAN_JOB_TTL = 30 * 60 * 1000;
const MAX_SCAN_EVENTS = 240;
const scanStore = createScanStore(root);
configureDownloadStore(root);
const RESOURCE_TYPES = new Set(['image', 'article_image', 'video', 'link', 'comment_image']);

const mimeTypes = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};

function json(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

async function bodyOf(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 1024 * 1024) throw new Error('请求体过大。');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new Error('请求不是有效 JSON。'); }
}

function requireMid(value) {
  const mid = String(value || '').trim();
  if (!/^\d{1,20}$/.test(mid)) throw new Error('请输入有效的纯数字 UID。');
  return mid;
}

function requireAbsoluteDir(value) {
  const outputDir = String(value || '').trim();
  if (!path.isAbsolute(outputDir)) throw new Error('下载目录必须是绝对路径。');
  return outputDir;
}

function requireBiliCookie(value) {
  const cookie = String(value || '').trim();
  const required = ['SESSDATA', 'buvid3'];
  const missing = required.filter((name) => !new RegExp(`(?:^|;\\s*)${name}=`, 'i').test(cookie));
  if (missing.length) throw new Error(`请粘贴浏览器中完整的 B 站 Cookie；缺少 ${missing.join('、')}。请勿只复制单个 SESSDATA。`);
  if (cookie.length > 20000) throw new Error('Cookie 内容过长。');
  return cookie;
}

function collectionTimestamp(value, boundary) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) throw new Error('采集日期需使用 YYYY-MM-DD 格式。');
  const date = new Date(`${raw}T${boundary === 'end' ? '23:59:59.999' : '00:00:00.000'}`);
  if (Number.isNaN(date.valueOf())) throw new Error('采集日期无效。');
  return date.valueOf();
}

function normalizeScanOptions(body = {}) {
  const source = Array.isArray(body.scope) ? body.scope.map(String) : [];
  const scope = [...new Set(source.filter((type) => RESOURCE_TYPES.has(type)))];
  if (!scope.length) throw new Error('请至少选择一种采集素材。');
  const dateFrom = String(body.dateFrom || '').trim();
  const dateTo = String(body.dateTo || '').trim();
  const requestedStartAt = collectionTimestamp(dateFrom, 'start');
  const endAt = collectionTimestamp(dateTo, 'end');
  const incrementalAfter = String(body.incrementalAfter || '').trim();
  const incrementalTimestamp = incrementalAfter ? Date.parse(incrementalAfter) : null;
  if (incrementalAfter && !Number.isFinite(incrementalTimestamp)) throw new Error('历史任务的结束时间无效，请重新载入历史记录。');
  const startAt = Math.max(requestedStartAt || 0, incrementalTimestamp ? incrementalTimestamp + 1 : 0) || null;
  if (startAt && endAt && startAt > endAt) throw new Error('开始日期不能晚于结束日期。');
  return {
    scope, sort: body.sort === 'oldest' ? 'oldest' : 'newest',
    dateFrom, dateTo, startAt, endAt, incrementalAfter: incrementalTimestamp ? new Date(incrementalTimestamp).toISOString() : '',
    commentPages: Math.max(1, Math.min(Number(body.commentPages) || 1, 10)),
    commentImageLimit: Math.max(1, Math.min(Number(body.commentImageLimit) || 500, 5000)),
    scanSpeed: ['low', 'medium', 'high'].includes(body.scanSpeed) ? body.scanSpeed : 'medium',
    customParallel: body.customParallel === true,
    parallel: body.customParallel === true ? Math.max(1, Math.min(Number(body.parallel) || 2, 3)) : 1
  };
}

function emptyScan(mid, limit) {
  return {
    profile: { mid: String(mid), name: `UID ${mid}`, face: null, sign: '', level: 0 }, items: [],
    counts: { image: 0, article_image: 0, comment_image: 0, video: 0, link: 0 }, warnings: [],
    scanned: { dynamics: 0, videos: 0 }, limit, cache: { hit: false }
  };
}

function appendScanEvent(job, added = []) {
  job.events.push({ version: job.version, added });
  if (job.events.length > MAX_SCAN_EVENTS) job.events.splice(0, job.events.length - MAX_SCAN_EVENTS);
}

function persistScanJob(job, added = []) {
  void scanStore.save(job, added).then(() => {
    job.persistenceFailures = 0;
  }).catch((error) => {
    job.persistenceFailures = (job.persistenceFailures || 0) + 1;
    const detail = error instanceof Error ? error.message : '未知文件系统错误。';
    const message = `本地任务保存失败（${detail}）。请检查磁盘空间和目录权限。`;
    if (!job.snapshot.warnings.includes(message)) {
      job.snapshot = { ...job.snapshot, warnings: [...job.snapshot.warnings, message] };
      job.version += 1;
      appendScanEvent(job);
      job.updatedAt = Date.now();
    }
    // Repeated write failures make pause/resume checkpoints unreliable, so stop
    // at the next scanner boundary instead of pretending the task is safe.
    if (job.persistenceFailures >= 3 && job.status === 'running') {
      job.interruptRequested = 'pause';
      job.status = 'pausing';
      job.phase = 'pausing';
    }
  });
}

function updateScanJob(job, update) {
  if (job.interruptRequested) return;
  const next = { ...job.snapshot, ...update, items: update.items || job.snapshot.items };
  const existingIds = new Set(job.snapshot.items.map((item) => item.id));
  const added = next.items.filter((item) => !existingIds.has(item.id));
  job.snapshot = next;
  job.phase = update.phase || job.phase;
  job.version += 1;
  appendScanEvent(job, added);
  job.updatedAt = Date.now();
  latestScan = job.snapshot;
  persistScanJob(job, added);
}

function publicScanJob(job, afterVersion = 0) {
  const firstEventVersion = job.events[0]?.version;
  const canServeDelta = afterVersion > 0 && (afterVersion >= job.version || (firstEventVersion !== undefined && afterVersion >= firstEventVersion - 1));
  const added = afterVersion === 0 || !canServeDelta ? job.snapshot.items : job.events.filter((event) => event.version > afterVersion).flatMap((event) => event.added);
  return {
    id: job.id, status: job.status, version: job.version, phase: job.phase,
    progress: { ...job.snapshot.scanned, limit: job.snapshot.limit }, profile: job.snapshot.profile,
    counts: job.snapshot.counts, warnings: job.snapshot.warnings, cache: job.snapshot.cache,
    items: added, complete: ['completed', 'paused', 'stopped', 'failed'].includes(job.status), error: job.error || '',
    options: job.options, canResume: ['paused', 'stopped', 'failed'].includes(job.status), updatedAt: job.updatedAt,
    completedAt: job.completedAt || null, retryOf: job.retryOf || '', hasRetryableFailures: job.status === 'failed' || Boolean(job.snapshot.warnings?.length),
    resync: afterVersion > 0 && !canServeDelta
  };
}

function runScanJob(job, scanCookie, cacheKey) {
  job.status = 'running';
  job.phase = 'starting';
  job.interruptRequested = '';
  job.error = '';
  job.updatedAt = Date.now();
  persistScanJob(job);
  void scanCreator(job.mid, job.snapshot.limit, scanCookie, {
    ...job.options, seedItems: job.snapshot.items, checkpoint: job.checkpoint,
    onProgress: (progress) => updateScanJob(job, progress),
    onCheckpoint: (checkpoint) => {
      job.checkpoint = { ...job.checkpoint, ...checkpoint };
      job.updatedAt = Date.now();
      persistScanJob(job);
    },
    shouldCancel: () => Boolean(job.interruptRequested)
  }).then((result) => {
    if (job.interruptRequested) return;
    const complete = { ...result, phase: 'completed', cache: { hit: false, expiresAt: Date.now() + SCAN_CACHE_TTL } };
    scanCache.set(cacheKey, { createdAt: Date.now(), result: complete });
    job.status = 'completed';
    job.completedAt = Date.now();
    job.checkpoint = {};
    updateScanJob(job, complete);
  }).catch((error) => {
    if (job.interruptRequested || error?.code === 'SCAN_CANCELLED') {
      job.status = job.interruptRequested === 'pause' ? 'paused' : 'stopped';
      job.phase = job.status;
      job.version += 1;
      appendScanEvent(job);
      job.updatedAt = Date.now();
      persistScanJob(job);
      return;
    }
    job.status = 'failed';
    job.error = error instanceof Error ? error.message : '扫描失败。';
    job.phase = 'failed';
    job.version += 1;
    appendScanEvent(job);
    job.updatedAt = Date.now();
    persistScanJob(job);
  });
}

function createScanJob(mid, limit, scanCookie, cacheKey, options, sourceJob = null) {
  for (const [id, existing] of scanJobs) if (Date.now() - existing.createdAt > SCAN_JOB_TTL) scanJobs.delete(id);
  const job = {
    id: `scan_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    mid, options, status: 'running', phase: 'starting', version: 0, events: [], error: '', interruptRequested: '', createdAt: Date.now(), updatedAt: Date.now(),
    checkpoint: { dynamics: { offset: '', loaded: 0 }, videos: { page: 1, loaded: 0 } }, snapshot: emptyScan(mid, limit), retryOf: sourceJob?.id || ''
  };
  if (sourceJob) {
    job.snapshot = {
      ...emptyScan(mid, limit), profile: sourceJob.snapshot.profile, items: sourceJob.snapshot.items,
      counts: sourceJob.snapshot.counts, warnings: [], scanned: { dynamics: 0, videos: 0 }
    };
  }
  scanJobs.set(job.id, job);
  latestScan = job.snapshot;
  const cached = scanCache.get(cacheKey);
  if (cached && Date.now() - cached.createdAt < SCAN_CACHE_TTL) {
    job.status = 'completed';
    job.completedAt = Date.now();
    updateScanJob(job, { ...cached.result, phase: 'completed', cache: { hit: true, expiresAt: cached.createdAt + SCAN_CACHE_TTL } });
    persistScanJob(job);
    return job;
  }
  runScanJob(job, scanCookie, cacheKey);
  return job;
}

function resolveThumbnail(jobId, resourceId) {
  const job = scanJobs.get(jobId);
  if (!job) throw new Error('扫描任务已过期，请重新扫描。');
  const url = resourceId === 'profile'
    ? job.snapshot.profile?.face
    : job.snapshot.items.find((item) => item.id === resourceId)?.thumbnail;
  if (!url) throw new Error('未找到缩略图资源。');
  const host = new URL(url).hostname.toLowerCase();
  if (!host.endsWith('.hdslb.com') && !host.endsWith('.bilivideo.com')) throw new Error('不支持的缩略图来源。');
  return url;
}

async function serveThumbnail(res, jobId, resourceId) {
  const source = resolveThumbnail(jobId, resourceId);
  const response = await fetch(source, { headers: { Referer: 'https://www.bilibili.com/', 'User-Agent': 'Mozilla/5.0' } });
  if (!response.ok || !response.body) throw new Error(`缩略图请求失败：HTTP ${response.status}`);
  res.writeHead(200, {
    'Content-Type': response.headers.get('content-type') || 'image/jpeg',
    'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff'
  });
  Readable.fromWeb(response.body).pipe(res);
}

async function serveFile(req, res, pathname) {
  const requested = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const filename = path.resolve(publicDir, requested);
  if (!filename.startsWith(publicDir + path.sep) && filename !== path.join(publicDir, 'index.html')) {
    json(res, 403, { error: '无效文件路径。' });
    return;
  }
  try {
    const info = await stat(filename);
    if (!info.isFile()) throw new Error('not file');
    const data = await readFile(filename);
    res.writeHead(200, { 'Content-Type': mimeTypes[path.extname(filename)] || 'application/octet-stream' });
    res.end(data);
  } catch {
    json(res, 404, { error: '未找到页面资源。' });
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  try {
    if (req.method === 'GET' && url.pathname === '/api/scan-jobs') {
      const jobs = [...scanJobs.values()]
        .sort((left, right) => (right.updatedAt || 0) - (left.updatedAt || 0))
        .slice(0, 30)
        .map((job) => ({ id: job.id, mid: job.mid, status: job.status, phase: job.phase, createdAt: job.createdAt, updatedAt: job.updatedAt, completedAt: job.completedAt || null, canResume: ['paused', 'stopped', 'failed'].includes(job.status), hasRetryableFailures: job.status === 'failed' || Boolean(job.snapshot.warnings?.length), counts: job.snapshot.counts, progress: { ...job.snapshot.scanned, limit: job.snapshot.limit }, options: job.options }));
      json(res, 200, { jobs });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/scan-history') {
      const history = [...scanJobs.values()]
        .sort((left, right) => (right.completedAt || right.updatedAt || 0) - (left.completedAt || left.updatedAt || 0))
        .slice(0, 30)
        .map((job) => ({
          id: job.id, mid: job.mid, name: job.snapshot.profile?.name || `UID ${job.mid}`, status: job.status,
          limit: job.snapshot.limit, options: job.options, createdAt: job.createdAt, updatedAt: job.updatedAt,
          completedAt: job.completedAt || (job.status === 'completed' ? job.updatedAt : null), counts: job.snapshot.counts,
          itemCount: job.snapshot.items.length, hasRetryableFailures: job.status === 'failed' || Boolean(job.snapshot.warnings?.length)
        }));
      json(res, 200, { history });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/scan') {
      const body = await bodyOf(req);
      const mid = requireMid(body.mid);
      const limit = Math.max(10, Math.min(Number(body.limit) || 200, 5000));
      const scanCookie = requireBiliCookie(body.scanCookie);
      const options = normalizeScanOptions(body);
      const cookieFingerprint = createHash('sha256').update(scanCookie).digest('hex').slice(0, 16);
      const cacheKey = `${mid}:${limit}:${cookieFingerprint}:${JSON.stringify(options)}`;
      const job = createScanJob(mid, limit, scanCookie, cacheKey, options);
      json(res, 202, { job: publicScanJob(job) });
      return;
    }

    if (req.method === 'GET' && url.pathname.startsWith('/api/scan-jobs/')) {
      const job = scanJobs.get(url.pathname.slice('/api/scan-jobs/'.length));
      if (!job) { json(res, 404, { error: '未找到扫描任务。' }); return; }
      const after = Math.max(0, Number(url.searchParams.get('after')) || 0);
      json(res, 200, { job: publicScanJob(job, after) });
      return;
    }

    if (req.method === 'POST' && url.pathname.startsWith('/api/scan-jobs/') && (url.pathname.endsWith('/pause') || url.pathname.endsWith('/cancel'))) {
      const suffix = url.pathname.endsWith('/pause') ? '/pause' : '/cancel';
      const jobId = url.pathname.slice('/api/scan-jobs/'.length, -suffix.length);
      const job = scanJobs.get(jobId);
      if (!job) { json(res, 404, { error: '未找到扫描任务。' }); return; }
      if (job.status === 'running') {
        job.interruptRequested = suffix === '/pause' ? 'pause' : 'stop';
        job.status = 'pausing';
        job.phase = suffix === '/pause' ? 'pausing' : 'stopping';
        job.updatedAt = Date.now();
        persistScanJob(job);
      }
      json(res, 200, { job: publicScanJob(job) });
      return;
    }

    if (req.method === 'POST' && url.pathname.startsWith('/api/scan-jobs/') && url.pathname.endsWith('/resume')) {
      const jobId = url.pathname.slice('/api/scan-jobs/'.length, -'/resume'.length);
      const job = scanJobs.get(jobId);
      if (!job) { json(res, 404, { error: '未找到扫描任务。' }); return; }
      if (!['paused', 'stopped', 'failed'].includes(job.status)) throw new Error('当前任务不需要恢复。');
      const body = await bodyOf(req);
      const scanCookie = requireBiliCookie(body.scanCookie);
      const cookieFingerprint = createHash('sha256').update(scanCookie).digest('hex').slice(0, 16);
      const cacheKey = `${job.mid}:${job.snapshot.limit}:${cookieFingerprint}:${JSON.stringify(job.options)}`;
      runScanJob(job, scanCookie, cacheKey);
      json(res, 202, { job: publicScanJob(job) });
      return;
    }

    if (req.method === 'POST' && url.pathname.startsWith('/api/scan-jobs/') && url.pathname.endsWith('/retry')) {
      const jobId = url.pathname.slice('/api/scan-jobs/'.length, -'/retry'.length);
      const sourceJob = scanJobs.get(jobId);
      if (!sourceJob) { json(res, 404, { error: '未找到原扫描任务。' }); return; }
      const body = await bodyOf(req);
      const scanCookie = requireBiliCookie(body.scanCookie);
      const cookieFingerprint = createHash('sha256').update(scanCookie).digest('hex').slice(0, 16);
      const retryOptions = { ...sourceJob.options };
      const cacheKey = `${sourceJob.mid}:${sourceJob.snapshot.limit}:${cookieFingerprint}:${JSON.stringify(retryOptions)}:retry:${sourceJob.id}`;
      const job = createScanJob(sourceJob.mid, sourceJob.snapshot.limit, scanCookie, cacheKey, retryOptions, sourceJob);
      json(res, 202, { job: publicScanJob(job) });
      return;
    }

    if (req.method === 'GET' && url.pathname.startsWith('/api/thumbnail/')) {
      const [, , , jobId, resourceId] = url.pathname.split('/');
      if (!jobId || !resourceId) throw new Error('无效缩略图路径。');
      await serveThumbnail(res, decodeURIComponent(jobId), decodeURIComponent(resourceId));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/download') {
      const body = await bodyOf(req);
      const scanJobId = String(body.scanJobId || '');
      const scanJob = scanJobs.get(scanJobId);
      if (!scanJob) throw new Error('当前扫描任务已过期，请重新扫描后下载。');
      const requestedIds = Array.isArray(body.ids) ? body.ids.map(String) : [];
      const chosen = scanJob.snapshot.items.filter((item) => requestedIds.includes(item.id));
      if (!chosen.length) throw new Error('没有可下载的已选资源。');
      const outputDir = requireAbsoluteDir(body.outputDir);
      const cookiesPath = String(body.cookiesPath || '').trim();
      const job = createDownloadJob(chosen, { outputDir, cookiesPath, quality: body.quality });
      json(res, 202, { job });
      return;
    }

    if (req.method === 'POST' && url.pathname.startsWith('/api/jobs/') && url.pathname.endsWith('/retry')) {
      const jobId = url.pathname.slice('/api/jobs/'.length, -'/retry'.length);
      const job = retryDownloadJob(jobId);
      json(res, 202, { job });
      return;
    }

    if (req.method === 'GET' && url.pathname.startsWith('/api/jobs/')) {
      const job = getJob(url.pathname.slice('/api/jobs/'.length));
      if (!job) { json(res, 404, { error: '未找到下载任务。' }); return; }
      json(res, 200, { job });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/health') {
      json(res, 200, { ok: true, hasScan: Boolean(latestScan) });
      return;
    }

    if (req.method === 'GET') { await serveFile(req, res, url.pathname); return; }
    json(res, 405, { error: '不支持的请求方法。' });
  } catch (error) {
    json(res, 400, { error: error instanceof Error ? error.message : '请求失败。' });
  }
});

for (const saved of await scanStore.loadAll()) {
  scanJobs.set(saved.id, { ...saved, events: [], interruptRequested: '' });
  latestScan = saved.snapshot;
}
await loadDownloadJobs();

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Bili Archive 已启动：http://127.0.0.1:${PORT}`);
});
