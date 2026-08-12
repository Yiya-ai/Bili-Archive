import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';

const jobs = new Map();
const jobContexts = new Map();
let downloadJobsDir = '';
const writeQueues = new Map();

function publicDownloadJob(job) {
  const context = jobContexts.get(job.id) || { selected: [], options: {} };
  return {
    id: job.id, status: job.status, total: job.total, completed: job.completed, failed: job.failed,
    current: job.current, detail: job.detail, results: job.results, createdAt: job.createdAt, updatedAt: job.updatedAt,
    // Keep retry metadata but never persist a user-specific local file path.
    // Video retries after a restart will ask the user to provide it again.
    selected: context.selected, options: { ...context.options, cookiesPath: '' }
  };
}

function enqueueWrite(jobId, work) {
  const previous = writeQueues.get(jobId) || Promise.resolve();
  const next = previous.catch(() => {}).then(work);
  const tracked = next.finally(() => {
    if (writeQueues.get(jobId) === tracked) writeQueues.delete(jobId);
  });
  writeQueues.set(jobId, tracked);
  return tracked;
}

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function atomicJson(filename, value) {
  const serialized = JSON.stringify(value);
  const temporary = `${filename}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, serialized, 'utf8');
  let lastError;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await rename(temporary, filename);
      return;
    } catch (error) {
      lastError = error;
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error?.code) || attempt === 3) break;
      await sleep(40 * (attempt + 1));
    }
  }
  // This per-job write is already serialized. If Windows briefly locks the
  // destination (Defender/indexing/cloud sync), keep the task recoverable by
  // replacing it through the same queue rather than surfacing a false failure.
  if (['EPERM', 'EACCES', 'EBUSY'].includes(lastError?.code)) {
    await writeFile(filename, serialized, 'utf8');
    await unlink(temporary).catch(() => {});
    return;
  }
  await unlink(temporary).catch(() => {});
  throw lastError;
}

async function persistDownloadJob(job) {
  if (!downloadJobsDir) return;
  return enqueueWrite(job.id, async () => {
    const directory = path.join(downloadJobsDir, job.id);
    await mkdir(directory, { recursive: true });
    await atomicJson(path.join(directory, 'manifest.json'), publicDownloadJob(job));
  });
}

function scheduleDownloadSave(job) {
  void persistDownloadJob(job).catch((error) => {
    const detail = error instanceof Error ? error.message : '未知文件系统错误。';
    job.detail = `下载任务状态保存失败：${detail}`;
    job.updatedAt = Date.now();
  });
}

function redactDetail(value) {
  return String(value || '')
    .replace(/https?:\/\/[^\s]+/gi, '[已隐藏 URL]')
    .replace(/(SESSDATA|bili_jct|buvid3|buvid4)=([^;\s]+)/gi, '$1=[已隐藏]');
}

function safeName(value, fallback = 'untitled') {
  return String(value || fallback).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 96) || fallback;
}

function extensionFrom(url, fallback) {
  try {
    const ext = path.extname(new URL(url).pathname).toLowerCase();
    return /^\.(jpg|jpeg|png|webp|gif|avif|bmp)$/.test(ext) ? ext : fallback;
  } catch { return fallback; }
}

async function ensureDir(directory) {
  await mkdir(directory, { recursive: true });
  const info = await stat(directory);
  if (!info.isDirectory()) throw new Error('下载路径不是目录。');
}

async function hashFile(filename) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

async function downloadImage(item, baseDir) {
  const directory = path.join(baseDir, item.type === 'article_image' ? 'article-images' : item.type === 'comment_image' ? 'comment-images' : 'images');
  await ensureDir(directory);
  const source = item.originalUrl || item.url;
  const filename = `${safeName(item.title)}_${item.id}${extensionFrom(source, '.jpg')}`;
  const destination = path.join(directory, filename);
  try {
    const completed = await stat(destination);
    if (completed.size > 0) return { destination, bytes: completed.size, sha256: null, originalUrl: source, reused: true };
  } catch { /* A missing final file is expected for a new download. */ }
  const partial = `${destination}.part`;
  let partialSize = 0;
  try { partialSize = (await stat(partial)).size; } catch { /* Start from zero. */ }
  const requestHeaders = { Referer: 'https://www.bilibili.com/', 'User-Agent': 'Mozilla/5.0' };
  if (partialSize > 0) requestHeaders.Range = `bytes=${partialSize}-`;
  const response = await fetch(source, { headers: requestHeaders });
  if (!response.ok || !response.body) throw new Error(`图片请求失败：HTTP ${response.status}`);
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (!contentType.startsWith('image/')) {
    throw new Error(`图片响应类型无效：${contentType || '未提供 Content-Type'}。`);
  }
  const append = partialSize > 0 && response.status === 206;
  const startAt = append ? partialSize : 0;
  await pipeline(Readable.fromWeb(response.body), createWriteStream(partial, { flags: append ? 'a' : 'w' }));
  const received = (await stat(partial)).size;
  const rangeTotal = response.headers.get('content-range')?.match(/\/(\d+)$/)?.[1];
  const length = Number(response.headers.get('content-length'));
  const expected = rangeTotal ? Number(rangeTotal) : Number.isFinite(length) && length >= 0 ? startAt + length : null;
  if (expected !== null && received !== expected) throw new Error(`图片不完整：预期 ${expected} 字节，实际 ${received} 字节。`);
  await rename(partial, destination);
  return { destination, bytes: received, sha256: await hashFile(destination), originalUrl: source, reused: false };
}

async function appendManifest(baseDir, entry) {
  await appendFile(path.join(baseDir, 'manifest.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, 'utf8');
}

async function saveLink(item, baseDir) {
  const directory = path.join(baseDir, 'links');
  await ensureDir(directory);
  const filename = `${safeName(item.title)}_${item.id}.url`;
  const target = path.join(directory, filename);
  const { writeFile } = await import('node:fs/promises');
  await writeFile(target, `[InternetShortcut]\r\nURL=${item.url}\r\n`, 'utf8');
  return target;
}

async function downloadVideo(item, baseDir, options, onOutput) {
  if (options.cookiesPath && !existsSync(options.cookiesPath)) throw new Error('Cookies 文件路径不存在。');
  const directory = path.join(baseDir, 'videos');
  await ensureDir(directory);
  const format = options.quality === 'best' ? 'bestvideo*+bestaudio/best' : options.quality === '720' ? 'best[height<=720]/best' : 'best[height<=1080]/best';
  const args = ['--no-playlist', '--newline', '--no-progress', '--merge-output-format', 'mp4', '-f', format,
    '-o', path.join(directory, '%(upload_date)s_%(title).80B [%(id)s].%(ext)s')];
  if (options.cookiesPath) args.push('--cookies', options.cookiesPath);
  args.push(item.url);
  await new Promise((resolve, reject) => {
    const child = spawn('yt-dlp', args, { windowsHide: true });
    child.stdout.on('data', (buffer) => onOutput(buffer.toString().trim()));
    child.stderr.on('data', (buffer) => onOutput(buffer.toString().trim()));
    child.on('error', (error) => reject(error.code === 'ENOENT' ? new Error('未找到 yt-dlp。请安装并加入 PATH 后再下载视频。') : error));
    child.on('close', (code) => code === 0 ? resolve() : reject(new Error(`yt-dlp 退出码：${code}`)));
  });
  return directory;
}

async function execute(job, selected, options) {
  try {
    await ensureDir(options.outputDir);
    job.status = 'running';
    job.updatedAt = Date.now();
    await persistDownloadJob(job);
    const queue = [...selected];
    const workers = Array.from({ length: Math.min(3, queue.length) }, async () => {
      while (queue.length) {
        const item = queue.shift();
        if (!item) continue;
        job.current = item.title;
        job.updatedAt = Date.now();
        scheduleDownloadSave(job);
        try {
          let saved;
          if (item.type === 'video') saved = await downloadVideo(item, options.outputDir, options, (line) => { job.detail = redactDetail(line).slice(-180); });
          else if (item.type === 'link') saved = await saveLink(item, options.outputDir);
          else saved = await downloadImage(item, options.outputDir);
          job.completed += 1;
          job.results.push({ id: item.id, status: 'done', saved: typeof saved === 'string' ? saved : saved.destination, bytes: saved?.bytes || null, sha256: saved?.sha256 || null });
          await appendManifest(options.outputDir, { id: item.id, type: item.type, status: 'done', saved: typeof saved === 'string' ? saved : saved.destination, originalUrl: saved?.originalUrl || item.originalUrl || item.url, bytes: saved?.bytes || null, sha256: saved?.sha256 || null });
        } catch (error) {
          job.failed += 1;
          const message = redactDetail(error instanceof Error ? error.message : '下载失败。').slice(-240);
          job.results.push({ id: item.id, status: 'failed', error: message });
          await appendManifest(options.outputDir, { id: item.id, type: item.type, status: 'failed', originalUrl: item.originalUrl || item.url, error: message });
        }
        job.updatedAt = Date.now();
        await persistDownloadJob(job);
      }
    });
    await Promise.all(workers);
    job.status = job.failed ? 'completed_with_errors' : 'completed';
    job.current = '';
    job.detail = job.failed ? `下载结束：${job.completed} 项完成，${job.failed} 项失败。` : `下载结束：${job.completed} 项已保存。`;
  } catch (error) {
    job.status = 'failed';
    job.detail = error instanceof Error ? error.message : '下载任务失败。';
  } finally {
    job.updatedAt = Date.now();
    await persistDownloadJob(job).catch((error) => {
      const detail = error instanceof Error ? error.message : '未知文件系统错误。';
      job.detail = `${job.detail}（状态保存失败：${detail}）`;
    });
  }
}

export function createDownloadJob(selected, options) {
  const job = {
    id: `job_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    status: 'queued', total: selected.length, completed: 0, failed: 0,
    current: '', detail: '', results: [], createdAt: Date.now(), updatedAt: Date.now()
  };
  jobs.set(job.id, job);
  jobContexts.set(job.id, { selected: [...selected], options: { ...options } });
  scheduleDownloadSave(job);
  void execute(job, selected, options);
  return job;
}

