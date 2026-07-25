let csrfToken = '';

const $ = (sel) => document.querySelector(sel);
const views = {
  loading: $('#view-loading'),
  setup: $('#view-setup'),
  login: $('#view-login'),
  app: $('#view-app'),
};

function show(name) {
  Object.entries(views).forEach(([k, el]) => {
    el.classList.toggle('hidden', k !== name);
  });
}

function readCsrfCookie() {
  const match = document.cookie.match(/(?:^|; )orbit_runner_csrf=([^;]*)/);
  return match ? decodeURIComponent(match[1]) : '';
}

async function api(path, opts = {}) {
  const method = (opts.method || 'GET').toUpperCase();
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (method !== 'GET' && method !== 'HEAD') {
    const csrf = csrfToken || readCsrfCookie();
    if (csrf) headers['x-orbit-csrf'] = csrf;
  }
  const res = await fetch(path, {
    credentials: 'include',
    ...opts,
    headers,
  });
  const data = await res.json().catch(() => ({}));
  if (data.csrf) csrfToken = data.csrf;
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

async function boot() {
  show('loading');
  const status = await api('/api/public/status');
  if (status.setupRequired) {
    show('setup');
    const params = new URLSearchParams(location.search);
    const fromQuery = params.get('setupToken') || params.get('token');
    if (status.setupTokenRequired || fromQuery) {
      $('#setup-token-label').classList.remove('hidden');
      if (fromQuery) {
        const input = document.querySelector('#setup-form [name=setupToken]');
        if (input) input.value = fromQuery;
      }
    }
    return;
  }
  try {
    const me = await api('/api/me');
    if (me.csrf) csrfToken = me.csrf;
    show('app');
    await refreshAll();
  } catch {
    show('login');
  }
}

$('#setup-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    const setupToken = (fd.get('setupToken') || '').toString().trim() || undefined;
    const data = await api('/api/setup', {
      method: 'POST',
      body: JSON.stringify({
        password: fd.get('password'),
        ...(setupToken ? { setupToken } : {}),
      }),
      headers: setupToken ? { 'x-orbit-setup-token': setupToken } : undefined,
    });
    if (data.csrf) csrfToken = data.csrf;
    show('app');
    await refreshAll();
  } catch (err) {
    $('#setup-error').textContent = err.message;
  }
});

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    const data = await api('/api/login', {
      method: 'POST',
      body: JSON.stringify({ password: fd.get('password') }),
    });
    if (data.csrf) csrfToken = data.csrf;
    show('app');
    await refreshAll();
  } catch (err) {
    $('#login-error').textContent = err.message;
  }
});

$('#btn-pair').addEventListener('click', async () => {
  const data = await api('/api/pairing', { method: 'POST' });
  $('#pair-box').classList.remove('hidden');
  $('#pair-code').textContent = data.code;
  const mins = Math.round((data.expiresAt - Date.now()) / 60000);
  $('#pair-meta').textContent = `Expires in ~${mins} min · ${data.hint}`;
});

$('#btn-refresh').addEventListener('click', () => refreshAll());
$('#btn-logout').addEventListener('click', async () => {
  await api('/api/logout', { method: 'POST' });
  csrfToken = '';
  show('login');
});
$('#btn-stop').addEventListener('click', async () => {
  if (!confirm('Cancel all tasks and stop containers?')) return;
  await api('/api/emergency-stop', { method: 'POST' });
  await refreshAll();
});

async function refreshAll() {
  await Promise.all([loadTasks(), loadDevices()]);
}

