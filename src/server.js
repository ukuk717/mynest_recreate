const express = require('express');
const helmet = require('helmet');
const path = require('path');
const bcrypt = require('bcryptjs');
const { v4: uuid } = require('uuid');
const { diskSync } = require('node-disk-info');
const {
  port,
  sessionDurationMs,
  defaultAdminPassword,
  passwordSaltRounds,
  defaultStorages,
} = require('./config');
const { DataStore, appendSecurityLog } = require('./store');

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.static(path.join(__dirname, '..', 'public')));

const store = new DataStore();

const normalizeIp = (req) => {
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded && typeof forwarded === 'string') {
    return forwarded.split(',')[0].trim();
  }
  return (req.ip || '').replace('::ffff:', '') || 'unknown';
};

const sanitizeUser = (user) => {
  if (!user) return null;
  const clone = { ...user };
  delete clone.passwordHash;
  delete clone.secretAnswerHash;
  return clone;
};

const extractToken = (req) => {
  const auth = req.headers.authorization;
  if (auth && auth.startsWith('Bearer ')) {
    return auth.slice('Bearer '.length).trim();
  }
  const headerToken = req.headers['x-session-token'];
  if (headerToken && typeof headerToken === 'string') {
    return headerToken;
  }
  return null;
};

const purgeExpiredSessions = async () => {
  const now = Date.now();
  await store.update((draft) => {
    draft.sessions = draft.sessions.filter((s) => now - new Date(s.createdAt).getTime() < sessionDurationMs);
  });
};

const findSession = (token) => {
  return store.state.sessions.find((s) => s.token === token);
};

const requireAuth = (options = {}) => {
  const { role } = options;
  return async (req, res, next) => {
    const token = extractToken(req);
    if (!token) return res.status(401).json({ error: 'missing_token' });
    await purgeExpiredSessions();
    const session = findSession(token);
    if (!session) return res.status(401).json({ error: 'invalid_session' });
    const ip = normalizeIp(req);
    if (session.ip !== ip) {
      await store.update((draft) => {
        draft.sessions = draft.sessions.filter((s) => s.token !== token);
      });
      return res.status(401).json({ error: 'ip_mismatch' });
    }
    const user = store.state.users.find((u) => u.id === session.userId);
    if (!user) return res.status(401).json({ error: 'user_not_found' });
    if (role && user.role !== role) return res.status(403).json({ error: 'forbidden' });
    req.user = user;
    req.session = session;
    next();
  };
};

const usagePercent = (used, capacity) => {
  if (!capacity || capacity <= 0) return 0;
  return Math.min(100, Math.round((used / capacity) * 100));
};

const notify = async ({ target, severity = 'info', message, forced = false, meta = {} }) => {
  const payload = await store.pushNotification({ target, severity, message, forced, meta });
  await store.addLog(severity === 'critical' ? 'error' : 'info', message);
  return payload;
};

const enforceUsageThresholds = async (share) => {
  const state = store.state;
  const storage = state.storages.find((s) => s.id === share.storageId) || defaultStorages[1];
  const capacity = share.quotaBytes || storage.capacityBytes;
  const percent = usagePercent(share.usageBytes || 0, capacity);
  const folderThreshold = state.usageThresholds.share[share.id];
  if (folderThreshold && folderThreshold.enabled && percent >= folderThreshold.thresholdPercent) {
    await notify({
      target: 'user',
      severity: 'warning',
      message: `Share "${share.name}" usage is at ${percent}%`,
      forced: false,
      meta: { shareId: share.id, type: 'share_usage' },
    });
  }

  const ownerThreshold = state.usageThresholds.user[share.ownerId];
  if (ownerThreshold && ownerThreshold.enabled && percent >= ownerThreshold.thresholdPercent) {
    await notify({
      target: 'admin',
      severity: 'warning',
      message: `User ${share.ownerId} usage reached ${percent}% on share ${share.name}`,
      forced: false,
      meta: { shareId: share.id, type: 'user_usage' },
    });
  }
};

