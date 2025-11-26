const path = require('path');

const GB = 1024 * 1024 * 1024;

module.exports = {
  port: process.env.PORT ? Number(process.env.PORT) : 3000,
  dataFile: path.join(__dirname, '..', 'data', 'state.json'),
  securityLogFile: path.join(__dirname, '..', 'data', 'security.log'),
  sessionDurationMs: 1000 * 60 * 60 * 12,
  defaultStorages: [
    {
      id: 'system',
      name: 'System SSD',
      type: 'system',
      capacityBytes: 64 * GB,
      usedBytes: 8 * GB,
    },
    {
      id: 'data',
      name: 'Data HDD',
      type: 'data',
      capacityBytes: 1024 * GB,
      usedBytes: 0,
    },
    {
      id: 'backup',
      name: 'Backup Drive',
      type: 'backup',
      capacityBytes: 512 * GB,
      usedBytes: 0,
    },
  ],
  defaultAdminPassword: 'ChangeMeNow!',
  passwordSaltRounds: 10,
};
