const state = {
  token: null,
  user: null,
  shares: [],
  storages: [],
  notifications: [],
  backups: [],
  logs: [],
  users: [],
  selectedShareId: null,
  searchResults: [],
  searchTerm: '',
};

const el = (id) => document.getElementById(id);

const statusChip = el('status-chip');
const authPanel = el('auth-panel');
const mainPanel = el('main-panel');
const loginError = el('login-error');
const welcome = el('welcome-text');
const usageList = el('usage-list');
const shareList = el('share-list');
const shareDetail = el('share-detail');
const notificationsList = el('notifications-list');
const backupList = el('backup-list');
const logList = el('log-list');
const adminPanel = el('admin-panel');
const createShareResult = el('create-share-result');
const createUserResult = el('create-user-result');
const shareSearchInput = el('share-search');
const pwPanel = el('pw-panel');
const pwResult = el('pw-result');
const detectStorageBtn = el('detect-storage-btn');

const formatBytes = (bytes) => {
  if (bytes == null) return '-';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[idx]}`;
};

const percent = (used, capacity) => {
  if (!capacity || capacity <= 0) return 0;
  return Math.min(100, Math.round((used / capacity) * 100));
};

const api = async (path, options = {}) => {
  const opts = {
    method: options.method || 'GET',
    headers: { 'Content-Type': 'application/json' },
  };
  if (state.token) {
    opts.headers.Authorization = `Bearer ${state.token}`;
  }
  if (options.body) {
    opts.body = JSON.stringify(options.body);
  }
  const res = await fetch(path, opts);
  if (!res.ok) {
    let payload = {};
    try {
      payload = await res.json();
    } catch {
      /* noop */
    }
    if (res.status === 401) {
      await logout(true);
      throw new Error('認証エラー。再ログインしてください。');
    }
    throw new Error(payload.error || 'APIエラー');
  }
  return res.json();
};

const setStatus = (text, tone = 'accent') => {
  statusChip.textContent = text;
  statusChip.classList.remove('ok', 'warn', 'crit');
  if (tone === 'ok') statusChip.classList.add('ok');
  if (tone === 'warn') statusChip.classList.add('warn');
  if (tone === 'crit') statusChip.classList.add('crit');
};

const updateStorageCapacity = async (id, name) => {
  const capacityGb = prompt(`${name} の容量(GB) を入力してください`, '');
  if (capacityGb === null || capacityGb === '') return;
  const usedGb = prompt('現在使用中容量(GB) を入力してください（空欄なら共有の利用量を採用）', '');
  const body = {
    capacityBytes: Number(capacityGb) * 1024 * 1024 * 1024,
  };
  if (usedGb !== null && usedGb !== '') {
    body.usedBytes = Number(usedGb) * 1024 * 1024 * 1024;
  }
  try {
    await api(`/storage/${id}/capacity`, { method: 'POST', body });
    await loadUsage();
  } catch (err) {
    alert(err.message);
  }
};

const renderUsage = () => {
  usageList.innerHTML =
    state.storages
      .map((s) => {
        const p = percent(s.usedBytes, s.capacityBytes);
        const adminAction =
          state.user?.role === 'admin'
            ? `<button class="ghost" data-edit-storage="${s.id}">容量を反映</button>`
            : '';
        return `
        <div class="list-item">
          <div>
            <strong>${s.name}</strong>
            <div class="help">${formatBytes(s.usedBytes)} / ${formatBytes(s.capacityBytes)}</div>
          </div>
          <div style="min-width:180px;">
            <div class="progress"><span style="width:${p}%;"></span></div>
            <div class="help">${p}% / SMART: ${s.smart?.lastStatus || 'unknown'}</div>
          </div>
          <div class="actions">${adminAction}</div>
        </div>
      `;
      })
      .join('') || '<p class="muted">データなし</p>';

  usageList.querySelectorAll('[data-edit-storage]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const storage = state.storages.find((s) => s.id === btn.dataset.editStorage);
      if (!storage) return;
      updateStorageCapacity(storage.id, storage.name);
    });
  });
};

const renderNotifications = () => {
  notificationsList.innerHTML =
    state.notifications
      .map((n) => {
        const tone = n.severity === 'critical' ? 'crit' : n.severity === 'warning' ? 'warn' : 'ok';
        return `
          <div class="list-item">
            <div>
              <div class="badge ${tone}">${n.severity}</div>
              <strong style="margin-left:6px;">${n.message}</strong>
              <div class="help">${new Date(n.timestamp).toLocaleString()} / target: ${n.target}</div>
            </div>
          </div>
        `;
      })
      .join('') || '<p class="muted">通知はありません</p>';
};

const renderBackups = () => {
  backupList.innerHTML =
    state.backups
      .map(
        (b) => `
      <div class="list-item">
        <div>
          <strong>${b.name}</strong>
          <div class="help">対象: ${b.sourceShareIds.join(', ')} / 保存先: ${b.targetStorageId}</div>
          <div class="help">最終結果: ${b.lastResult ? `${b.lastResult.status} @ ${b.lastResult.at}` : '未実行'}</div>
        </div>
        <button class="ghost" data-run-backup="${b.id}">実行</button>
      </div>
    `
      )
      .join('') || '<p class="muted">バックアップジョブはありません</p>';
  backupList.querySelectorAll('[data-run-backup]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await api(`/backups/${btn.dataset.runBackup}/run`, { method: 'POST', body: { simulateFailure: false } });
        await loadBackups();
        await loadNotifications();
      } catch (err) {
        alert(err.message);
      } finally {
        btn.disabled = false;
      }
    })
  );
};

const renderShareList = () => {
  shareList.innerHTML =
    state.shares
      .map((s) => {
        const p = percent(s.usageBytes, s.quotaBytes || 1);
        const active = state.selectedShareId === s.id ? 'accent' : '';
        return `
        <div class="list-item">
          <div>
            <strong>${s.name}</strong>
            <div class="help">オーナー: ${s.ownerId} / 使用率 ${p}%</div>
          </div>
          <div class="actions">
            ${s.locked ? '<span class="badge warn">ロック中</span>' : ''}
            <button class="ghost ${active}" data-open-share="${s.id}">開く</button>
          </div>
        </div>
      `;
      })
      .join('') || '<p class="muted">共有フォルダがありません</p>';
  shareList.querySelectorAll('[data-open-share]').forEach((btn) =>
    btn.addEventListener('click', () => {
      state.selectedShareId = btn.dataset.openShare;
      state.searchTerm = '';
      state.searchResults = [];
      shareSearchInput.value = '';
      renderShareList();
      renderShareDetail();
    })
  );
};

const renderShareDetail = () => {
  const share = state.shares.find((s) => s.id === state.selectedShareId);
  if (!share) {
    shareDetail.innerHTML = '<p class="muted">共有を選択してください</p>';
    return;
  }
  const term = state.searchTerm.toLowerCase();
  const filesSource = term && state.searchResults.length ? state.searchResults : share.files || [];
  const activeFiles = filesSource.filter((f) => !f.deleted);
  const deletedFiles = share.files.filter((f) => f.deleted);
  const recent = [...activeFiles]
    .sort((a, b) => new Date(b.updatedAt || b.createdAt) - new Date(a.updatedAt || a.createdAt))
    .slice(0, 5);
  const p = percent(share.usageBytes, share.quotaBytes || 1);

  shareDetail.innerHTML = `
    <div class="toolbar">
      <div>
        <p class="eyebrow">共有詳細</p>
        <h3>${share.name}</h3>
        <div class="help">使用率 ${p}% (${formatBytes(share.usageBytes)} / ${formatBytes(share.quotaBytes)})</div>
      </div>
      <div class="actions">
        <button class="ghost" data-toggle-lock="${share.id}">${share.locked ? 'ロック解除' : 'ロック'}</button>
      </div>
    </div>

    <form id="file-form" class="grid" style="margin-top:12px;">
      <label class="field">
        <span>パス</span>
        <input type="text" id="file-path" placeholder="例: docs/manual.pdf" required />
      </label>
      <label class="field">
        <span>サイズ (MB)</span>
        <input type="number" id="file-size" min="0" step="1" value="10" />
      </label>
      <div class="actions">
        <button type="submit" class="primary">追加/更新</button>
        <span class="muted small">バージョンは自動管理されます</span>
      </div>
    </form>

    <div class="stack" style="margin-top:12px;">
      <h4>ファイル一覧</h4>
      <table class="table">
        <thead>
          <tr><th>パス</th><th>サイズ</th><th>Ver</th><th>更新</th><th></th></tr>
        </thead>
        <tbody>
          ${
            activeFiles.length
              ? activeFiles
                  .map(
                    (f) => `
              <tr>
                <td>${f.path}</td>
                <td>${formatBytes(f.sizeBytes)}</td>
                <td>${f.version}</td>
                <td>${new Date(f.updatedAt || f.createdAt).toLocaleString()}</td>
                <td>
                  <button class="ghost" data-delete="${f.id}">ゴミ箱へ</button>
                </td>
              </tr>
            `
                  )
                  .join('')
              : '<tr><td colspan="5" class="muted">一致するファイルがありません</td></tr>'
          }
        </tbody>
      </table>
    </div>

    <div class="stack" style="margin-top:12px;">
      <h4>最近使った</h4>
      <div class="list">
        ${
          recent.length
            ? recent
                .map(
                  (f) => `
              <div class="list-item">
                <div>
                  <strong>${f.path}</strong>
                  <div class="help">ver ${f.version} / ${new Date(f.updatedAt || f.createdAt).toLocaleString()}</div>
                </div>
                <button class="ghost" data-restore-group="${f.versionGroup}">このバージョンに戻す</button>
              </div>
            `
                )
                .join('')
            : '<p class="muted">履歴がありません</p>'
        }
      </div>
    </div>

    <div class="stack" style="margin-top:12px;">
      <h4>ゴミ箱</h4>
      <div class="list">
        ${
          deletedFiles.length
            ? deletedFiles
                .map(
                  (f) => `
              <div class="list-item">
                <div>
                  <strong>${f.path}</strong>
                  <div class="help">ver ${f.version} / 削除: ${new Date(f.deletedAt || f.updatedAt).toLocaleString()}</div>
                </div>
                <button class="ghost" data-restore="${f.id}">復元</button>
              </div>
            `
                )
                .join('')
            : '<p class="muted">ゴミ箱は空です</p>'
        }
      </div>
    </div>
  `;

  const fileForm = document.getElementById('file-form');
  fileForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const pathValue = el('file-path').value.trim();
    const sizeMb = Number(el('file-size').value || 0);
    try {
      await api(`/shares/${share.id}/files`, { method: 'POST', body: { path: pathValue, sizeBytes: sizeMb * 1024 * 1024 } });
      state.searchTerm = '';
      shareSearchInput.value = '';
      await loadShares();
    } catch (err) {
      alert(err.message);
    }
  });

  shareDetail.querySelectorAll('[data-delete]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      try {
        await api(`/shares/${share.id}/files/${btn.dataset.delete}/delete`, { method: 'POST' });
        await loadShares();
      } catch (err) {
        alert(err.message);
      }
    })
  );

  shareDetail.querySelectorAll('[data-restore]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      try {
        await api(`/shares/${share.id}/recycle/${btn.dataset.restore}/restore`, { method: 'POST' });
        await loadShares();
      } catch (err) {
        alert(err.message);
      }
    })
  );

  shareDetail.querySelectorAll('[data-restore-group]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      try {
        await api(`/shares/${share.id}/versions/${btn.dataset.restoreGroup}/restore`, { method: 'POST' });
        await loadShares();
      } catch (err) {
        alert(err.message);
      }
    })
  );

  const lockBtn = shareDetail.querySelector('[data-toggle-lock]');
  lockBtn.addEventListener('click', async () => {
    try {
      await api(`/shares/${share.id}/lock`, { method: 'POST', body: { locked: !share.locked } });
      await loadShares();
    } catch (err) {
      alert(err.message);
    }
  });
};

const renderLogs = () => {
  if (state.user?.role !== 'admin') return;
  logList.innerHTML =
    state.logs
      .map(
        (l) => `
      <div class="list-item">
        <div>
          <div class="badge ${l.level === 'error' ? 'crit' : 'ok'}">${l.level}</div>
          <strong style="margin-left:6px;">${l.message}</strong>
          <div class="help">${new Date(l.timestamp).toLocaleString()}</div>
        </div>
      </div>
    `
      )
      .join('') || '<p class="muted">ログなし</p>';
};

const populateOwners = () => {
  const ownerSelect = el('share-owner');
  ownerSelect.innerHTML = state.users.map((u) => `<option value="${u.id}">${u.username} (${u.role})</option>`).join('');
};

const renderAdminPanel = () => {
  if (state.user?.role === 'admin') {
    adminPanel.classList.remove('hidden');
    populateOwners();
    renderLogs();
  } else {
    adminPanel.classList.add('hidden');
  }
};

const renderPasswordPanel = () => {
  if (state.user?.requiresPasswordChange) {
    pwPanel.classList.remove('hidden');
  } else {
    pwPanel.classList.add('hidden');
  }
};

const loadUsage = async () => {
  const data = await api('/usage');
  state.storages = data.storages || [];
  renderUsage();
};

const loadShares = async () => {
  const data = await api('/shares');
  state.shares = data.shares || [];
  if (!state.selectedShareId && state.shares.length) {
    state.selectedShareId = state.shares[0].id;
  } else if (state.selectedShareId && !state.shares.find((s) => s.id === state.selectedShareId)) {
    state.selectedShareId = state.shares[0]?.id || null;
  }
  renderShareList();
  renderShareDetail();
};

const loadNotifications = async () => {
  const data = await api('/notifications');
  state.notifications = data.notifications || [];
  renderNotifications();
};

const loadBackups = async () => {
  const data = await api('/backups');
  state.backups = data.backups || [];
  renderBackups();
};

const loadLogs = async () => {
  if (state.user?.role !== 'admin') return;
  const data = await api('/logs');
  state.logs = data.logs || [];
  renderLogs();
};

const loadUsers = async () => {
  if (state.user?.role !== 'admin') return;
  const data = await api('/users');
  state.users = data.users || [];
  populateOwners();
};

const refreshAll = async () => {
  setStatus('更新中...', 'warn');
  try {
    await Promise.all([loadUsage(), loadShares(), loadNotifications(), loadBackups(), loadLogs(), loadUsers()]);
    renderAdminPanel();
    renderPasswordPanel();
    setStatus(`ログイン中: ${state.user.username}`);
  } catch (err) {
    alert(err.message);
    setStatus('エラー', 'crit');
  }
};

const handleSearch = async (term) => {
  state.searchTerm = term;
  if (!term) {
    state.searchResults = [];
    renderShareDetail();
    return;
  }
  const share = state.shares.find((s) => s.id === state.selectedShareId);
  if (!share) return;
  try {
    const data = await api(`/shares/${share.id}/search?q=${encodeURIComponent(term)}`);
    state.searchResults = data.matches || [];
    renderShareDetail();
  } catch (err) {
    alert(err.message);
  }
};

const login = async (username, password) => {
  const data = await api('/auth/login', { method: 'POST', body: { username, password } });
  state.token = data.token;
  state.user = data.user;
  welcome.textContent = `ようこそ、${data.user.username} (${data.user.role})`;
  authPanel.classList.add('hidden');
  mainPanel.classList.remove('hidden');
  if (data.requiresPasswordChange) {
    alert('初期パスワードが未変更です。プロフィールから変更してください。');
  }
  renderPasswordPanel();
  await refreshAll();
};

const logout = async (silent = false) => {
  try {
    if (state.token) await api('/auth/logout', { method: 'POST' });
  } catch {
    /* silent */
  }
  state.token = null;
  state.user = null;
  state.shares = [];
  state.storages = [];
  authPanel.classList.remove('hidden');
  mainPanel.classList.add('hidden');
  pwPanel.classList.add('hidden');
  setStatus('未ログイン', 'warn');
  if (!silent) {
    alert('ログアウトしました');
  }
};

document.getElementById('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  loginError.textContent = '';
  const username = el('username').value.trim();
  const password = el('password').value;
  try {
    await login(username, password);
  } catch (err) {
    loginError.textContent = err.message;
  }
});

document.getElementById('logout-btn').addEventListener('click', () => logout(false));
document.getElementById('refresh-btn').addEventListener('click', refreshAll);

shareSearchInput.addEventListener('input', (e) => {
  const term = e.target.value.trim();
  handleSearch(term);
});

document.getElementById('demo-health').addEventListener('click', async () => {
  try {
    const data = await api('/health');
    alert(`ヘルス: ${data.status}, version: ${data.version}`);
  } catch (err) {
    alert(err.message);
  }
});

document.getElementById('create-share-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = el('share-name').value.trim();
  const ownerId = el('share-owner').value;
  const quotaGb = el('share-quota').value;
  createShareResult.textContent = '';
  try {
    await api('/shares', {
      method: 'POST',
      body: {
        name,
        ownerId,
        quotaBytes: quotaGb ? Number(quotaGb) * 1024 * 1024 * 1024 : undefined,
      },
    });
    el('share-name').value = '';
    el('share-quota').value = '';
    createShareResult.textContent = '作成しました';
    await Promise.all([loadShares(), loadUsage()]);
  } catch (err) {
    createShareResult.textContent = err.message;
  }
});

document.getElementById('create-user-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const username = el('new-username').value.trim();
  const password = el('new-password').value;
  const role = el('new-role').value;
  createUserResult.textContent = '';
  try {
    await api('/users', { method: 'POST', body: { username, password, role } });
    el('new-username').value = '';
    el('new-password').value = '';
    el('new-role').value = 'user';
    createUserResult.textContent = 'ユーザーを作成しました';
    await loadUsers();
  } catch (err) {
    createUserResult.textContent = err.message;
  }
});

document.getElementById('pw-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const current = el('pw-current').value;
  const next = el('pw-new').value;
  const confirm = el('pw-confirm').value;
  pwResult.textContent = '';
  if (next !== confirm) {
    pwResult.textContent = '新しいパスワードが一致しません';
    return;
  }
  try {
    await api('/auth/password', { method: 'POST', body: { currentPassword: current, newPassword: next } });
    pwResult.textContent = '変更しました。再ログインを推奨します。';
    state.user.requiresPasswordChange = false;
    renderPasswordPanel();
  } catch (err) {
    pwResult.textContent = err.message;
  }
});

detectStorageBtn.addEventListener('click', async () => {
  detectStorageBtn.disabled = true;
  try {
    await api('/storage/detect', { method: 'POST' });
    await loadUsage();
    setStatus(`ログイン中: ${state.user?.username || ''}`);
  } catch (err) {
    alert(err.message);
  } finally {
    detectStorageBtn.disabled = false;
  }
});

// 初期状態
adminPanel.classList.add('hidden');
pwPanel.classList.add('hidden');
setStatus('未ログイン', 'warn');