const bumpStorageUsage = (storages, storageId, delta) => {
  return storages.map((storage) => {
    if (storage.id !== storageId) return storage;
    const nextValue = Math.max(0, (storage.usedBytes || 0) + delta);
    return {
      ...storage,
      usedBytes: Math.min(storage.capacityBytes || nextValue, nextValue),
    };
  });
};

const loadShare = (shareId) => store.state.shares.find((s) => s.id === shareId);

const refreshShareUsage = (share) => {
  const usage = (share.files || []).filter((f) => !f.deleted).reduce((sum, f) => sum + (f.sizeBytes || 0), 0);
  share.usageBytes = usage;
  return share;
};

const addFileVersion = (share, storages, fileInput) => {
  const now = new Date().toISOString();
  const existingVersions = (share.files || []).filter((f) => f.path === fileInput.path);
  const nextVersion = existingVersions.length ? Math.max(...existingVersions.map((f) => f.version)) + 1 : 1;
  const versionGroup =
    existingVersions.length && existingVersions[0].versionGroup ? existingVersions[0].versionGroup : uuid();
  const newEntry = {
    id: uuid(),
    versionGroup,
    version: nextVersion,
    path: fileInput.path,
    sizeBytes: fileInput.sizeBytes || 0,
    deleted: false,
    createdAt: now,
    updatedAt: now,
  };
  share.files = [...(share.files || []).map((f) => (f.path === fileInput.path ? { ...f, updatedAt: now } : f)), newEntry];
  refreshShareUsage(share);
  share.updatedAt = now;
  return {
    newEntry,
    storages: bumpStorageUsage(storages, share.storageId, fileInput.sizeBytes || 0),
  };
};

const deleteFile = (share, storages, fileId) => {
  const file = (share.files || []).find((f) => f.id === fileId);
  if (!file || file.deleted) return null;
  file.deleted = true;
  file.deletedAt = new Date().toISOString();
  refreshShareUsage(share);
  return {
    file,
    storages: bumpStorageUsage(storages, share.storageId, -(file.sizeBytes || 0)),
  };
};

const restoreFile = (share, storages, fileId) => {
  const file = (share.files || []).find((f) => f.id === fileId);
  if (!file || !file.deleted) return null;
  file.deleted = false;
  file.deletedAt = null;
  file.restoredAt = new Date().toISOString();
  refreshShareUsage(share);
  return {
    file,
    storages: bumpStorageUsage(storages, share.storageId, file.sizeBytes || 0),
  };
};

const restoreVersionGroup = (share, storages, groupId) => {
  const group = (share.files || []).filter((f) => f.versionGroup === groupId);
  if (!group.length) return null;
  refreshShareUsage(share);
  const before = share.usageBytes || 0;
  const latest = group.reduce((prev, cur) => (cur.version > prev.version ? cur : prev), group[0]);
  group.forEach((file) => {
    file.deleted = file.id !== latest.id;
  });
  latest.deleted = false;
  latest.restoredAt = new Date().toISOString();
  refreshShareUsage(share);
  const after = share.usageBytes || 0;
  return {
    file: latest,
    storages: bumpStorageUsage(storages, share.storageId, after - before),
  };
};

const normalizeDetectedBytes = (value) => {
  const num = Number(value);
  if (Number.isNaN(num) || num <= 0) return null;
  return num > 1e12 ? num : num * 1024;
};

const detectDisks = () => {
  try {
    const disks = diskSync();
    return disks
      .map((d) => ({
        mount: d.mounted || d.mountpoint || d.mount || '',
        totalBytes: normalizeDetectedBytes(d.blocks || d.size),
        usedBytes: normalizeDetectedBytes(d.used || d.capacity),
      }))
      .filter((d) => d.totalBytes);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('disk detection failed', err);
    return [];
  }
};

