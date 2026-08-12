const state = { data: null, selected: new Set(), query: '', types: new Set(['image', 'article_image', 'comment_image', 'video', 'link']), sort: 'newest', page: 1, pageSize: 24, jobId: null, jobTimer: null, downloadInProgress: false, activeDownload: null, scanJobId: null, activeScanJobId: null, resumableScanJobId: null, scanTimer: null, scanVersion: 0, scanPolling: false, historySource: null };
const typeNames = { image: '动态图片', article_image: '专栏图片', comment_image: '评论区图片', video: '视频', link: '外链' };
const speedMessages = {
  low: '低速：每次请求随机间隔 7–10 秒，适合长时间、低干扰归档。',
  medium: '中速（默认）：每次请求随机间隔 4–6 秒，兼顾扫描效率与站点压力。',
  high: '高速：每次请求随机间隔 1–3 秒。若出现频率限制，工具会停止请求；建议优先改用中速或低速。'
};

const $ = (selector) => document.querySelector(selector);
const cards = $('#cards');
const pagination = $('#pagination');

const themeStorageKey = 'bili-archive-theme';
const supportedThemes = new Set(['midnight', 'forest', 'violet', 'light']);

function applyTheme(theme) {
  const selected = supportedThemes.has(theme) ? theme : 'midnight';
  document.body.dataset.theme = selected;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', selected === 'light' ? '#f3f7fb' : selected === 'forest' ? '#071b19' : selected === 'violet' ? '#141126' : '#07111f');
  $('#theme-select').value = selected;
  try { localStorage.setItem(themeStorageKey, selected); } catch { /* Theme persistence is optional. */ }
}

function escapeHtml(value = '') {
  return String(value).replace(/[&<>'"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[char]);
}

function formatDate(value) {
  if (!value) return '日期未知';
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? '日期未知' : new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'short', day: 'numeric' }).format(date);
}