export function getJob(id) { return jobs.get(id) || null; }

export function retryDownloadJob(id) {
  const job = getJob(id);
  const context = jobContexts.get(id);
  if (!job || !context) throw new Error('原下载任务已过期，无法重试。');
  if (!['completed_with_errors', 'failed'].includes(job.status)) throw new Error('仅已结束且存在失败项的任务可以重试。');
  const failedIds = new Set(job.results.filter((result) => result.status === 'failed').map((result) => result.id));
  const retryItems = failedIds.size ? context.selected.filter((item) => failedIds.has(item.id)) : context.selected;
  if (!retryItems.length) throw new Error('未找到可重试的失败项目。');
  return createDownloadJob(retryItems, context.options);
}

export function configureDownloadStore(root) {
  downloadJobsDir = root ? path.join(root, '.bili-archive-data', 'downloads') : '';
}

export async function loadDownloadJobs(root) {
  if (root) configureDownloadStore(root);
  if (!downloadJobsDir) return [];
  try {
    const entries = await readdir(downloadJobsDir, { withFileTypes: true });
    const loaded = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        const directory = path.join(downloadJobsDir, entry.name);
        const raw = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
        if (!raw?.id || !Array.isArray(raw.selected) || !Array.isArray(raw.results)) continue;
        const job = {
          id: raw.id, status: raw.status, total: Number(raw.total) || raw.selected.length,
          completed: Number(raw.completed) || 0, failed: Number(raw.failed) || 0,
          current: raw.current || '', detail: raw.detail || '', results: raw.results,
          createdAt: raw.createdAt || Date.now(), updatedAt: raw.updatedAt || Date.now()
        };
        const context = { selected: raw.selected, options: raw.options || {} };
        // A child process cannot be reattached after the local service restarts.
        // Preserve completed records and make unfinished records retryable.
        if (job.status === 'queued' || job.status === 'running') {
          const terminalIds = new Set(job.results.map((result) => result.id));
          const interrupted = context.selected.filter((item) => !terminalIds.has(item.id));
          for (const item of interrupted) job.results.push({ id: item.id, status: 'failed', error: '本地服务重启，下载已中断，请重试此项目。' });
          job.failed += interrupted.length;
          job.status = job.failed ? 'completed_with_errors' : 'completed';
          job.current = '';
          job.detail = interrupted.length ? `服务重启后已保留 ${job.completed} 项完成记录；${interrupted.length} 项可重试。` : job.detail;
          job.updatedAt = Date.now();
        }
        jobs.set(job.id, job);
        jobContexts.set(job.id, context);
        loaded.push(job);
        await persistDownloadJob(job);
      } catch { /* Ignore incomplete atomic-write remnants. */ }
    }
    return loaded;
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}
