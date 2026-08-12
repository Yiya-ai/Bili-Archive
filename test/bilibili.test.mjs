import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isImageCandidateUrl, isWithinCollectionRange, normalizeOriginalImageUrl, scanCreator } from '../lib/bilibili.mjs';
import { configureDownloadStore, createDownloadJob, getJob, loadDownloadJobs, retryDownloadJob } from '../lib/downloads.mjs';
import { createScanStore } from '../lib/scan-store.mjs';

function response(data) {
  return new Response(JSON.stringify({ code: 0, data }), { headers: { 'Content-Type': 'application/json' } });
}

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

test('扫描使用 WBI 签名并归一化投稿视频', async () => {
  const originalFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    seen.push({ url, headers: options.headers });
    if (url.pathname === '/x/web-interface/nav') {
      return response({ wbi_img: {
        img_url: 'https://i0.hdslb.com/bfs/wbi/0123456789abcdef0123456789abcdef.png',
        sub_url: 'https://i0.hdslb.com/bfs/wbi/fedcba9876543210fedcba9876543210.png'
      } });
    }
    if (url.pathname === '/x/space/wbi/acc/info') return response({ mid: 42, name: '测试创作者', face: '', sign: '签名' });
    if (url.pathname === '/x/space/wbi/arc/search') return response({ list: { vlist: [{ bvid: 'BV1xx411c7mD', title: '测试投稿', created: 1700000000, pic: '//i0.hdslb.com/bfs/test.jpg' }] } });
    if (url.pathname === '/x/polymer/web-dynamic/v1/feed/space') return response({ items: [], has_more: false, offset: '' });
    throw new Error(`未预期请求：${url}`);
  };
  try {
    const progress = [];
    const result = await scanCreator('42', 5000, 'SESSDATA=test; buvid3=test; buvid4=test', { onProgress: (update) => progress.push(update) });
    assert.equal(result.profile.name, '测试创作者');
    assert.equal(result.counts.video, 1);
    assert.equal(result.items[0].url, 'https://www.bilibili.com/video/BV1xx411c7mD');
    assert.ok(progress.some((update) => update.phase === 'videos' && update.items.length === 1));
    assert.equal(progress.at(-1).phase, 'completed');
    const signedRequests = seen.filter(({ url }) => url.searchParams.has('w_rid'));
    assert.equal(signedRequests.length, 3);
    for (const { url, headers } of signedRequests) {
      assert.ok(url.searchParams.get('wts'));
      assert.match(url.searchParams.get('w_rid') || '', /^[a-f0-9]{32}$/);
      assert.equal(headers.Cookie, 'SESSDATA=test; buvid3=test; buvid4=test');
    }
    const dynamicRequest = signedRequests.find(({ url }) => url.pathname === '/x/polymer/web-dynamic/v1/feed/space');
    const videosRequest = signedRequests.find(({ url }) => url.pathname === '/x/space/wbi/arc/search');
    assert.equal(dynamicRequest.url.searchParams.get('dm_img_list'), '[]');
    assert.equal(videosRequest.url.searchParams.get('web_location'), '1550101');
  } finally { globalThis.fetch = originalFetch; }
});

test('原图地址归一化仅移除 B 站 CDN 的处理后缀', () => {
  assert.deepEqual(
    normalizeOriginalImageUrl('https://i0.hdslb.com/bfs/archive/picture.jpg@480w_270h_1c.webp'),
    { url: 'https://i0.hdslb.com/bfs/archive/picture.jpg', confidence: 'confirmed' }
  );
  assert.deepEqual(
    normalizeOriginalImageUrl('https://example.test/image.jpg@480w_270h'),
    { url: 'https://example.test/image.jpg@480w_270h', confidence: 'unknown' }
  );
});

test('B 站 CDN 的媒体视频地址不会被归入图片下载队列', () => {
  assert.equal(isImageCandidateUrl('https://i0.hdslb.com/bfs/archive/cover.jpg@480w_270h.webp'), true);
  assert.equal(isImageCandidateUrl('https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/12/34/video.mp4'), false);
  assert.equal(isImageCandidateUrl('https://i0.hdslb.com/bfs/archive/animated.m4s'), false);
});