function formatDateTime(value) {
  if (!value) return '尚无成功结束时间';
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? '时间未知' : new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

function filteredItems() {
  if (!state.data) return [];
  const needle = state.query.trim().toLocaleLowerCase();
  const direction = state.sort === 'oldest' ? 1 : -1;
  return state.data.items.filter((item) => state.types.has(item.type) && (!needle || `${item.title} ${item.description} ${item.source}`.toLocaleLowerCase().includes(needle)))
    .sort((left, right) => direction * ((left.createdAt || '').localeCompare(right.createdAt || '') || left.id.localeCompare(right.id)));
}

function pageItems(items) {
  const pages = Math.max(1, Math.ceil(items.length / state.pageSize));
  state.page = Math.min(Math.max(1, state.page), pages);
  const start = (state.page - 1) * state.pageSize;
  return { items: items.slice(start, start + state.pageSize), pages, start };
}

function icon(name) {
  const paths = {
    image: '<path d="M4 5.75A1.75 1.75 0 0 1 5.75 4h12.5A1.75 1.75 0 0 1 20 5.75v12.5A1.75 1.75 0 0 1 18.25 20H5.75A1.75 1.75 0 0 1 4 18.25zM4 16l4-4 3 3 2.5-2.5L20 19M8 9h.01"/>',
    article_image: '<path d="M6 3.75h12v16.5H6zM9 7h6M9 10h6M9 13h4M9 16h5"/>',
    comment_image: '<path d="M5 5.75A1.75 1.75 0 0 1 6.75 4h10.5A1.75 1.75 0 0 1 19 5.75v7.5A1.75 1.75 0 0 1 17.25 15H11l-3.5 3v-3H6.75A1.75 1.75 0 0 1 5 13.25zM8 8h8M8 11h5"/>',
    video: '<path d="M4 6.5A2.5 2.5 0 0 1 6.5 4h8A2.5 2.5 0 0 1 17 6.5v11a2.5 2.5 0 0 1-2.5 2.5h-8A2.5 2.5 0 0 1 4 17.5zM17 9l3-1.75v9.5L17 15zM10 9l4 3-4 3z"/>',
    link: '<path d="M10 13.5a3.5 3.5 0 0 0 5 0l2-2a3.5 3.5 0 1 0-5-5l-1.15 1.15M14 10.5a3.5 3.5 0 0 0-5 0l-2 2a3.5 3.5 0 1 0 5 5l1.15-1.15"/>'
  };
  return `<svg viewBox="0 0 24 24" aria-hidden="true">${paths[name]}</svg>`;
}

function renderProfile() {
  const profile = state.data?.profile;
  if (!profile) return;
  $('#profile').classList.remove('is-hidden');
  const avatarUrl = profile.face && state.activeScanJobId ? `/api/thumbnail/${encodeURIComponent(state.activeScanJobId)}/profile` : null;
  $('#profile').innerHTML = `
    <div class="avatar">${avatarUrl ? `<img src="${avatarUrl}" alt="${escapeHtml(profile.name)} 的头像" />` : '<span>UID</span>'}</div>
    <div class="profile-copy"><p class="eyebrow">扫描对象 · UID ${escapeHtml(profile.mid)}</p><h2>${escapeHtml(profile.name)}</h2><p>${escapeHtml(profile.sign || '该创作者未填写个性签名。')}</p></div>
    <div class="scan-meta"><span>动态扫描 <b>${state.data.scanned.dynamics}</b></span><span>投稿读取 <b>${state.data.scanned.videos}</b></span><a href="https://space.bilibili.com/${encodeURIComponent(profile.mid)}" target="_blank" rel="noreferrer">打开主页 ↗</a></div>`;
}

function renderCards() {
  const filtered = filteredItems();
  const page = pageItems(filtered);
  $('#visible-count').textContent = filtered.length;
  $('#page-summary').textContent = filtered.length ? `第 ${state.page} / ${page.pages} 页 · 显示 ${page.start + 1}–${Math.min(page.start + state.pageSize, filtered.length)} 项` : '第 0 / 0 页';
  $('#empty-state').classList.toggle('is-hidden', Boolean(state.data && filtered.length));
  if (!state.data || !filtered.length) { cards.innerHTML = ''; renderPagination(page.pages); renderSelection(); return; }
  cards.innerHTML = page.items.map((item) => {
    const selected = state.selected.has(item.id);
    const thumbnailUrl = item.thumbnail && state.activeScanJobId ? `/api/thumbnail/${encodeURIComponent(state.activeScanJobId)}/${encodeURIComponent(item.id)}` : null;
    const media = thumbnailUrl
      ? `<img src="${thumbnailUrl}" alt="${escapeHtml(item.title)}" loading="lazy" />`
      : `<div class="asset-glyph">${icon(item.type)}</div>`;
    const origin = item.url.replace(/^https?:\/\//, '').slice(0, 52);
    return `<article class="asset-card ${selected ? 'selected' : ''}" data-id="${escapeHtml(item.id)}">
      <label class="card-check"><input type="checkbox" data-select="${escapeHtml(item.id)}" ${selected ? 'checked' : ''} aria-label="选择：${escapeHtml(item.title)}" /><span></span></label>
      <div class="thumb ${item.type === 'link' ? 'link-thumb' : ''}">${media}<span class="type-badge">${icon(item.type)} ${typeNames[item.type]}</span></div>
      <div class="card-body"><p class="source">${escapeHtml(item.source)} · ${formatDate(item.createdAt)}</p><h3 title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</h3><p class="url" title="${escapeHtml(item.url)}">${escapeHtml(origin)}</p></div>
      <div class="card-footer"><a href="${escapeHtml(item.postUrl || item.url)}" target="_blank" rel="noreferrer">查看来源 ↗</a><button type="button" data-toggle="${escapeHtml(item.id)}">${selected ? '已选择' : '选择'}</button></div>
    </article>`;
  }).join('');
  renderPagination(page.pages);
  renderSelection();
}

function renderPagination(pages) {
  if (pages <= 1) { pagination.innerHTML = ''; pagination.classList.add('is-hidden'); return; }
  pagination.classList.remove('is-hidden');
  const candidates = new Set([1, pages, state.page - 2, state.page - 1, state.page, state.page + 1, state.page + 2]);
  const pageNumbers = [...candidates].filter((page) => page >= 1 && page <= pages).sort((left, right) => left - right);
  const buttons = pageNumbers.map((page, index) => `${index && page - pageNumbers[index - 1] > 1 ? '<span class="page-ellipsis">…</span>' : ''}<button class="page-button ${page === state.page ? 'active' : ''}" type="button" data-page="${page}" ${page === state.page ? 'aria-current="page"' : ''}>${page}</button>`).join('');
  pagination.innerHTML = `<button class="page-button" type="button" data-page="${state.page - 1}" ${state.page === 1 ? 'disabled' : ''}>上一页</button>${buttons}<button class="page-button" type="button" data-page="${state.page + 1}" ${state.page === pages ? 'disabled' : ''}>下一页</button>`;
}

function renderSelection() {
  const count = state.selected.size;
  $('#selection-count').textContent = `已选择 ${count} 项`;
  $('#dock-count').textContent = `${count} 项`;
  $('#download-button').disabled = count === 0 || state.downloadInProgress;
  const visible = filteredItems();
  const allVisibleSelected = visible.length && visible.every((item) => state.selected.has(item.id));
  $('#select-visible').textContent = allVisibleSelected ? '取消筛选结果' : '全选筛选结果';
}

function updateCounts() {
  for (const type of Object.keys(typeNames)) $('#count-' + type).textContent = state.data?.counts?.[type] || 0;
}

function setScanLoading(isLoading) {
  const button = $('#scan-button');
  button.disabled = isLoading;
  button.classList.toggle('loading', isLoading);
  button.querySelector('.button-label')?.setAttribute('aria-hidden', isLoading ? 'true' : 'false');
}

function updateSpeedControls() {
  const customEnabled = $('#custom-parallel').checked;
  const selected = document.querySelector('input[name="scan-speed"]:checked')?.value || 'medium';
  $('#parallel-count').disabled = !customEnabled;
  const parallelNote = customEnabled ? `已开启最多 ${Math.max(1, Math.min(Number($('#parallel-count').value) || 2, 3))} 个并发请求；全局仍限制为 3。` : '默认单请求顺序执行。';
  $('#speed-help').textContent = `${speedMessages[selected]} ${parallelNote}`;
}

function scanPhaseLabel(phase) {
  return ({ starting: '正在建立扫描任务', profile: '正在读取账号资料', dynamics: '正在加载主页动态', videos: '正在加载投稿视频', comments: '正在读取视频评论图片', article: '正在解析专栏正文', completed: '扫描完成', pausing: '正在保存断点', paused: '扫描已暂停', stopping: '正在终止任务', stopped: '扫描已终止，可从断点恢复', failed: '扫描失败' })[phase] || '正在扫描';
}

function updateScanLive(job) {
  const live = $('#scan-live');
  live.classList.remove('is-hidden');
  const done = (job.progress?.dynamics || 0) + (job.progress?.videos || 0);
  const target = Math.max(1, (job.progress?.limit || 1) * 2);
  const percent = job.complete ? 100 : Math.min(95, Math.round(done / target * 100));
  $('#scan-phase').textContent = scanPhaseLabel(job.phase);
  $('#scan-detail').textContent = `动态 ${job.progress?.dynamics || 0} · 视频 ${job.progress?.videos || 0} · 发现 ${Object.values(job.counts || {}).reduce((sum, value) => sum + value, 0)} 项`;
  $('#scan-progress-bar').style.width = `${percent}%`;
  const active = job.status === 'running';
  $('#pause-scan').disabled = !active;
  $('#stop-scan').disabled = !active;
  $('#resume-scan').classList.toggle('is-hidden', !job.canResume);
}

function applyScanUpdate(job) {
  const previous = job.resync ? [] : (state.data?.items || []);
  const known = new Set(previous.map((item) => item.id));
  const combined = [...previous, ...(job.items || []).filter((item) => !known.has(item.id))];
  state.data = {
    profile: job.profile || state.data?.profile, items: combined, counts: job.counts || state.data?.counts || {},
    warnings: job.warnings || [], scanned: { dynamics: job.progress?.dynamics || 0, videos: job.progress?.videos || 0 }, cache: job.cache
  };
  state.scanVersion = job.version;
  renderProfile(); updateCounts(); renderCards(); updateScanLive(job);
}

async function pollScanJob() {
  if (!state.scanJobId || state.scanPolling) return;
  state.scanPolling = true;
  const errorBox = $('#scan-error');
  try {
    const response = await fetch(`/api/scan-jobs/${encodeURIComponent(state.scanJobId)}?after=${state.scanVersion}`);
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || '无法读取扫描进度。');
    const job = payload.job;
    applyScanUpdate(job);
    if (job.complete) {
      clearInterval(state.scanTimer); state.scanTimer = null; state.scanJobId = null;
      state.resumableScanJobId = job.canResume ? job.id : null;
      setScanLoading(false);
      if (job.cache?.hit) errorBox.textContent = '已使用本机 15 分钟缓存，未重复请求 B 站。';
      if (job.warnings?.length) errorBox.textContent = `部分内容未读取：${job.warnings.join('；')}`;
      if (job.status === 'failed') errorBox.textContent = job.error || '扫描失败；可粘贴新的 Cookie 后从保存的断点恢复。';
    }
  } catch (error) {
    errorBox.textContent = error.message || '扫描失败，请稍后重试。';
    clearInterval(state.scanTimer); state.scanTimer = null; state.scanJobId = null;
    setScanLoading(false);
  } finally { state.scanPolling = false; }
}

async function interruptScan(action) {
  if (!state.scanJobId) return;
  const button = action === 'pause' ? $('#pause-scan') : $('#stop-scan');
  button.disabled = true;
  try {
    const response = await fetch(`/api/scan-jobs/${encodeURIComponent(state.scanJobId)}/${action === 'pause' ? 'pause' : 'cancel'}`, { method: 'POST' });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || '无法停止扫描。');
    applyScanUpdate(payload.job);
    await pollScanJob();
  } catch (error) { $('#scan-error').textContent = error.message || '更新扫描任务失败。'; button.disabled = false; }
}