const mapDetectedToStorages = (detected, storages, shares) => {
  if (!detected.length) return storages;
  const usageByStorage = shares.reduce((acc, s) => {
    acc[s.storageId] = (acc[s.storageId] || 0) + (s.usageBytes || 0);
    return acc;
  }, {});
  const sorted = [...detected].sort((a, b) => (b.totalBytes || 0) - (a.totalBytes || 0));
  const systemCandidate =
    sorted.find((d) => d.mount === '/' || /^.:\\?$/.test(d.mount || '')) || sorted[0] || null;
  const largest = sorted[0] || null;
  const second = sorted[1] || largest;

  return storages.map((s) => {
    let detectedTarget = null;
    if (s.type === 'system') detectedTarget = systemCandidate || largest;
    else if (s.type === 'backup') detectedTarget = second || largest;
    else detectedTarget = largest;
    if (!detectedTarget || !detectedTarget.totalBytes) return s;
    const usageFloor = usageByStorage[s.id] || 0;
    const detectedUsed = Math.max(detectedTarget.usedBytes || usageFloor, usageFloor);
    const cap = detectedTarget.totalBytes;
    const used = Math.min(cap, detectedUsed);
    return { ...s, capacityBytes: cap, usedBytes: used };
  });
};

app.get('/health', (req, res) => {
  res.json({ status: 'ok', version: '0.1.0' });
});

app.post('/auth/login', async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'missing_credentials' });
  const user = store.state.users.find((u) => u.username === username);
  if (!user) return res.status(401).json({ error: 'invalid_credentials' });
  const match = await bcrypt.compare(password, user.passwordHash);
  if (!match) return res.status(401).json({ error: 'invalid_credentials' });
  const ip = normalizeIp(req);
  const token = uuid();
  await store.update((draft) => {
    draft.sessions.push({ token, userId: user.id, ip, createdAt: new Date().toISOString() });
  });
  await store.addLog('info', `User ${user.username} logged in`);
  res.json({
    token,
    user: sanitizeUser(user),
    requiresPasswordChange: !!user.requiresPasswordChange,
  });
});

app.post('/auth/logout', requireAuth(), async (req, res) => {
  const token = extractToken(req);
  await store.update((draft) => {
    draft.sessions = draft.sessions.filter((s) => s.token !== token);
  });
  res.json({ ok: true });
});

app.post('/auth/password', requireAuth(), async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!currentPassword || !newPassword) return res.status(400).json({ error: 'missing_password' });
  const user = req.user;
  const ok = await bcrypt.compare(currentPassword, user.passwordHash);
  if (!ok) return res.status(401).json({ error: 'invalid_current_password' });
  const hash = await bcrypt.hash(newPassword, passwordSaltRounds);
  await store.update((draft) => {
    const target = draft.users.find((u) => u.id === user.id);
    if (target) {
      target.passwordHash = hash;
      target.requiresPasswordChange = false;
      target.updatedAt = new Date().toISOString();
    }
    if (user.username === 'admin') {
      draft.security.adminPasswordChanged = true;
    }
  });
  await appendSecurityLog(`Password changed for user ${user.username}`);
  res.json({ ok: true });
});

app.post('/auth/secret-question', requireAuth(), async (req, res) => {
  const { question, answer } = req.body || {};
  if (!question || !answer) return res.status(400).json({ error: 'missing_question' });
  const answerHash = await bcrypt.hash(answer, passwordSaltRounds);
  await store.update((draft) => {
    const target = draft.users.find((u) => u.id === req.user.id);
    if (target) {
      target.secretQuestion = question;
      target.secretAnswerHash = answerHash;
      target.updatedAt = new Date().toISOString();
    }
  });
  res.json({ ok: true });
});

app.post('/auth/recover', async (req, res) => {
  const { username, answer, newPassword } = req.body || {};
  if (!username || !answer || !newPassword) return res.status(400).json({ error: 'missing_fields' });
  const user = store.state.users.find((u) => u.username === username);
  if (!user || !user.secretAnswerHash) return res.status(400).json({ error: 'unrecoverable' });
  const valid = await bcrypt.compare(answer, user.secretAnswerHash);
  if (!valid) return res.status(401).json({ error: 'invalid_answer' });
  const hash = await bcrypt.hash(newPassword, passwordSaltRounds);
  await store.update((draft) => {
    const target = draft.users.find((u) => u.id === user.id);
    if (target) {
      target.passwordHash = hash;
      target.requiresPasswordChange = false;
      target.updatedAt = new Date().toISOString();
    }
  });
  await appendSecurityLog(`Password recovered for user ${username} via secret question`);
  res.json({ ok: true });
});

