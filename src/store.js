const fse = require('fs-extra');
const path = require('path');
const bcrypt = require('bcryptjs');
const { v4: uuid } = require('uuid');
const {
  dataFile,
  defaultStorages,
  defaultAdminPassword,
  passwordSaltRounds,
  securityLogFile,
} = require('./config');

const baseState = () => ({
  users: [],
  sessions: [],
  storages: [],
  shares: [],
  backups: [],
  notifications: [],
  logs: [],
  usageThresholds: { user: {}, share: {} },
  security: { adminPasswordChanged: false, recoveryTokens: [] },
  lastScanAt: null,
});

const ensureDirectory = async (filePath) => {
  await fse.ensureDir(path.dirname(filePath));
};

const appendSecurityLog = async (message) => {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  await fse.ensureFile(securityLogFile);
  await fse.appendFile(securityLogFile, line, 'utf8');
};

class DataStore {
  constructor(filePath = dataFile) {
    this.filePath = filePath;
    this.state = baseState();
  }

  async load() {
    await ensureDirectory(this.filePath);
    const exists = await fse.pathExists(this.filePath);
    if (exists) {
      try {
        this.state = await fse.readJson(this.filePath);
      } catch {
        this.state = baseState();
      }
    } else {
      this.state = baseState();
    }
    await this.ensureDefaults();
    await this.save();
  }

  snapshot() {
    return JSON.parse(JSON.stringify(this.state));
  }

  async save() {
    await fse.writeJson(this.filePath, this.state, { spaces: 2 });
  }

  async update(mutator) {
    const draft = this.snapshot();
    mutator(draft);
    this.state = draft;
    await this.ensureDefaults();
    await this.save();
  }

  async ensureDefaults() {
    if (!this.state || typeof this.state !== 'object') {
      this.state = baseState();
    }
    if (!Array.isArray(this.state.users)) this.state.users = [];
    if (!Array.isArray(this.state.sessions)) this.state.sessions = [];
    if (!Array.isArray(this.state.storages)) this.state.storages = [];
    if (!Array.isArray(this.state.shares)) this.state.shares = [];
    if (!Array.isArray(this.state.backups)) this.state.backups = [];
    if (!Array.isArray(this.state.notifications)) this.state.notifications = [];
    if (!Array.isArray(this.state.logs)) this.state.logs = [];
    if (!this.state.usageThresholds) this.state.usageThresholds = { user: {}, share: {} };
    if (!this.state.usageThresholds.user) this.state.usageThresholds.user = {};
    if (!this.state.usageThresholds.share) this.state.usageThresholds.share = {};
    if (!this.state.security) this.state.security = { adminPasswordChanged: false, recoveryTokens: [] };
    if (!Array.isArray(this.state.security.recoveryTokens)) this.state.security.recoveryTokens = [];

    defaultStorages.forEach((preset) => {
      const found = this.state.storages.find((s) => s.id === preset.id);
      if (!found) {
        this.state.storages.push({
          ...preset,
          status: 'mounted',
          smart: { enabled: true, notifyUsers: true, frequencyHours: 24, lastCheckAt: null, lastStatus: 'unknown' },
          raid: { enabled: false, level: null, members: [], healthy: true },
          lastSmartNotificationAt: null,
        });
      } else {
        found.status = found.status || 'mounted';
        found.smart =
          found.smart || { enabled: true, notifyUsers: true, frequencyHours: 24, lastCheckAt: null, lastStatus: 'unknown' };
        found.raid = found.raid || { enabled: false, level: null, members: [], healthy: true };
        if (!found.capacityBytes) found.capacityBytes = preset.capacityBytes;
        if (found.usedBytes == null) found.usedBytes = preset.usedBytes || 0;
        if (found.smart.frequencyHours == null) found.smart.frequencyHours = 24;
        if (found.smart.notifyUsers == null) found.smart.notifyUsers = true;
        if (found.smart.lastStatus == null) found.smart.lastStatus = 'unknown';
      }
    });

    if (!this.state.users.some((u) => u.role === 'admin')) {
      const now = new Date().toISOString();
      this.state.users.push({
        id: uuid(),
        username: 'admin',
        role: 'admin',
        passwordHash: bcrypt.hashSync(defaultAdminPassword, passwordSaltRounds),
        requiresPasswordChange: true,
        secretQuestion: null,
        secretAnswerHash: null,
        notifications: { enabled: true, forceCritical: true },
        createdAt: now,
        updatedAt: now,
      });
      this.state.security.adminPasswordChanged = false;
      await appendSecurityLog('Default admin user created. Password change required.');
    }

    this.state.shares = this.state.shares.map((share) => {
      const files = Array.isArray(share.files) ? share.files : [];
      const usageBytes = files.filter((f) => !f.deleted).reduce((sum, f) => sum + (f.sizeBytes || 0), 0);
      return {
        id: share.id || uuid(),
        name: share.name || 'untitled',
        ownerId: share.ownerId || (this.state.users.find((u) => u.role === 'admin') || {}).id,
        storageId: share.storageId || 'data',
        quotaBytes: share.quotaBytes || defaultStorages.find((s) => s.id === 'data').capacityBytes,
        locked: Boolean(share.locked),
        files,
        usageBytes,
        createdAt: share.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
    });

    const usageByStorage = {};
    this.state.shares.forEach((share) => {
      const target = share.storageId || 'data';
      usageByStorage[target] = (usageByStorage[target] || 0) + (share.usageBytes || 0);
    });
    this.state.storages = this.state.storages.map((storage) => {
      const usedFromShares = usageByStorage[storage.id] || 0;
      const usedBytes = storage.usedBytes == null ? usedFromShares : storage.usedBytes;
      const capped = Math.min(usedBytes, storage.capacityBytes || usedBytes);
      return { ...storage, usedBytes: capped };
    });
  }

  async addLog(level, message) {
    await this.update((draft) => {
      draft.logs.unshift({ id: uuid(), level, message, timestamp: new Date().toISOString() });
      if (draft.logs.length > 2000) {
        draft.logs = draft.logs.slice(0, 2000);
      }
    });
  }

  async pushNotification(notification) {
    const payload = { id: uuid(), timestamp: new Date().toISOString(), ...notification };
    await this.update((draft) => {
      draft.notifications.unshift(payload);
      if (draft.notifications.length > 2000) {
        draft.notifications = draft.notifications.slice(0, 2000);
      }
    });
    return payload;
  }
}

module.exports = { DataStore, appendSecurityLog };