async function scan(event) {
  event.preventDefault();
  const mid = $('#mid').value.trim();
  const scanCookie = $('#scan-cookie').value.trim();
  const errorBox = $('#scan-error');
  errorBox.textContent = '';
  if (!/^\d+$/.test(mid)) { errorBox.textContent = 'UID 只能包含数字。'; $('#mid').focus(); return; }
  if (!/(?:^|;\s*)SESSDATA=/i.test(scanCookie) || !/(?:^|;\s*)buvid3=/i.test(scanCookie)) { errorBox.textContent = '请粘贴完整的 B 站 Cookie，至少须包含 SESSDATA 和 buvid3。'; $('#scan-cookie').focus(); return; }
  const scope = [...document.querySelectorAll('input[name="scope"]:checked')].map((input) => input.value);
  if (!scope.length) { errorBox.textContent = '请至少选择一种采集素材。'; return; }
  state.sort = $('#sort').value;
  setScanLoading(true);
  try {
    const scanSpeed = document.querySelector('input[name="scan-speed"]:checked')?.value || 'medium';
    const customParallel = $('#custom-parallel').checked;
    const incrementalAfter = $('#incremental-last').checked ? state.historySource?.completedAt || '' : '';
    const response = await fetch('/api/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mid, limit: Number($('#limit').value), scanCookie, scope, sort: state.sort, dateFrom: $('#date-from').value, dateTo: $('#date-to').value, incrementalAfter, commentPages: Number($('#comment-pages').value), commentImageLimit: Number($('#comment-image-limit').value), scanSpeed, customParallel, parallel: Number($('#parallel-count').value) }) });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || '扫描失败。');
    state.selected.clear();
    state.page = 1;
    state.data = { profile: payload.job.profile, items: [], counts: {}, warnings: [], scanned: { dynamics: 0, videos: 0 } };
    state.scanJobId = payload.job.id;
    state.activeScanJobId = payload.job.id;
    state.scanVersion = 0;
    applyScanUpdate(payload.job);
    if (state.scanTimer) clearInterval(state.scanTimer);
    state.scanTimer = setInterval(pollScanJob, 700);
    await pollScanJob();
  } catch (error) { errorBox.textContent = error.message || '扫描失败，请稍后重试。'; }
  finally { if (!state.scanJobId) setScanLoading(false); }
}

async function resumeScan() {
  const jobId = state.resumableScanJobId || state.activeScanJobId;
  const scanCookie = $('#scan-cookie').value.trim();
  if (!jobId) return;
  if (!/(?:^|;\s*)SESSDATA=/i.test(scanCookie) || !/(?:^|;\s*)buvid3=/i.test(scanCookie)) { $('#scan-error').textContent = '恢复任务需要重新粘贴完整 Cookie（至少 SESSDATA 和 buvid3）。'; $('#scan-cookie').focus(); return; }
  setScanLoading(true);
  try {
    const response = await fetch(`/api/scan-jobs/${encodeURIComponent(jobId)}/resume`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scanCookie }) });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || '无法恢复扫描。');
    state.scanJobId = jobId; state.activeScanJobId = jobId; state.resumableScanJobId = null; state.scanVersion = payload.job.version;
    applyScanUpdate(payload.job);
    if (state.scanTimer) clearInterval(state.scanTimer);
    state.scanTimer = setInterval(pollScanJob, 700);
    await pollScanJob();
  } catch (error) { $('#scan-error').textContent = error.message || '恢复扫描失败。'; setScanLoading(false); }
}