app.post('/auth/recovery-token', requireAuth({ role: 'admin' }), async (req, res) => {
  const token = uuid();
  const expiresAt = new Date(Date.now() + 1000 * 60 * 60 * 2).toISOString();
  await store.update((draft) => {
    draft.security.recoveryTokens.push({ token, expiresAt, createdAt: new Date().toISOString() });
  });
  await appendSecurityLog('Recovery token issued for USB fallback');
  res.json({ token, expiresAt });
});

app.post('/auth/use-recovery-token', async (req, res) => {
  const { token, username, newPassword } = req.body || {};
  if (!token || !username || !newPassword) return res.status(400).json({ error: 'missing_fields' });
  const now = Date.now();
  const entry = store.state.security.recoveryTokens.find((t) => t.token === token);
  if (!entry || new Date(entry.expiresAt).getTime() < now) return res.status(400).json({ error: 'invalid_token' });
  const user = store.state.users.find((u) => u.username === username);
  if (!user) return res.status(404).json({ error: 'user_not_found' });
  const hash = await bcrypt.hash(newPassword, passwordSaltRounds);
  await store.update((draft) => {
    draft.security.recoveryTokens = draft.security.recoveryTokens.filter((t) => t.token !== token);
    const target = draft.users.find((u) => u.id === user.id);
    if (target) {
      target.passwordHash = hash;
      target.requiresPasswordChange = false;
      target.updatedAt = new Date().toISOString();
    }
    draft.sessions = draft.sessions.filter((s) => s.userId !== user.id);
  });
  await appendSecurityLog(`Recovery token used for user ${username}`);
  res.json({ ok: true });
});

app.get('/auth/password-warning', requireAuth(), async (req, res) => {
  const admin = store.state.users.find((u) => u.username === 'admin');
  res.json({ requiresPasswordChange: admin ? !!admin.requiresPasswordChange : true });
});

app.get('/users', requireAuth({ role: 'admin' }), (req, res) => {
  res.json({ users: store.state.users.map(sanitizeUser) });
});

app.post('/users', requireAuth({ role: 'admin' }), async (req, res) => {
  const { username, password, role = 'user' } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'missing_fields' });
  if (store.state.users.some((u) => u.username === username)) {
    return res.status(400).json({ error: 'user_exists' });
  }
  const hash = await bcrypt.hash(password, passwordSaltRounds);
  const now = new Date().toISOString();
  const user = {
    id: uuid(),
    username,
    role,
    passwordHash: hash,
    requiresPasswordChange: true,
    secretQuestion: null,
    secretAnswerHash: null,
    notifications: { enabled: true, forceCritical: true },
    createdAt: now,
    updatedAt: now,
  };
  await store.update((draft) => {
    draft.users.push(user);
  });
  res.status(201).json({ user: sanitizeUser(user) });
});

app.patch('/users/:id/notifications', requireAuth(), async (req, res) => {
  const { enabled, forceCritical } = req.body || {};
  const targetId = req.params.id;
  if (req.user.id !== targetId && req.user.role !== 'admin') {
    return res.status(403).json({ error: 'forbidden' });
  }
  await store.update((draft) => {
    const target = draft.users.find((u) => u.id === targetId);
    if (target) {
      target.notifications = {
        enabled: enabled == null ? target.notifications.enabled : !!enabled,
        forceCritical: forceCritical == null ? target.notifications.forceCritical : !!forceCritical,
      };
    }
  });
  res.json({ ok: true });
});

app.get('/storage', requireAuth(), (req, res) => {
  res.json({
    storages: store.state.storages.map((s) => ({
      id: s.id,
      name: s.name,
      type: s.type,
      capacityBytes: s.capacityBytes,
      usedBytes: s.usedBytes,
      status: s.status,
      smart: s.smart,
      raid: s.raid,
    })),
  });
});

app.post('/storage/rescan', requireAuth({ role: 'admin' }), async (req, res) => {
  await store.update((draft) => {
    draft.lastScanAt = new Date().toISOString();
  });
  await store.addLog('info', 'Storage rescan completed');
  res.json({ ok: true, lastScanAt: store.state.lastScanAt });
});