const TERMINAL_STATES = new Set(['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'LOST']);
const OK_STATES = new Set(['COMPLETED']);
const BAD_STATES = new Set(['FAILED', 'TIMED_OUT', 'LOST']);

function stateTone(state) {
  if (OK_STATES.has(state)) return 'ok';
  if (BAD_STATES.has(state)) return 'bad';
  if (state === 'CANCELLED') return 'muted';
  return 'active';
}

function fmtTime(ms) {
  if (!ms) return '—';
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return '—';
  }
}

function fmtDuration(a, b) {
  if (!a || !b || b < a) return '';
  const s = Math.round((b - a) / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rs = s % 60;
  if (m < 60) return `${m}m ${rs}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function detailRow(label, value, opts = {}) {
  if (value === null || value === undefined || value === '') return '';
  const cls = opts.mono ? 'dv mono' : 'dv';
  const link = opts.link
    ? `<a class="${cls}" href="${escapeHtml(value)}" target="_blank" rel="noopener noreferrer">${escapeHtml(value)}</a>`
    : `<span class="${cls}">${escapeHtml(value)}</span>`;
  return `<div class="drow"><span class="dk">${escapeHtml(label)}</span>${link}</div>`;
}

async function loadTasks() {
  const { tasks } = await api('/api/tasks');
  const el = $('#task-list');
  if (!tasks.length) {
    el.innerHTML = '<p class="muted">No tasks yet.</p>';
    return;
  }
  el.innerHTML = tasks
    .map((t) => {
      const tone = stateTone(t.state);
      const active = !TERMINAL_STATES.has(t.state);
      const duration = fmtDuration(t.createdAt, t.updatedAt);
      const repo = t.git && t.git.repoUrl ? t.git.repoUrl : '';
      const branch = t.git && t.git.branch ? t.git.branch : '';
      const commit = t.git && t.git.commit ? t.git.commit : '';
      const model = t.model ? `${t.model.provider} · ${t.model.modelId}` : '';
      const details = [
        detailRow('Prompt', t.promptFull || t.prompt),
        t.error ? detailRow('Error', t.error) : '',
        model ? detailRow('Model', model) : '',
        repo ? detailRow('Repository', repo, { link: true, mono: true }) : '',
        branch ? detailRow('Branch', branch, { mono: true }) : '',
        commit ? detailRow('Commit', commit, { mono: true }) : '',
        t.workspacePath ? detailRow('Workspace', t.workspacePath, { mono: true }) : '',
        detailRow('Task ID', t.taskId, { mono: true }),
        detailRow('Created', fmtTime(t.createdAt)),
        detailRow('Updated', `${fmtTime(t.updatedAt)}${duration ? ` · ${duration}` : ''}`),
      ]
        .filter(Boolean)
        .join('');
      return `
    <div class="task" data-task="${escapeHtml(t.taskId)}">
      <button type="button" class="task-head" aria-expanded="false" data-toggle="${escapeHtml(t.taskId)}">
        <span class="chev" aria-hidden="true"></span>
        <span class="task-main">
          <span class="state state-${tone}">${escapeHtml(t.state)}</span>
          <span class="prompt">${escapeHtml(t.prompt)}${(t.promptFull || '').length > (t.prompt || '').length ? '…' : ''}</span>
        </span>
      </button>
      ${active ? `<button type="button" class="ghost task-cancel" data-cancel="${escapeHtml(t.taskId)}">Cancel</button>` : ''}
      <div class="task-details" hidden>${details}</div>
    </div>`;
    })
    .join('');
  el.querySelectorAll('[data-toggle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const wrap = btn.closest('.task');
      const details = wrap.querySelector('.task-details');
      const open = btn.getAttribute('aria-expanded') === 'true';
      btn.setAttribute('aria-expanded', open ? 'false' : 'true');
      wrap.classList.toggle('open', !open);
      details.hidden = open;
    });
  });
  el.querySelectorAll('[data-cancel]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      btn.disabled = true;
      try {
        await api(`/api/tasks/${btn.dataset.cancel}/cancel`, { method: 'POST' });
      } finally {
        await loadTasks();
      }
    });
  });
}

async function loadDevices() {
  const { devices } = await api('/api/devices');
  const el = $('#device-list');
  el.innerHTML = devices.length
    ? devices
        .map(
          (d) => `<li>
            <span>${escapeHtml(d.deviceName)} <span class="muted">${d.revokedAt ? '(revoked)' : ''}</span></span>
            ${d.revokedAt ? '' : `<button type="button" class="ghost" data-revoke="${d.deviceId}">Revoke</button>`}
          </li>`,
        )
        .join('')
    : '<li class="muted">No paired devices</li>';
  el.querySelectorAll('[data-revoke]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api(`/api/devices/${btn.dataset.revoke}/revoke`, { method: 'POST' });
      await loadDevices();
    });
  });
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

boot().catch((err) => {
  $('#view-loading').textContent = `Failed to load: ${err.message}`;
});