function taskStatusLabel(status) {
  return ({ running: '进行中', completed: '已完成', paused: '已暂停', stopped: '已终止', failed: '失败' })[status] || status;
}

function applySavedScanSettings(source) {
  const options = source.options || {};
  $('#mid').value = source.mid || '';
  $('#limit').value = source.limit || options.limit || 200;
  $('#date-from').value = options.dateFrom || '';
  $('#date-to').value = options.dateTo || '';
  state.sort = options.sort || 'newest';
  $('#sort').value = state.sort;
  document.querySelectorAll('input[name="scope"]').forEach((input) => { input.checked = (options.scope || []).includes(input.value); });
  $('#comment-images').dispatchEvent(new Event('change'));
  $('#comment-pages').value = options.commentPages || 1;
  $('#comment-image-limit').value = options.commentImageLimit || 500;
  const savedSpeed = options.scanSpeed || 'medium';
  const savedSpeedInput = document.querySelector(`input[name="scan-speed"][value="${savedSpeed}"]`);
  if (savedSpeedInput) savedSpeedInput.checked = true;
  $('#custom-parallel').checked = Boolean(options.customParallel);
  $('#parallel-count').value = options.parallel || 2;
  updateSpeedControls();
}

function loadHistorySettings(source, incremental = false) {
  applySavedScanSettings(source);
  state.historySource = source;
  const supported = Boolean(source.completedAt);
  $('#incremental-last').disabled = !supported;
  $('#incremental-last').checked = supported && incremental;
  $('#collection-help').textContent = supported
    ? `已载入 UID ${source.mid} 的历史设置；上次成功结束于 ${formatDateTime(source.completedAt)}。${incremental ? ' 本次将只保留此时刻之后的公开内容。' : ''}`
    : '已载入历史设置。该任务没有成功结束时间，不能用作增量起点。';
  $('.advanced-settings').open = true;
  $('#scan-error').textContent = incremental ? '已载入增量采集设置，请粘贴本次 Cookie 后开始扫描。' : '已载入历史采集设置；Cookie 不会从历史中恢复，请重新粘贴。';
  $('#scan-cookie').focus();
}