app.post('/storage/detect', requireAuth({ role: 'admin' }), async (req, res) => {
  const detected = detectDisks();
  if (!detected.length) return res.status(500).json({ error: 'detect_failed' });
  await store.update((draft) => {
    draft.storages = mapDetectedToStorages(detected, draft.storages, draft.shares);
  });
  await store.addLog('info', 'Storage capacity auto-detected');
  res.json({ ok: true, detected });
});

app.post('/storage/:id/mount', requireAuth({ role: 'admin' }), async (req, res) => {
  const { status } = req.body || {};
  await store.update((draft) => {
    const target = draft.storages.find((s) => s.id === req.params.id);
    if (target) {
      target.status = status === 'mounted' ? 'mounted' : 'unmounted';
    }
  });
  res.json({ ok: true });
});

app.post('/storage/:id/capacity', requireAuth({ role: 'admin' }), async (req, res) => {
  const { capacityBytes, usedBytes } = req.body || {};
  if (capacityBytes == null && usedBytes == null) {
    return res.status(400).json({ error: 'missing_fields' });
  }
  const payloadCapacity = capacityBytes != null ? Math.max(0, Number(capacityBytes)) : null;
  const payloadUsed = usedBytes != null ? Math.max(0, Number(usedBytes)) : null;
  await store.update((draft) => {
    const target = draft.storages.find((s) => s.id === req.params.id);
    if (!target) return;
    if (payloadCapacity != null && !Number.isNaN(payloadCapacity)) {
      target.capacityBytes = payloadCapacity;
    }
    const usageFromShares = draft.shares
      .filter((s) => s.storageId === target.id)
      .reduce((sum, s) => sum + (s.usageBytes || 0), 0);
    const nextUsed =
      payloadUsed != null && !Number.isNaN(payloadUsed) ? payloadUsed : target.usedBytes != null ? target.usedBytes : usageFromShares;
    const capped = Math.min(Math.max(nextUsed, usageFromShares), target.capacityBytes || nextUsed);
    target.usedBytes = capped;
  });
  res.json({ ok: true });
});

app.post('/storage/raid', requireAuth({ role: 'admin' }), async (req, res) => {
  const { level, members = [], targetId = 'data' } = req.body || {};
  await store.update((draft) => {
    const target = draft.storages.find((s) => s.id === targetId);
    if (target) {
      target.raid = { enabled: true, level, members, healthy: true };
    }
  });
  await store.addLog('info', `RAID configuration updated for ${targetId}`);
  res.json({ ok: true });
});

app.post('/storage/:id/smart-check', requireAuth({ role: 'admin' }), async (req, res) => {
  const { id } = req.params;
  const storage = store.state.storages.find((s) => s.id === id);
  if (!storage) return res.status(404).json({ error: 'storage_not_found' });
  const status = (req.body && req.body.status) || 'ok';
  const notifyUsers =
    req.body && Object.prototype.hasOwnProperty.call(req.body, 'notifyUsers')
      ? !!req.body.notifyUsers
      : !!(storage.smart && storage.smart.notifyUsers);
  await store.update((draft) => {
    const target = draft.storages.find((s) => s.id === id);
    if (target) {
      target.smart.lastCheckAt = new Date().toISOString();
      target.smart.lastStatus = status;
    }
  });
  if (status !== 'ok' && notifyUsers) {
    await notify({
      target: 'user',
      severity: 'critical',
      message: `SMART check warning on ${storage.name}`,
      forced: true,
      meta: { storageId: id },
    });
  }
  res.json({ ok: true });
});

app.post('/storage/:id/smart-settings', requireAuth({ role: 'admin' }), async (req, res) => {
  const { id } = req.params;
  const { enabled, frequencyHours, notifyUsers } = req.body || {};
  await store.update((draft) => {
    const target = draft.storages.find((s) => s.id === id);
    if (target) {
      if (enabled != null) target.smart.enabled = !!enabled;
      if (notifyUsers != null) target.smart.notifyUsers = !!notifyUsers;
      if (frequencyHours != null && !Number.isNaN(Number(frequencyHours))) {
        target.smart.frequencyHours = Math.max(1, Number(frequencyHours));
      }
    }
  });
  res.json({ ok: true });
});

