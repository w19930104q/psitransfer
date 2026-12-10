const TOKEN_KEY = 'psit_token';

export function getToken() {
  try {
    return window.localStorage.getItem(TOKEN_KEY) || '';
  } catch (e) {
    return '';
  }
}

export function setToken(token) {
  try {
    if (token) window.localStorage.setItem(TOKEN_KEY, token);
    else window.localStorage.removeItem(TOKEN_KEY);
  } catch (e) {
    // Private mode or blocked storage: the session cookie can still authenticate requests.
  }
}

export function clearToken() {
  setToken('');
}

export function apiBase() {
  const baseHref = document.querySelector('base[href]')?.href || `${ window.location.origin }/`;
  return new URL('api/', baseHref).href;
}

export function authHeaders(headers = {}) {
  const token = getToken();
  return token ? { ...headers, Authorization: `Bearer ${ token }` } : { ...headers };
}

async function request(path, options = {}) {
  const response = await fetch(`${ apiBase().replace(/\/$/, '') }${ path }`, {
    credentials: 'same-origin',
    ...options,
    headers: authHeaders(options.headers || {}),
  });
  let data = null;
  try {
    data = await response.json();
  } catch (e) {
    data = null;
  }
  if (!response.ok) {
    const error = new Error(data?.error || `HTTP ${ response.status }`);
    error.status = response.status;
    error.data = data;
    throw error;
  }
  return data;
}

export function login(username, password) {
  return request('/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
}

export function register(username, password, displayName = '') {
  return request('/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password, displayName }),
  });
}

export function fetchMe() {
  return request('/auth/me');
}

export function logout() {
  return request('/auth/logout', { method: 'POST' }).catch(() => {});
}

export function createShare(fid, body = {}) {
  return request(`/files/${ encodeURIComponent(fid) }/shares`, {
    method: 'POST',
    body,
  });
}

export function consoleUrl() {
  const base = document.querySelector('base[href]')?.getAttribute('href') || '/';
  return new URL('console', new URL(base, window.location.origin).href).href;
}
