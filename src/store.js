'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

class JsonStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.pending = Promise.resolve();
  }

  async read() {
    try {
      const state = JSON.parse(await fs.readFile(this.filePath, 'utf8'));
      if (!Array.isArray(state.farms) || !Array.isArray(state.pickups)
          || typeof state.sentDates !== 'object' || state.sentDates === null
          || Array.isArray(state.sentDates)) {
        throw new Error('Data file has an invalid shape');
      }
      state.waterLogs ||= [];
      state.webhookMessages ||= [];
      if (!Array.isArray(state.waterLogs) || !Array.isArray(state.webhookMessages)) {
        throw new Error('Data file has an invalid shape');
      }
      return state;
    } catch (error) {
      if (error.code === 'ENOENT') {
        return {
          farms: [],
          pickups: [],
          waterLogs: [],
          webhookMessages: [],
          sentDates: {},
        };
      }
      throw error;
    }
  }

  async save(state) {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const temporaryPath = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporaryPath, JSON.stringify(state, null, 2), { mode: 0o600 });
      await fs.rename(temporaryPath, this.filePath);
    } finally {
      await fs.rm(temporaryPath, { force: true });
    }
  }

  transact(callback) {
    const operation = this.pending.then(async () => {
      const state = await this.read();
      const result = await callback(state);
      await this.save(state);
      return result;
    });
    this.pending = operation.catch(() => {});
    return operation;
  }
}

module.exports = { JsonStore };