app.get('/shares', requireAuth(), (req, res) => {
  const user = req.user;
  const shares = store.state.shares.filter((s) => s.ownerId === user.id || user.role === 'admin');
  res.json({ shares });
});

app.post('/shares', requireAuth({ role: 'admin' }), async (req, res) => {
  const { name, ownerId, quotaBytes, storageId = 'data' } = req.body || {};
  if (!name || !ownerId) return res.status(400).json({ error: 'missing_fields' });
  if (!store.state.users.find((u) => u.id === ownerId)) return res.status(404).json({ error: 'owner_not_found' });
  const share = {
    id: uuid(),
    name,
    ownerId,
    storageId,
    quotaBytes: quotaBytes || defaultStorages.find((s) => s.id === storageId)?.capacityBytes,
    locked: false,
    files: [],
    usageBytes: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await store.update((draft) => {
    draft.shares.push(share);
  });
  res.status(201).json({ share });
});

app.post('/shares/:id/lock', requireAuth(), async (req, res) => {
  const { locked } = req.body || {};
  const share = loadShare(req.params.id);
  if (!share) return res.status(404).json({ error: 'share_not_found' });
  if (req.user.role !== 'admin' && req.user.id !== share.ownerId) {
    return res.status(403).json({ error: 'forbidden' });
  }
  await store.update((draft) => {
    const target = draft.shares.find((s) => s.id === share.id);
    if (target) target.locked = !!locked;
  });
  res.json({ ok: true, locked: !!locked });
});

app.post('/shares/:id/files', requireAuth(), async (req, res) => {
  const { path, sizeBytes = 0 } = req.body || {};
  if (!path) return res.status(400).json({ error: 'missing_path' });
  const share = loadShare(req.params.id);
  if (!share) return res.status(404).json({ error: 'share_not_found' });
  if (share.locked) return res.status(423).json({ error: 'share_locked' });
  if (req.user.role !== 'admin' && req.user.id !== share.ownerId) {
    return res.status(403).json({ error: 'forbidden' });
  }
  await store.update((draft) => {
    const target = draft.shares.find((s) => s.id === share.id);
    if (target) {
      const result = addFileVersion(target, draft.storages, { path, sizeBytes });
      draft.storages = result.storages;
    }
  });
  const updated = loadShare(share.id);
  await enforceUsageThresholds(updated);
  res.status(201).json({ share: updated });
});

app.post('/shares/:id/files/:fileId/delete', requireAuth(), async (req, res) => {
  const share = loadShare(req.params.id);
  if (!share) return res.status(404).json({ error: 'share_not_found' });
  if (share.locked) return res.status(423).json({ error: 'share_locked' });
  if (req.user.role !== 'admin' && req.user.id !== share.ownerId) {
    return res.status(403).json({ error: 'forbidden' });
  }
  let deletedFile = null;
  await store.update((draft) => {
    const target = draft.shares.find((s) => s.id === share.id);
    if (target) {
      const result = deleteFile(target, draft.storages, req.params.fileId);
      if (result) {
        draft.storages = result.storages;
        deletedFile = result.file;
      }
      target.updatedAt = new Date().toISOString();
    }
  });
  if (!deletedFile) return res.status(404).json({ error: 'file_not_found' });
  res.json({ ok: true, deletedFile });
});

app.post('/shares/:id/recycle/:fileId/restore', requireAuth(), async (req, res) => {
  const share = loadShare(req.params.id);
  if (!share) return res.status(404).json({ error: 'share_not_found' });
  if (req.user.role !== 'admin' && req.user.id !== share.ownerId) {
    return res.status(403).json({ error: 'forbidden' });
  }
  let restored = null;
  await store.update((draft) => {
    const target = draft.shares.find((s) => s.id === share.id);
    if (target) {
      const result = restoreFile(target, draft.storages, req.params.fileId);
      if (result) {
        draft.storages = result.storages;
        restored = result.file;
      }
      target.updatedAt = new Date().toISOString();
    }
  });
  if (!restored) return res.status(404).json({ error: 'file_not_found' });
  await enforceUsageThresholds(loadShare(share.id));
  res.json({ ok: true, restored });
});

app.post('/shares/:id/versions/:groupId/restore', requireAuth(), async (req, res) => {
  const share = loadShare(req.params.id);
  if (!share) return res.status(404).json({ error: 'share_not_found' });
  if (req.user.role !== 'admin' && req.user.id !== share.ownerId) {
    return res.status(403).json({ error: 'forbidden' });
  }
  let restored = null;
  await store.update((draft) => {
    const target = draft.shares.find((s) => s.id === share.id);
    if (target) {
      const result = restoreVersionGroup(target, draft.storages, req.params.groupId);
      if (result) {
        draft.storages = result.storages;
        restored = result.file;
      }
      target.updatedAt = new Date().toISOString();
    }
  });
  if (!restored) return res.status(404).json({ error: 'version_group_not_found' });
  res.json({ ok: true, restored });
});

app.get('/shares/:id/recent', requireAuth(), (req, res) => {
  const share = loadShare(req.params.id);
  if (!share) return res.status(404).json({ error: 'share_not_found' });
  if (req.user.role !== 'admin' && req.user.id !== share.ownerId) {
    return res.status(403).json({ error: 'forbidden' });
  }
  const recent = (share.files || [])
    .filter((f) => !f.deleted)
    .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))
    .slice(0, 10);
  res.json({ recent });
});

