'use strict';

(function () {
  const BASE = document.body.dataset.base || '/';
  const API = `${BASE.replace(/\/$/, '')}/api`;
  const TOKEN_KEY = 'psit_console_token';

  const state = {
    token: localStorage.getItem(TOKEN_KEY) || '',
    user: null,
    config: null,
    files: [],
    shares: [],
    adminFiles: [],
    users: [],
  };

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function humanSize(bytes) {
    const value = Number(bytes) || 0;
    if (value < 1024) return `${value} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let size = value / 1024;
    let unit = 0;
    while (size >= 1024 && unit < units.length - 1) {
      size /= 1024;
      unit += 1;
    }
    return `${size.toFixed(2)} ${units[unit]}`;
  }

  function formatDate(value) {
    if (!value) return '-';
    const date = new Date(Number(value));
    return Number.isNaN(date.getTime()) ? '-' : date.toLocaleString('zh-CN', { hour12: false });
  }

  function retentionLabel(value) {
    if (value === 'one-time') return '一次性下载';
    const label = state.config?.retentions?.[String(value)];
    return label ? String(label) : String(value || '-');
  }

  function setMessage(element, message, type = 'error') {
    if (!element) return;
    if (!message) {
      element.innerHTML = '';
      return;
    }
    element.innerHTML = `<div class="alert alert-${type === 'success' ? 'success' : 'error'}">${escapeHtml(message)}</div>`;
  }

  async function api(path, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    if (options.json !== false && options.body && !(options.body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(options.body);
    }
    const response = await fetch(`${API}${path}`, {
      credentials: 'same-origin',
      ...options,
      headers,
    });
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (!response.ok) {
      const error = new Error(data?.error || `请求失败（HTTP ${response.status}）`);
      error.status = response.status;
      error.data = data;
      throw error;
    }
    return data;
  }

  function saveToken(token) {
    state.token = token || '';
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  }

  function showAuth() {
    state.user = null;
    $('#authView').classList.remove('hidden');
    $('#appView').classList.add('hidden');
    $('#userBar').innerHTML = '';
  }

  function showApp() {
    $('#authView').classList.add('hidden');
    $('#appView').classList.remove('hidden');
    const admin = state.user.role === 'admin';
    $('#userBar').innerHTML = `
      <div style="text-align:right">
        <div><strong>${escapeHtml(state.user.displayName || state.user.username)}</strong>
          <span class="badge ${admin ? 'badge-admin' : 'badge-user'}">${admin ? '管理员' : '用户'}</span>
        </div>
        <div class="muted">@${escapeHtml(state.user.username)}</div>
        <button class="btn btn-secondary btn-sm" id="logoutBtn" type="button" style="margin-top:6px">退出登录</button>
      </div>`;
    $('#logoutBtn').addEventListener('click', logout);
    $$('.admin-only').forEach(button => button.classList.toggle('hidden', !admin));
    if (!admin && document.querySelector('.tab-btn.active')?.dataset.tab === 'adminFiles') switchTab('files');
  }

  async function login(event) {
    event.preventDefault();
    const form = event.currentTarget;
    setMessage($('#authMessage'), '');
    try {
      const data = await api('/auth/login', {
        method: 'POST',
        body: {
          username: $('#loginUsername').value.trim(),
          password: $('#loginPassword').value,
        },
      });
      saveToken(data.token);
      state.user = data.user;
      form.reset();
      showApp();
      await loadAll();
    } catch (error) {
      setMessage($('#authMessage'), error.status === 429 ? '失败次数过多，账号已临时锁定，请稍后再试。' : error.message);
    }
  }

  async function register(event) {
    event.preventDefault();
    const form = event.currentTarget;
    setMessage($('#authMessage'), '');
    try {
      const data = await api('/auth/register', {
        method: 'POST',
        body: {
          username: $('#registerUsername').value.trim(),
          displayName: $('#registerDisplayName').value.trim(),
          password: $('#registerPassword').value,
        },
      });
      saveToken(data.token);
      state.user = data.user;
      form.reset();
      showApp();
      await loadAll();
    } catch (error) {
      setMessage($('#authMessage'), error.message);
    }
  }

  async function logout() {
    try { await api('/auth/logout', { method: 'POST' }); } catch { /* token may already be invalid */ }
    saveToken('');
    showAuth();
  }

  function switchTab(tab) {
    $$('.tab-btn[data-tab]').forEach(button => button.classList.toggle('active', button.dataset.tab === tab));
    $$('.tab-panel').forEach(panel => panel.classList.add('hidden'));
    const panel = $(`#tab-${tab}`);
    if (panel) panel.classList.remove('hidden');
    if (tab === 'shares') loadShares().catch(showError);
    if (tab === 'adminFiles') loadAdminFiles().catch(showError);
    if (tab === 'users') loadUsers().catch(showError);
  }

  function showError(error) {
    if (error.status === 401) {
      saveToken('');
      showAuth();
      setMessage($('#authMessage'), '登录已失效，请重新登录。');
      return;
    }
    alert(error.message || '操作失败');
  }

  function renderMyFiles() {
    const body = $('#myFilesBody');
    if (!state.files.length) {
      body.innerHTML = '<tr><td colspan="5" class="muted">还没有文件。选择文件并上传后，它们会归属于当前账号。</td></tr>';
      return;
    }
    body.innerHTML = state.files.map(file => `
      <tr data-id="${escapeHtml(file.fid)}">
        <td><strong>${escapeHtml(file.name)}</strong><div class="mono muted">${escapeHtml(file.sid)}</div></td>
        <td>${humanSize(file.size)}</td>
        <td>${formatDate(file.createdAt)}</td>
        <td>${escapeHtml(retentionLabel(file.retention))}</td>
        <td>
          <div class="row-actions">
            <a class="btn btn-secondary btn-sm" href="${escapeHtml(file.url)}" target="_blank" rel="noopener">下载</a>
            <button class="btn btn-primary btn-sm" data-action="share" type="button">受控分享</button>
            <button class="btn btn-danger btn-sm" data-action="delete" type="button">删除</button>
          </div>
        </td>
      </tr>`).join('');
  }

  function renderShares() {
    const body = $('#mySharesBody');
    if (!state.shares.length) {
      body.innerHTML = '<tr><td colspan="6" class="muted">还没有受控链接。在“我的文件”中点击“受控分享”即可创建。</td></tr>';
      return;
    }
    body.innerHTML = state.shares.map(share => {
      const url = `${BASE}s/${encodeURIComponent(share.token)}`;
      const active = !share.revoked && (!share.expiresAt || share.expiresAt > Date.now()) && (!share.maxDownloads || share.downloads < share.maxDownloads);
      const downloadLimit = share.maxDownloads ? `${share.downloads}/${share.maxDownloads}` : String(share.downloads);
      return `
        <tr data-token="${escapeHtml(share.token)}">
          <td><div class="mono"><a href="${escapeHtml(url)}" target="_blank" rel="noopener">${escapeHtml(url)}</a></div></td>
          <td>${share.kind === 'bucket' ? '整个文件组' : '单个文件'}</td>
          <td>${formatDate(share.expiresAt)}</td>
          <td>${escapeHtml(downloadLimit)}</td>
          <td><span class="badge ${active ? 'badge-user' : 'badge-disabled'}">${active ? '有效' : '已失效'}</span></td>
          <td><div class="row-actions">
            <button class="btn btn-secondary btn-sm" data-action="copy-share" type="button">复制</button>
            <button class="btn btn-danger btn-sm" data-action="revoke-share" type="button" ${share.revoked ? 'disabled' : ''}>吊销</button>
          </div></td>
        </tr>`;
    }).join('');
  }

  function renderAdminFiles() {
    const body = $('#adminFilesBody');
    if (!state.adminFiles.length) {
      body.innerHTML = '<tr><td colspan="6" class="muted">系统中还没有文件。</td></tr>';
      return;
    }
    body.innerHTML = state.adminFiles.map(file => `
      <tr data-id="${escapeHtml(file.fid)}">
        <td><strong>${escapeHtml(file.name)}</strong><div class="mono muted">${escapeHtml(file.fid)}</div></td>
        <td>${escapeHtml(file.ownerName || file.ownerId || '历史文件/未归属')}</td>
        <td>${humanSize(file.size)}</td>
        <td>${formatDate(file.createdAt)}</td>
        <td><span class="badge ${file.ownerId ? 'badge-user' : 'badge-disabled'}">${file.ownerId ? '账号归属' : '未迁移'}</span></td>
        <td>
          <div class="row-actions">
            <a class="btn btn-secondary btn-sm" href="${escapeHtml(file.url)}" target="_blank" rel="noopener">管理员下载</a>
            <button class="btn btn-danger btn-sm" data-action="admin-delete" type="button">删除</button>
          </div>
        </td>
      </tr>`).join('');
  }

  function renderUsers() {
    const body = $('#usersBody');
    body.innerHTML = state.users.map(user => `
      <tr data-id="${escapeHtml(user.id)}">
        <td><strong>${escapeHtml(user.displayName || user.username)}</strong><div class="muted">@${escapeHtml(user.username)}</div></td>
        <td><span class="badge ${user.role === 'admin' ? 'badge-admin' : 'badge-user'}">${user.role === 'admin' ? '管理员' : '普通用户'}</span></td>
        <td>${user.disabled ? '<span class="badge badge-disabled">已停用</span>' : '<span class="badge badge-user">正常</span>'}</td>
        <td>${formatDate(user.createdAt)}</td>
        <td><div class="row-actions">
          <button class="btn btn-secondary btn-sm" data-action="toggle-role" type="button">${user.role === 'admin' ? '设为用户' : '设为管理员'}</button>
          <button class="btn btn-secondary btn-sm" data-action="reset-password" type="button">重置密码</button>
          <button class="btn btn-secondary btn-sm" data-action="toggle-disabled" type="button">${user.disabled ? '启用' : '停用'}</button>
          <button class="btn btn-danger btn-sm" data-action="delete-user" type="button">删除</button>
        </td>
      </tr>`).join('');
  }

  async function loadFiles() {
    const data = await api('/files');
    state.files = data.files || [];
    renderMyFiles();
  }

  async function loadShares() {
    const data = await api('/shares/mine');
    state.shares = data.shares || [];
    renderShares();
  }

  async function loadAdminFiles() {
    const data = await api('/admin/files');
    state.adminFiles = data.files || [];
    renderAdminFiles();
  }

  async function loadUsers() {
    const data = await api('/admin/users');
    state.users = data.users || [];
    renderUsers();
  }

  async function loadAll() {
    await Promise.all([loadFiles(), loadShares().catch(() => {})]);
    if (state.user?.role === 'admin') {
      await Promise.all([loadAdminFiles().catch(() => {}), loadUsers().catch(() => {})]);
    }
  }

  function randomSid() {
    const bytes = new Uint8Array(6);
    crypto.getRandomValues(bytes);
    return Array.from(bytes).map(byte => byte.toString(16).padStart(2, '0')).join('');
  }

  function encodeTusMetadata(metadata) {
    return Object.entries(metadata)
      .map(([key, value]) => `${key} ${btoa(unescape(encodeURIComponent(String(value))))}`)
      .join(',');
  }

  function xhrPatch(url, file, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PATCH', url);
      xhr.setRequestHeader('Tus-Resumable', '1.0.0');
      xhr.setRequestHeader('Upload-Offset', '0');
      xhr.setRequestHeader('Content-Type', 'application/offset+octet-stream');
      if (state.token) xhr.setRequestHeader('Authorization', `Bearer ${state.token}`);
      xhr.upload.onprogress = event => {
        if (event.lengthComputable && onProgress) onProgress(event.loaded / event.total);
      };
      xhr.onload = () => {
        if (xhr.status === 204) resolve(xhr);
        else reject(new Error(`上传失败：HTTP ${xhr.status} ${xhr.responseText || ''}`.trim()));
      };
      xhr.onerror = () => reject(new Error('上传网络错误'));
      xhr.send(file);
    });
  }

  async function uploadOne(file, retention, row) {
    const sid = randomSid();
    const metadata = { name: file.name, sid, retention, type: file.type || 'application/octet-stream' };
    const createResponse = await fetch(`${BASE}files/`, {
      method: 'POST',
      headers: {
        'Tus-Resumable': '1.0.0',
        'Upload-Length': String(file.size),
        'Upload-Metadata': encodeTusMetadata(metadata),
        ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}),
      },
    });
    if (!createResponse.ok) {
      throw new Error(`创建上传失败：HTTP ${createResponse.status}`);
    }
    const location = createResponse.headers.get('location');
    if (!location) throw new Error('服务器未返回上传地址');
    const uploadUrl = location.startsWith('http') ? new URL(location).pathname : location;
    const bar = $('.progress-bar', row);
    const status = $('.upload-row-status', row);
    await xhrPatch(uploadUrl, file, ratio => {
      bar.style.width = `${Math.round(ratio * 100)}%`;
      status.textContent = `${Math.round(ratio * 100)}%`;
    });
    bar.style.width = '100%';
    status.textContent = '完成';
    try {
      await fetch(`${BASE}files/${encodeURIComponent(sid)}?lock=yes`, {
        method: 'PATCH',
        headers: {
          'Tus-Resumable': '1.0.0',
          ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}),
        },
      });
    } catch { /* locking is best-effort after completion */ }
    return { sid, fid: decodeURIComponent(uploadUrl.split('/').pop()) };
  }

  async function handleUpload() {
    const input = $('#fileInput');
    const files = Array.from(input.files || []);
    const status = $('#uploadStatus');
    const progress = $('#uploadProgress');
    if (!files.length) {
      setMessage($('#filesMessage'), '请先选择要上传的文件。');
      return;
    }
    $('#uploadBtn').disabled = true;
    progress.innerHTML = '';
    status.textContent = `准备上传 ${files.length} 个文件…`;
    let failed = 0;
    for (const file of files) {
      const row = document.createElement('div');
      row.className = 'share-box';
      row.innerHTML = `
        <div><strong>${escapeHtml(file.name)}</strong> <span class="muted">${humanSize(file.size)}</span></div>
        <div class="progress"><div class="progress-bar"></div></div>
        <div class="upload-row-status muted">0%</div>`;
      progress.appendChild(row);
      try {
        await uploadOne(file, $('#retentionSelect').value, row);
      } catch (error) {
        failed += 1;
        $('.upload-row-status', row).textContent = `失败：${error.message}`;
        $('.progress-bar', row).style.background = '#d92d20';
      }
    }
    $('#uploadBtn').disabled = false;
    input.value = '';
    status.textContent = failed ? `上传完成，${failed} 个失败。` : `已上传 ${files.length} 个文件。`;
    setMessage($('#filesMessage'), failed ? '部分文件上传失败，请查看进度。' : '文件上传成功，已归属当前账号。', failed ? 'error' : 'success');
    await loadFiles();
    await loadShares().catch(() => {});
  }

  async function createShare(fid) {
    const ttlSeconds = Number($('#shareTtlSelect').value || 604800);
    const data = await api(`/files/${encodeURIComponent(fid)}/shares`, {
      method: 'POST',
      body: { ttlSeconds },
    });
    const link = `${window.location.origin}${data.path}`;
    setMessage($('#filesMessage'), `受控链接已创建：${link}`, 'success');
    try { await navigator.clipboard.writeText(link); } catch { /* clipboard may be unavailable */ }
    await loadShares();
    switchTab('shares');
  }

  async function handleMyFilesClick(event) {
    const button = event.target.closest('button[data-action]');
    if (!button) return;
    const row = button.closest('tr');
    const fid = row?.dataset.id;
    const action = button.dataset.action;
    try {
      if (action === 'share') await createShare(fid);
      if (action === 'delete') {
        if (!confirm('确定删除这个文件吗？该操作会删除文件本体及相关受控链接。')) return;
        await api(`/files/${encodeURIComponent(fid)}`, { method: 'DELETE' });
        setMessage($('#filesMessage'), '文件已删除。', 'success');
        await loadFiles();
      }
    } catch (error) { showError(error); }
  }

  async function handleSharesClick(event) {
    const button = event.target.closest('button[data-action]');
    if (!button) return;
    const token = button.closest('tr')?.dataset.token;
    try {
      if (button.dataset.action === 'copy-share') {
        const url = `${window.location.origin}${BASE}s/${token}`;
        await navigator.clipboard.writeText(url);
        button.textContent = '已复制';
        setTimeout(() => { button.textContent = '复制'; }, 1500);
      }
      if (button.dataset.action === 'revoke-share') {
        if (!confirm('确定吊销这个受控链接吗？吊销后任何人都无法再通过它下载。')) return;
        await api(`/shares/${encodeURIComponent(token)}`, { method: 'DELETE' });
        await loadShares();
      }
    } catch (error) { showError(error); }
  }

  async function handleAdminFilesClick(event) {
    const button = event.target.closest('button[data-action="admin-delete"]');
    if (!button) return;
    const fid = button.closest('tr')?.dataset.id;
    if (!confirm('管理员确定删除该文件吗？')) return;
    try {
      await api(`/admin/files/${encodeURIComponent(fid)}`, { method: 'DELETE' });
      await Promise.all([loadAdminFiles(), loadFiles().catch(() => {})]);
    } catch (error) { showError(error); }
  }

  async function handleCreateUser(event) {
    event.preventDefault();
    const form = event.currentTarget;
    setMessage($('#usersMessage'), '');
    try {
      await api('/admin/users', {
        method: 'POST',
        body: {
          username: $('#newUsername').value.trim(),
          displayName: $('#newDisplayName').value.trim(),
          password: $('#newPassword').value,
          role: $('#newRole').value,
        },
      });
      form.reset();
      setMessage($('#usersMessage'), '用户已创建。', 'success');
      await loadUsers();
    } catch (error) {
      setMessage($('#usersMessage'), error.message);
    }
  }

  async function handleUsersClick(event) {
    const button = event.target.closest('button[data-action]');
    if (!button) return;
    const id = button.closest('tr')?.dataset.id;
    const user = state.users.find(item => item.id === id);
    if (!user) return;
    try {
      if (button.dataset.action === 'toggle-role') {
        await api(`/admin/users/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          body: { role: user.role === 'admin' ? 'user' : 'admin' },
        });
      }
      if (button.dataset.action === 'toggle-disabled') {
        await api(`/admin/users/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          body: { disabled: !user.disabled },
        });
      }
      if (button.dataset.action === 'reset-password') {
        const password = prompt('请输入新密码（至少 6 位）：');
        if (!password) return;
        await api(`/admin/users/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          body: { password },
        });
        alert('密码已重置，该用户的现有会话已失效。');
      }
      if (button.dataset.action === 'delete-user') {
        if (!confirm(`确定删除用户 ${user.username} 吗？其文件会保留并由管理员管理。`)) return;
        await api(`/admin/users/${encodeURIComponent(id)}`, { method: 'DELETE' });
      }
      await loadUsers();
    } catch (error) { showError(error); }
  }

  async function loadConfig() {
    try {
      const response = await fetch(`${BASE}config.json`, { credentials: 'same-origin' });
      state.config = await response.json();
      const select = $('#retentionSelect');
      select.innerHTML = Object.entries(state.config.retentions || {})
        .map(([key, label]) => `<option value="${escapeHtml(key)}"${key === state.config.defaultRetention ? ' selected' : ''}>${escapeHtml(label)}</option>`)
        .join('');
    } catch {
      state.config = { retentions: { '3600': '1 Hour', '86400': '1 Day', '604800': '1 Week' }, defaultRetention: '604800' };
      $('#retentionSelect').innerHTML = '<option value="3600">1 Hour</option><option value="86400">1 Day</option><option value="604800" selected>1 Week</option>';
    }
  }

  function bindEvents() {
    $$('.tab-btn[data-auth-tab]').forEach(button => button.addEventListener('click', () => {
      $$('.tab-btn[data-auth-tab]').forEach(item => item.classList.toggle('active', item === button));
      const tab = button.dataset.authTab;
      $('#loginForm').classList.toggle('hidden', tab !== 'login');
      $('#registerForm').classList.toggle('hidden', tab !== 'register');
      setMessage($('#authMessage'), '');
    }));
    $$('.tab-btn[data-tab]').forEach(button => button.addEventListener('click', () => switchTab(button.dataset.tab)));
    $('#loginForm').addEventListener('submit', login);
    $('#registerForm').addEventListener('submit', register);
    $('#uploadBtn').addEventListener('click', handleUpload);
    $('#myFilesBody').addEventListener('click', handleMyFilesClick);
    $('#mySharesBody').addEventListener('click', handleSharesClick);
    $('#adminFilesBody').addEventListener('click', handleAdminFilesClick);
    $('#createUserForm').addEventListener('submit', handleCreateUser);
    $('#usersBody').addEventListener('click', handleUsersClick);
  }

  async function init() {
    bindEvents();
    await loadConfig();
    if (state.token) {
      try {
        const data = await api('/auth/me');
        state.user = data.user;
        showApp();
        await loadAll();
        return;
      } catch (error) {
        saveToken('');
      }
    }
    showAuth();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
