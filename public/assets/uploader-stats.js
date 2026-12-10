(() => {
  'use strict';

  const zh = (document.documentElement.lang || 'en').toLowerCase().startsWith('zh');
  const labels = {
    title: zh ? '下载统计' : 'Download statistics',
    updated: zh ? '更新于' : 'Updated',
    tokenPlaceholder: zh ? '上传者统计令牌' : 'Uploader statistics token',
    view: zh ? '查看统计' : 'View statistics',
    tokenHint: zh
      ? '令牌在上传完成页显示。请妥善保管该链接，它只能查看你的下载统计。'
      : 'The token is shown on the upload completion page. Keep this link private; it only exposes your download statistics.',
    files: zh ? '文件数' : 'Files',
    totalDownloads: zh ? '累计下载' : 'Total downloads',
    lastDownload: zh ? '最近下载' : 'Last download',
    file: zh ? '文件' : 'File',
    downloads: zh ? '下载次数' : 'Downloads',
    lastTime: zh ? '最近下载时间' : 'Last download time',
    notification: zh ? '下载通知' : 'Notification',
    enabled: zh ? '已开启' : 'Enabled',
    disabled: zh ? '未开启' : 'Off',
    noData: zh ? '暂无下载记录' : 'No downloads yet',
    invalidToken: zh ? '统计令牌无效或已过期。' : 'The uploader statistics token is invalid.',
    loadFailed: zh ? '统计查询失败，请稍后重试。' : 'Failed to load statistics. Please try again.',
    live: zh ? '实时更新已连接' : 'Live updates connected',
  };

  document.title = labels.title;
  const title = document.getElementById('statsTitle');
  if (title) title.textContent = labels.title;

  const baseElement = document.querySelector('base');
  const baseHref = baseElement ? baseElement.href : window.location.origin + '/';
  const endpoint = (path) => new URL(path.replace(/^\//, ''), baseHref).toString();

  const form = document.getElementById('tokenForm');
  const input = document.getElementById('tokenInput');
  const errorBox = document.getElementById('statsError');
  const liveBox = document.getElementById('statsLive');
  const summaryRow = document.getElementById('summaryRow');
  const tableWrap = document.getElementById('tableWrap');
  const rows = document.getElementById('statsRows');
  const updated = document.getElementById('statsUpdated');

  const queryToken = new URLSearchParams(window.location.search).get('token') || '';
  let token = queryToken || document.body.dataset.token || sessionStorage.getItem('psitransfer_uploader_token') || '';
  if (input) input.value = token;

  function showError(message) {
    if (!errorBox) return;
    errorBox.textContent = message;
    errorBox.style.display = message ? 'block' : 'none';
  }

  function showLive(message) {
    if (!liveBox) return;
    liveBox.textContent = message;
    liveBox.style.display = message ? 'block' : 'none';
  }

  function formatTime(value) {
    if (!value) return '—';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
  }

  function createCell(text, className) {
    const td = document.createElement('td');
    if (className) td.className = className;
    td.textContent = text || '—';
    return td;
  }

  function render(payload) {
    const files = Array.isArray(payload.files) ? payload.files : [];
    const totals = payload.totals || {};

    if (summaryRow) summaryRow.style.display = 'flex';
    if (tableWrap) tableWrap.style.display = 'block';

    document.getElementById('summaryFiles').textContent = String(totals.files ?? files.length);
    document.getElementById('summaryDownloads').textContent = String(totals.downloads || 0);
    document.getElementById('summaryLast').textContent = formatTime(totals.lastDownloadAt);
    if (updated) updated.textContent = `${labels.updated} ${new Date(payload.generatedAt || Date.now()).toLocaleTimeString()}`;

    if (rows) {
      rows.replaceChildren();
      if (!files.length) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = 4;
        td.className = 'text-muted';
        td.textContent = labels.noData;
        tr.appendChild(td);
        rows.appendChild(tr);
        return;
      }

      for (const file of files) {
        const tr = document.createElement('tr');
        const nameCell = document.createElement('td');
        const nameStrong = document.createElement('strong');
        nameStrong.textContent = file.name || file.key || file.fid;
        nameCell.appendChild(nameStrong);
        if (file.fid) {
          const detail = document.createElement('small');
          detail.className = 'text-muted';
          detail.textContent = ` ${file.fid}`;
          nameCell.appendChild(detail);
        }

        const countCell = document.createElement('td');
        countCell.textContent = String(file.downloadCount || 0);

        const timeCell = createCell(formatTime(file.lastDownloadAt || file.lastDownload));
        const notifyCell = createCell(file.notifyUploader ? labels.enabled : labels.disabled);
        if (file.notifyUploader) notifyCell.className = 'text-success';

        tr.append(nameCell, countCell, timeCell, notifyCell);
        rows.appendChild(tr);
      }
    }
  }

  let loading = false;
  async function loadStats() {
    if (!token || loading) return;
    loading = true;
    try {
      const response = await fetch(endpoint(`uploader/stats?token=${encodeURIComponent(token)}`), {
        headers: { Accept: 'application/json' },
        cache: 'no-store',
      });
      if (response.status === 401) {
        showError(labels.invalidToken);
        if (tableWrap) tableWrap.style.display = 'none';
        if (summaryRow) summaryRow.style.display = 'none';
        return;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json();
      showError('');
      sessionStorage.setItem('psitransfer_uploader_token', token);
      render(payload);
    } catch (err) {
      console.error(err);
      showError(labels.loadFailed);
    } finally {
      loading = false;
    }
  }

  if (form) {
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      token = (input.value || '').trim();
      if (!token) return;
      sessionStorage.setItem('psitransfer_uploader_token', token);
      const url = new URL(window.location.href);
      url.searchParams.set('token', token);
      window.history.replaceState({}, '', url);
      loadStats();
      connectEvents();
    });
  }

  let eventSource = null;
  function connectEvents() {
    if (!token || typeof EventSource === 'undefined') return;
    if (eventSource) eventSource.close();
    try {
      eventSource = new EventSource(endpoint(`uploader/events?token=${encodeURIComponent(token)}`));
      eventSource.addEventListener('open', () => showLive(labels.live));
      eventSource.addEventListener('download', () => loadStats());
      eventSource.onerror = () => showLive('');
    } catch (err) {
      console.error(err);
    }
  }

  if (token) {
    loadStats();
    connectEvents();
    setInterval(() => {
      if (document.visibilityState === 'visible') loadStats();
    }, 3000);
  }
})();