app.get('/shares/:id/recycle', requireAuth(), (req, res) => {
  const share = loadShare(req.params.id);
  if (!share) return res.status(404).json({ error: 'share_not_found' });
  if (req.user.role !== 'admin' && req.user.id !== share.ownerId) {
    return res.status(403).json({ error: 'forbidden' });
  }
  const recycle = (share.files || []).filter((f) => f.deleted);
  res.json({ recycle });
});

app.get('/shares/:id/search', requireAuth(), (req, res) => {
  const term = (req.query.q || '').toLowerCase();
  const share = loadShare(req.params.id);
  if (!share) return res.status(404).json({ error: 'share_not_found' });
  if (req.user.role !== 'admin' && req.user.id !== share.ownerId) {
    return res.status(403).json({ error: 'forbidden' });
  }
  const matches = (share.files || []).filter((f) => !f.deleted && f.path.toLowerCase().includes(term));
  res.json({ matches });
});

app.post('/shares/:id/threshold', requireAuth(), async (req, res) => {
  const { thresholdPercent, enabled = true } = req.body || {};
  const share = loadShare(req.params.id);
  if (!share) return res.status(404).json({ error: 'share_not_found' });
  if (req.user.role !== 'admin' && req.user.id !== share.ownerId) {
    return res.status(403).json({ error: 'forbidden' });
  }
  await store.update((draft) => {
    draft.usageThresholds.share[share.id] = {
      thresholdPercent: Math.max(0, Math.min(100, Number(thresholdPercent) || 0)),
      enabled: !!enabled,
    };
  });
  res.json({ ok: true });
});

app.post('/users/:id/threshold', requireAuth({ role: 'admin' }), async (req, res) => {
  const { thresholdPercent, enabled = true } = req.body || {};
  if (!store.state.users.find((u) => u.id === req.params.id)) {
    return res.status(404).json({ error: 'user_not_found' });
  }
  await store.update((draft) => {
    draft.usageThresholds.user[req.params.id] = {
      thresholdPercent: Math.max(0, Math.min(100, Number(thresholdPercent) || 0)),
      enabled: !!enabled,
    };
  });
  res.json({ ok: true });
});

app.get('/usage', requireAuth(), (req, res) => {
  const storages = store.state.storages.map((s) => ({
    id: s.id,
    name: s.name,
    usedBytes: s.usedBytes,
    capacityBytes: s.capacityBytes,
    percent: usagePercent(s.usedBytes, s.capacityBytes),
  }));
  res.json({ storages });
});

app.get('/backups', requireAuth(), (req, res) => {
  const user = req.user;
  const backups = store.state.backups.filter(
    (b) => user.role === 'admin' || (b.ownerId && b.ownerId === user.id)
  );
  res.json({ backups });
});