async function openScanTask(jobId) {
  try {
    const response = await fetch(`/api/scan-jobs/${encodeURIComponent(jobId)}?after=0`);
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || '无法打开保存的任务。');
    const job = payload.job;
    state.selected.clear(); state.page = 1; state.activeScanJobId = job.id; state.scanJobId = job.status === 'running' ? job.id : null;
    state.resumableScanJobId = job.canResume ? job.id : null; state.scanVersion = 0;
    applySavedScanSettings({ ...job, limit: job.progress?.limit || job.options?.limit || 200 });
    state.data = { profile: job.profile, items: [], counts: {}, warnings: [], scanned: { dynamics: 0, videos: 0 } };
    applyScanUpdate(job);
    if (job.status === 'running') {
      if (state.scanTimer) clearInterval(state.scanTimer);
      state.scanTimer = setInterval(pollScanJob, 700);
      await pollScanJob();
    }
    $('#saved-tasks').classList.add('is-hidden');
  } catch (error) { $('#scan-error').textContent = error.message || '无法打开保存的任务。'; }
}

async function loadSavedTasks() {
  try {
    const response = await fetch('/api/scan-jobs');
    const payload = await response.json();
    if (!response.ok || !payload.jobs?.length) return;
    const tasks = payload.jobs.filter((job) => job.canResume || job.status === 'running').slice(0, 8);
    if (!tasks.length) return;
    $('#saved-tasks').classList.remove('is-hidden');
    $('#saved-tasks').innerHTML = `<strong>本机保存的可恢复任务</strong>${tasks.map((job) => `<button type="button" data-open-task="${escapeHtml(job.id)}">UID ${escapeHtml(job.mid)} · ${escapeHtml(taskStatusLabel(job.status))} · ${Object.values(job.counts || {}).reduce((sum, value) => sum + value, 0)} 项</button>`).join('')}`;
  } catch { /* Local task history is optional; a fresh scan remains available. */ }
}