test('采集日期范围同时支持明确日期和上次结束的精确时间', () => {
  const options = { startAt: Date.parse('2026-08-01T12:00:00Z'), endAt: Date.parse('2026-08-03T23:59:59Z') };
  assert.equal(isWithinCollectionRange('2026-08-01T11:59:59Z', options), false);
  assert.equal(isWithinCollectionRange('2026-08-01T12:00:00Z', options), true);
  assert.equal(isWithinCollectionRange('2026-08-03T23:59:59Z', options), true);
  assert.equal(isWithinCollectionRange('2026-08-04T00:00:00Z', options), false);
});

test('扫描存储采用资源增量日志并可从磁盘恢复', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'bili-archive-scan-store-'));
  try {
    const store = createScanStore(root);
    const job = {
      id: 'scan-test', status: 'paused', phase: 'paused', version: 3, error: '', createdAt: 1, updatedAt: 2,
      mid: '42', options: { scope: ['image'] }, checkpoint: { dynamics: { loaded: 1 } },
      snapshot: { limit: 200, items: [{ id: 'image-one', type: 'image' }], counts: { image: 1 }, warnings: [], scanned: { dynamics: 1, videos: 0 } }
    };
    await store.save(job, job.snapshot.items);
    const meta = JSON.parse(await readFile(path.join(root, '.bili-archive-data', 'jobs', job.id, 'meta.json'), 'utf8'));
    const items = await readFile(path.join(root, '.bili-archive-data', 'jobs', job.id, 'items.jsonl'), 'utf8');
    assert.deepEqual(meta.snapshot.items, []);
    assert.match(items, /image-one/);
    const [restored] = await store.loadAll();
    assert.deepEqual(restored.snapshot.items, job.snapshot.items);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('界面和服务端均允许最多扫描 5000 条，并启用本地缓存', async () => {
  const [page, server, app] = await Promise.all([
    readFile(new URL('../public/index.html', import.meta.url), 'utf8'),
    readFile(new URL('../server.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../public/app.js', import.meta.url), 'utf8')
  ]);
  assert.match(page, /max="5000"/);
  assert.match(page, /id="scan-cookie"[^>]*required/);
  assert.match(server, /Math\.min\(Number\(body\.limit\) \|\| 200, 5000\)/);
  assert.match(server, /SCAN_CACHE_TTL = 15 \* 60 \* 1000/);
  assert.match(server, /server\.listen\(PORT, '127\.0\.0\.1'/);
  assert.match(server, /\/api\/scan-jobs\//);
  assert.match(server, /\/api\/thumbnail\//);
  assert.match(server, /scanJob\.snapshot\.items/);
  assert.match(page, /scan-live/);
  assert.match(page, /id="pagination"/);
  assert.match(app, /pageSize: 24/);
  assert.match(app, /function renderPagination/);
  const scanner = await readFile(new URL('../lib/bilibili.mjs', import.meta.url), 'utf8');
  assert.match(scanner, /REQUEST_GAP_MIN_MS = 1000/);
  assert.match(scanner, /REQUEST_GAP_MAX_MS = 10000/);
});

test('实现素材范围、可恢复任务与原图完整性保护', async () => {
  const [page, app, server, downloads, store, scanner, startBat, startPs, startSh, startCommand, packageJson, styles, readme, systemDoc] = await Promise.all([
    readFile(new URL('../public/index.html', import.meta.url), 'utf8'),
    readFile(new URL('../public/app.js', import.meta.url), 'utf8'),
    readFile(new URL('../server.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../lib/downloads.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../lib/scan-store.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../lib/bilibili.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../start.bat', import.meta.url), 'utf8'),
    readFile(new URL('../start.ps1', import.meta.url), 'utf8'),
    readFile(new URL('../start.sh', import.meta.url), 'utf8'),
    readFile(new URL('../start.command', import.meta.url), 'utf8'),
    readFile(new URL('../package.json', import.meta.url), 'utf8'),
    readFile(new URL('../public/styles.css', import.meta.url), 'utf8'),
    readFile(new URL('../README.md', import.meta.url), 'utf8'),
    readFile(new URL('../SYSTEM_FUNCTIONS_AND_LOGIC.md', import.meta.url), 'utf8')
  ]);
  assert.match(page, /value="comment_image"/);
  assert.match(page, /id="sort"/);
  assert.match(page, /id="pause-scan"/);
  assert.match(page, /id="resume-scan"/);
  assert.match(page, /name="scan-speed"/);
  assert.match(page, /id="date-from"/);
  assert.match(page, /id="incremental-last"/);
  assert.match(page, /id="scan-history"/);
  assert.match(page, /id="custom-parallel"/);
  assert.match(page, /id="theme-select"/);
  assert.match(page, /class="field-label">B 站 UID/);
  assert.match(page, /class="field-label">扫描上限/);
  assert.match(page, /class="workflow-steps"/);
  assert.match(page, /class="advanced-settings"/);
  assert.match(page, /class="scan-submit"/);
  assert.match(app, /\/resume/);
  assert.match(app, /function loadSavedTasks/);
  assert.match(app, /themeStorageKey/);
  assert.match(app, /function applyTheme/);
  assert.match(server, /normalizeScanOptions/);
  assert.match(server, /\/pause/);
  assert.match(server, /\/resume/);
  assert.match(server, /createScanStore/);
  assert.match(server, /\/api\/scan-history/);
  assert.match(server, /endsWith\('\/retry'\)/);
  assert.match(server, /incrementalAfter/);
  assert.match(server, /scanSpeed/);
  assert.match(server, /customParallel/);
  assert.match(downloads, /item\.originalUrl \|\| item\.url/);
  assert.match(downloads, /\.part/);
  assert.match(downloads, /content-range/);
  assert.match(downloads, /manifest\.jsonl/);
  assert.match(store, /atomicJson/);
  assert.doesNotMatch(store, /SESSDATA|scanCookie|Cookie/);
  assert.match(scanner, /SPEED_PROFILES/);
  assert.match(scanner, /processRequestLimiter = createLimiter\(3\)/);
  assert.match(scanner, /customParallel \? Math\.max\(1, Math\.min\(Number\(options\.parallel\) \|\| 2, 3\)\) : 1/);
  assert.match(startBat, /Node\.js 18 or newer/);
  assert.match(startBat, /npm\.cmd start/);
  assert.match(startPs, /npm\.cmd start/);
  assert.match(startSh, /Node\.js 18/);
  assert.match(startSh, /exec node server\.mjs/);
  assert.match(startCommand, /bash \.\/start\.sh/);
  assert.match(packageJson, /"verify"/);
  assert.match(readme, /bash start\.sh/);
  assert.match(readme, /Windows \/ macOS \/ Linux/);
  assert.match(readme, /SYSTEM_FUNCTIONS_AND_LOGIC\.md/);
  assert.match(systemDoc, /## 3\. 扫描模块/);
  assert.match(systemDoc, /## 5\. 下载模块/);
  assert.match(systemDoc, /重试失败项/);
  assert.match(systemDoc, /127\.0\.0\.1:4317/);
  assert.match(styles, /Workflow-first layout/);
  assert.match(styles, /@media \(max-width:760px\)/);
  assert.match(styles, /data-theme="forest"/);
  assert.match(styles, /data-theme="violet"/);
  assert.match(styles, /data-theme="light"/);
  assert.match(styles, /Theme refinement/);
  assert.match(styles, /--surface-strong/);
  assert.match(styles, /theme-swatch/);
  assert.match(styles, /Typography refinement/);
  assert.match(styles, /--font-sans/);
  assert.match(styles, /--font-mono/);
  assert.match(styles, /\.card-body h3 \{ font-size:15px/);
  assert.match(styles, /grid-template-columns:minmax\(0,640px\) 132px/);
  assert.match(styles, /grid-template-rows:auto 48px/);
  assert.match(styles, /height:48px/);
  assert.match(styles, /\.scan-target-grid #limit \{ grid-column:auto/);
  assert.match(styles, /--module-gap:16px/);
  assert.match(styles, /\.workspace \{ gap:var\(--module-gap\); margin-top:var\(--module-gap\); \}/);
  assert.match(styles, /\.results-toolbar \{ margin-bottom:var\(--module-gap\); \}/);
  assert.match(app, /downloadInProgress/);
  assert.match(app, /terminalDownloadMessage/);
  assert.match(app, /finishDownloadSelection/);
  assert.match(app, /failureDetailsHtml/);
  assert.match(app, /retryFailedDownload/);
  assert.match(app, /loadScanHistory/);
  assert.match(app, /loadHistorySettings/);
  assert.match(app, /retryFailedScan/);
  assert.match(downloads, /下载结束：\$\{job\.completed\} 项已保存/);
  assert.match(downloads, /export function retryDownloadJob/);
  assert.match(server, /\/api\/jobs\//);
  assert.match(server, /retryDownloadJob/);
});

test('下载任务完成后清空当前文件并给出明确完成说明', async () => {
  const outputDir = await mkdtemp(path.join(tmpdir(), 'bili-archive-download-test-'));
  try {
    const job = createDownloadJob([{ id: 'link-test', type: 'link', title: '测试链接', url: 'https://example.test/resource' }], { outputDir, cookiesPath: '', quality: 'best' });
    let current = getJob(job.id);
    for (let attempt = 0; current && !['completed', 'completed_with_errors', 'failed'].includes(current.status) && attempt < 30; attempt += 1) {
      await wait(25);
      current = getJob(job.id);
    }
    assert.equal(current?.status, 'completed');
    assert.equal(current?.current, '');
    assert.equal(current?.detail, '下载结束：1 项已保存。');
  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }
});

test('失败下载仅重试失败资源，并保留已完成资源不重复处理', async () => {
  const outputDir = await mkdtemp(path.join(tmpdir(), 'bili-archive-retry-test-'));
  try {
    const original = createDownloadJob([{ id: 'bad-image', type: 'image', title: '无效图片', url: 'not-a-valid-url' }], { outputDir, cookiesPath: '', quality: 'best' });
    let failed = getJob(original.id);
    for (let attempt = 0; failed && !['completed', 'completed_with_errors', 'failed'].includes(failed.status) && attempt < 30; attempt += 1) {
      await wait(25);
      failed = getJob(original.id);
    }
    assert.equal(failed?.status, 'completed_with_errors');
    assert.equal(failed?.failed, 1);
    assert.match(failed?.results[0]?.error || '', /图片|URL|url/i);

    const retry = retryDownloadJob(original.id);
    assert.notEqual(retry.id, original.id);
    assert.equal(retry.total, 1);
    let retried = getJob(retry.id);
    for (let attempt = 0; retried && !['completed', 'completed_with_errors', 'failed'].includes(retried.status) && attempt < 30; attempt += 1) {
      await wait(25);
      retried = getJob(retry.id);
    }
    assert.equal(retried?.status, 'completed_with_errors');
    assert.equal(retried?.failed, 1);
  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }
});

test('下载任务会持久化可恢复的结果，而不保存 Cookie 内容', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'bili-archive-download-state-'));
  const outputDir = path.join(root, 'output');
  configureDownloadStore(root);
  try {
    const job = createDownloadJob([{ id: 'persist-bad', type: 'image', title: '无效图片', url: 'not-a-valid-url' }], { outputDir, cookiesPath: '/tmp/cookies.txt', quality: 'best' });
    let current = getJob(job.id);
    for (let attempt = 0; current && !['completed', 'completed_with_errors', 'failed'].includes(current.status) && attempt < 40; attempt += 1) {
      await wait(25);
      current = getJob(job.id);
    }
    const filename = path.join(root, '.bili-archive-data', 'downloads', job.id, 'manifest.json');
    const persisted = await readFile(filename, 'utf8');
    assert.match(persisted, /persist-bad/);
    assert.doesNotMatch(persisted, /cookies\.txt/);
    assert.doesNotMatch(persisted, /SESSDATA=/);
    const loaded = await loadDownloadJobs();
    assert.ok(loaded.some((entry) => entry.id === job.id));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