app.post('/backups', requireAuth(), async (req, res) => {
  const { name, sourceShareIds = [], targetStorageId = 'backup', schedule, auto = false } = req.body || {};
  if (!name || !sourceShareIds.length) return res.status(400).json({ error: 'missing_fields' });
  const invalidShare = sourceShareIds.find((id) => !store.state.shares.some((s) => s.id === id));
  if (invalidShare) return res.status(404).json({ error: 'share_not_found', shareId: invalidShare });
  const job = {
    id: uuid(),
    name,
    sourceShareIds,
    targetStorageId,
    schedule: schedule || null,
    auto,
    ownerId: req.user.id,
    lastRunAt: null,
    lastResult: null,
    createdAt: new Date().toISOString(),
  };
  await store.update((draft) => {
    draft.backups.push(job);
  });
  res.status(201).json({ backup: job });
});

const runBackupJob = async (jobId, simulateFailure = false) => {
  const job = store.state.backups.find((b) => b.id === jobId);
  if (!job) return { ok: false, error: 'backup_not_found' };
  const now = new Date().toISOString();
  if (simulateFailure) {
    await store.update((draft) => {
      const target = draft.backups.find((b) => b.id === jobId);
      if (target) target.lastResult = { status: 'failed', message: 'Simulated failure', at: now };
    });
    await notify({
      target: 'admin',
      severity: 'critical',
      message: `Backup job "${job.name}" failed`,
      forced: true,
      meta: { backupId: jobId },
    });
    await notify({
      target: 'user',
      severity: 'warning',
      message: `Backup job "${job.name}" failed`,
      forced: false,
      meta: { backupId: jobId },
    });
    return { ok: false };
  }
  await store.update((draft) => {
    const target = draft.backups.find((b) => b.id === jobId);
    if (target) target.lastResult = { status: 'success', message: 'Backup completed', at: now };
  });
  return { ok: true };
};

app.post('/backups/:id/run', requireAuth(), async (req, res) => {
  const job = store.state.backups.find((b) => b.id === req.params.id);
  if (!job) return res.status(404).json({ error: 'backup_not_found' });
  if (req.user.role !== 'admin' && job.ownerId !== req.user.id) {
    return res.status(403).json({ error: 'forbidden' });
  }
  const { simulateFailure = false } = req.body || {};
  const result = await runBackupJob(job.id, simulateFailure);
  res.json(result);
});

app.post('/backups/rescan', requireAuth({ role: 'admin' }), async (req, res) => {
  await store.addLog('info', 'Backup target rescan requested');
  res.json({ ok: true });
});

app.get('/notifications', requireAuth(), (req, res) => {
  const roleTarget = req.user.role === 'admin' ? 'admin' : 'user';
  const settings = req.user.notifications || { enabled: true, forceCritical: true };
  const entries = store.state.notifications.filter((n) => {
    if (n.forced) return true;
    const targetMatch = n.target === roleTarget || n.target === 'both';
    if (!targetMatch) return false;
    if (n.severity === 'critical' && settings.forceCritical) return true;
    return settings.enabled;
  });
  res.json({ notifications: entries });
});

app.post('/notifications/settings', requireAuth(), async (req, res) => {
  const { enabled, forceCritical } = req.body || {};
  await store.update((draft) => {
    const target = draft.users.find((u) => u.id === req.user.id);
    if (target) {
      target.notifications = {
        enabled: enabled == null ? target.notifications.enabled : !!enabled,
        forceCritical: forceCritical == null ? target.notifications.forceCritical : !!forceCritical,
      };
    }
  });
  res.json({ ok: true });
});

app.get('/logs', requireAuth({ role: 'admin' }), (req, res) => {
  res.json({ logs: store.state.logs.slice(0, 200) });
});

const bootstrap = async () => {
  await store.load();
  const admin = store.state.users.find((u) => u.username === 'admin');
  if (admin && admin.requiresPasswordChange) {
    await appendSecurityLog('Admin password has not been changed from default');
  }
  app.listen(port, () => {
    // eslint-disable-next-line no-console
    console.log(`MyNest controller running on port ${port}`);
  });
};

bootstrap();