function historyStatusLabel(entry) {
  if (entry.hasRetryableFailures) return `${taskStatusLabel(entry.status)} · 有未读取内容`;
  return taskStatusLabel(entry.status);
}

async function loadScanHistory() {
  try {
    const response = await fetch('/api/scan-history');
    const payload = await response.json();
    if (!response.ok || !payload.history?.length) return;
    const history = payload.history.slice(0, 8);
    $('#scan-history').classList.remove('is-hidden');
    $('#scan-history').innerHTML = `<div class="history-heading"><div><strong>采集历史</strong><small>载入 UID、上限、范围、日期与速度设置</small></div><span>${payload.history.length} 条</span></div><div class="history-list">${history.map((entry) => `<article class="history-item"><div><b>${escapeHtml(entry.name || `UID ${entry.mid}`)}</b><small>UID ${escapeHtml(entry.mid)} · 上限 ${entry.limit} · ${escapeHtml(historyStatusLabel(entry))}</small><small>上次成功结束：${escapeHtml(formatDateTime(entry.completedAt))} · ${entry.itemCount} 项</small></div><div class="history-actions"><button class="text-button" type="button" data-load-history="${escapeHtml(entry.id)}">载入设置</button>${entry.completedAt ? `<button class="text-button" type="button" data-incremental-history="${escapeHtml(entry.id)}">从上次结束采集</button>` : ''}${entry.hasRetryableFailures ? `<button class="text-button retry-scan" type="button" data-retry-scan="${escapeHtml(entry.id)}">批量重试未读取内容</button>` : ''}</div></article>`).join('')}</div>`;
    state.historyEntries = new Map(payload.history.map((entry) => [entry.id, entry]));
  } catch { /* History is local convenience data; scan remains available. */ }
}

async function retryFailedScan(jobId) {
  const scanCookie = $('#scan-cookie').value.trim();
  if (!jobId) return;
  if (!/(?:^|;\s*)SESSDATA=/i.test(scanCookie) || !/(?:^|;\s*)buvid3=/i.test(scanCookie)) { $('#scan-error').textContent = '批量重试需要重新粘贴本次完整 Cookie（至少 SESSDATA 和 buvid3）。'; $('#scan-cookie').focus(); return; }
  setScanLoading(true);
  try {
    const response = await fetch(`/api/scan-jobs/${encodeURIComponent(jobId)}/retry`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scanCookie }) });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || '无法创建重试采集任务。');
    const job = payload.job;
    state.selected.clear(); state.page = 1; state.data = { profile: job.profile, items: [], counts: {}, warnings: [], scanned: { dynamics: 0, videos: 0 } };
    state.scanJobId = job.id; state.activeScanJobId = job.id; state.scanVersion = 0;
    applyScanUpdate(job);
    if (state.scanTimer) clearInterval(state.scanTimer);
    state.scanTimer = setInterval(pollScanJob, 700);
    await pollScanJob();
  } catch (error) { $('#scan-error').textContent = error.message || '批量重试失败。'; setScanLoading(false); }
}

function setSelection(id, selected) {
  if (selected) state.selected.add(id); else state.selected.delete(id);
  renderCards();
}

function jobStatusLabel(status) {
  return ({ queued: '等待开始', running: '正在下载', completed: '全部完成', completed_with_errors: '完成（有失败项）', failed: '任务失败' })[status] || status;
}

function isTerminalDownloadStatus(status) { return ['completed', 'completed_with_errors', 'failed'].includes(status); }

function terminalDownloadMessage(job) {
  if (job.status === 'completed') return `已完成：${job.completed} 项已保存。`;
  if (job.status === 'completed_with_errors') return `已完成：${job.completed} 项已保存，${job.failed} 项失败。`;
  return job.detail || '下载任务失败，请检查提示后重试。';
}

function failureDetailsHtml(job) {
  const failures = (job.results || []).filter((result) => result.status === 'failed');
  if (!failures.length) return job.status === 'failed' && job.detail ? `<p class="job-failures"><strong>失败原因：</strong>${escapeHtml(job.detail)}</p>` : '';
  const visible = failures.slice(0, 3).map((result) => `<li><code>${escapeHtml(result.id)}</code>：${escapeHtml(result.error || '下载失败。')}</li>`).join('');
  const remaining = failures.length > 3 ? `<small>另有 ${failures.length - 3} 项失败，请重试后查看结果。</small>` : '';
  return `<div class="job-failures"><strong>失败原因</strong><ul>${visible}</ul>${remaining}</div>`;
}

function finishDownloadSelection(job) {
  if (state.activeDownload?.jobId !== job.id) return;
  state.activeDownload.ids.forEach((id) => state.selected.delete(id));
  state.activeDownload = null;
  state.downloadInProgress = false;
  renderCards();
}

async function pollJob() {
  if (!state.jobId) return null;
  try {
    const response = await fetch(`/api/jobs/${encodeURIComponent(state.jobId)}`);
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || '无法获取任务状态。');
    const job = payload.job;
    const done = job.completed + job.failed;
    const terminal = isTerminalDownloadStatus(job.status);
    const activity = terminal ? terminalDownloadMessage(job) : job.current || job.detail || '正在准备文件…';
    const canRetry = terminal && (job.failed > 0 || job.status === 'failed');
    const retryAction = canRetry ? `<button class="button secondary retry-download" type="button" data-retry-download="${escapeHtml(job.id)}">重试失败项</button>` : '';
    $('#job-panel').classList.remove('is-hidden');
    $('#job-panel').innerHTML = `<div><span class="job-status ${escapeHtml(job.status)}">${escapeHtml(jobStatusLabel(job.status))}</span><strong>${done} / ${job.total}</strong><span class="job-current">${escapeHtml(activity)}</span></div><div class="progress"><i style="width:${job.total ? Math.round(done / job.total * 100) : 0}%"></i></div>${failureDetailsHtml(job)}${retryAction}`;
    if (terminal) { clearInterval(state.jobTimer); state.jobTimer = null; finishDownloadSelection(job); }
    return job;
  } catch (error) {
    $('#job-panel').innerHTML = `<p class="job-error">${escapeHtml(error.message)}</p>`;
    clearInterval(state.jobTimer);
    state.jobTimer = null;
    state.downloadInProgress = false;
    state.activeDownload = null;
    renderSelection();
    return null;
  }
}

async function startDownload(event) {
  event.preventDefault();
  const outputDir = $('#output-dir').value.trim();
  if (!outputDir) { $('#output-dir').focus(); return; }
  if (state.downloadInProgress) return;
  const ids = [...state.selected];
  if (!ids.length) return;
  state.downloadInProgress = true;
  state.activeDownload = { jobId: null, ids: new Set(ids) };
  renderSelection();
  try {
    const response = await fetch('/api/download', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scanJobId: state.activeScanJobId, ids, outputDir, cookiesPath: $('#cookies-path').value.trim(), quality: $('#quality').value }) });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || '无法创建下载任务。');
    state.jobId = payload.job.id;
    state.activeDownload.jobId = payload.job.id;
    const job = await pollJob();
    if (state.jobTimer) clearInterval(state.jobTimer);
    if (job && !isTerminalDownloadStatus(job.status)) state.jobTimer = setInterval(pollJob, 800);
  } catch (error) {
    state.downloadInProgress = false;
    state.activeDownload = null;
    $('#job-panel').classList.remove('is-hidden');
    $('#job-panel').innerHTML = `<p class="job-error">${escapeHtml(error.message)}</p>`;
  } finally { renderSelection(); }
}

async function retryFailedDownload(jobId) {
  if (state.downloadInProgress || !jobId) return;
  state.downloadInProgress = true;
  renderSelection();
  try {
    const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/retry`, { method: 'POST' });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || '无法创建重试任务。');
    state.jobId = payload.job.id;
    state.activeDownload = { jobId: payload.job.id, ids: new Set() };
    const job = await pollJob();
    if (state.jobTimer) clearInterval(state.jobTimer);
    if (job && !isTerminalDownloadStatus(job.status)) state.jobTimer = setInterval(pollJob, 800);
  } catch (error) {
    state.downloadInProgress = false;
    state.activeDownload = null;
    $('#job-panel').classList.remove('is-hidden');
    $('#job-panel').innerHTML = `<p class="job-error">${escapeHtml(error.message)}</p>`;
  } finally { renderSelection(); }
}

$('#scan-form').addEventListener('submit', scan);
$('#pause-scan').addEventListener('click', () => interruptScan('pause'));
$('#stop-scan').addEventListener('click', () => interruptScan('stop'));
$('#resume-scan').addEventListener('click', resumeScan);
$('#comment-images').addEventListener('change', (event) => $('#comment-options').classList.toggle('is-hidden', !event.target.checked));
document.querySelectorAll('input[name="scan-speed"]').forEach((input) => input.addEventListener('change', updateSpeedControls));
$('#custom-parallel').addEventListener('change', updateSpeedControls);
$('#parallel-count').addEventListener('input', updateSpeedControls);
$('#query').addEventListener('input', (event) => { state.query = event.target.value; state.page = 1; renderCards(); });
$('#sort').addEventListener('change', (event) => { state.sort = event.target.value; state.page = 1; renderCards(); });
document.querySelectorAll('input[name="type"]').forEach((input) => input.addEventListener('change', () => { if (input.checked) state.types.add(input.value); else state.types.delete(input.value); state.page = 1; renderCards(); }));
$('#clear-filters').addEventListener('click', () => { state.query = ''; state.page = 1; $('#query').value = ''; state.types = new Set(Object.keys(typeNames)); document.querySelectorAll('input[name="type"]').forEach((input) => { input.checked = true; }); renderCards(); });
$('#select-visible').addEventListener('click', () => { const visible = filteredItems(); const remove = visible.length && visible.every((item) => state.selected.has(item.id)); visible.forEach((item) => remove ? state.selected.delete(item.id) : state.selected.add(item.id)); renderCards(); });
cards.addEventListener('change', (event) => { const id = event.target.dataset.select; if (id) setSelection(id, event.target.checked); });
cards.addEventListener('click', (event) => { const id = event.target.dataset.toggle; if (id) setSelection(id, !state.selected.has(id)); });
pagination.addEventListener('click', (event) => { const page = Number(event.target.dataset.page); if (Number.isInteger(page) && page > 0) { state.page = page; renderCards(); pagination.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } });
$('#download-form').addEventListener('submit', startDownload);
$('#job-panel').addEventListener('click', (event) => { const jobId = event.target.dataset.retryDownload; if (jobId) retryFailedDownload(jobId); });
$('#saved-tasks').addEventListener('click', (event) => { const id = event.target.dataset.openTask; if (id) openScanTask(id); });
$('#scan-history').addEventListener('click', (event) => {
  const loadId = event.target.dataset.loadHistory;
  const incrementalId = event.target.dataset.incrementalHistory;
  const retryId = event.target.dataset.retryScan;
  if (loadId) loadHistorySettings(state.historyEntries?.get(loadId) || {}, false);
  if (incrementalId) loadHistorySettings(state.historyEntries?.get(incrementalId) || {}, true);
  if (retryId) retryFailedScan(retryId);
});
$('#theme-select').addEventListener('change', (event) => applyTheme(event.target.value));
void loadSavedTasks();
void loadScanHistory();
updateSpeedControls();
try { applyTheme(localStorage.getItem(themeStorageKey) || 'midnight'); } catch { applyTheme('midnight'); }
