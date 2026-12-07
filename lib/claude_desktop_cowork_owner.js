'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { readNativeIndexedDb, decodeNativeValue } = require('./claude_cloud_cowork_disk_cache');

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const REGISTRATION = /^(?:pk1:[a-f0-9]{64}:)([a-f0-9-]{36})$/i;
const SOURCE_BYTES = 256 * 1024;
const CLAUDE_DATA = path.join(os.homedir(), 'Library/Application Support/Claude');
const DATABASE = Object.freeze({
  origin: 'https_claude.ai_0@1',
  name: 'claude-conversation-store',
  stores: Object.freeze(['trees', 'meta']),
});

function isUuid(value) {
  return typeof value === 'string' && value.length === 36 && UUID.test(value);
}

function readSmallNativeJson(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.size < 2n || before.size > BigInt(SOURCE_BYTES)) return null;
    const bytes = Buffer.alloc(Number(before.size) + 1);
    if (fs.readSync(fd, bytes) !== Number(before.size)) return null;
    const after = fs.lstatSync(file, { bigint: true });
    if (after.dev !== before.dev || after.ino !== before.ino || after.mtimeNs !== before.mtimeNs
      || after.size !== before.size || after.ctimeNs !== before.ctimeNs) return null;
    return JSON.parse(bytes.toString('utf8', 0, Number(before.size)));
  } finally {
    fs.closeSync(fd);
  }
}

function createDesktopCoworkLiveAccountReader({ root = CLAUDE_DATA, read = readSmallNativeJson } = {}) {
  const settings = path.join(root, 'config.json');
  const registrations = path.join(root, 'ant-device-registry.json');
  return function readDesktopCoworkLiveAccount() {
    try {
      const config = read(settings);
      // Desktop updates this sign-in flag from the live renderer account
      // state. The last known UUID can remain set after sign-out.
      const account = config?.lastKnownAccountUuid;
      if (config?.windowSizeWasSignedIn !== true || !isUuid(account)) return null;
      const registry = read(registrations);
      if (!registry || Array.isArray(registry) || typeof registry !== 'object'
        || !Object.hasOwn(registry, account) || typeof registry[account] !== 'string') return null;
      const device = REGISTRATION.exec(registry[account])?.[1];
      if (!isUuid(device) || Object.entries(registry).some(([key, registration]) =>
        key !== account && typeof registration === 'string'
        && REGISTRATION.exec(registration)?.[1]?.toLowerCase() === device.toLowerCase())) return null;
      const current = read(settings);
      if (current?.windowSizeWasSignedIn !== true || current.lastKnownAccountUuid !== account) return null;
      return {
        account_id: account.toLowerCase(),
        device_sha256: createHash('sha256').update(device.toLowerCase()).digest('hex'),
      };
    } catch {
      return null;
    }
  };
}

function createDesktopCoworkConversationOwnerReader({
  root = path.join(CLAUDE_DATA, 'IndexedDB/https_claude.ai_0.indexeddb.leveldb'),
  read = readNativeIndexedDb,
  decode = decodeNativeValue,
} = {}) {
  // The caller supplies a UUID already witnessed by the native submit observer.
  // Retained metadata can corroborate ownership of that UUID, regardless of where the original submit happened.
  return async function readDesktopCoworkConversationOwner(conversationId) {
    if (!isUuid(conversationId)) return null;
    const uuid = conversationId.toLowerCase();
    try {
      const { selected, database_binding: binding } = await read(root, { name: uuid, databaseSelection: DATABASE });
      const meta = binding.stores.find(store => store.name === 'meta');
      if (!meta) return null;
      const entries = selected.filter(entry => entry.tuple.store === meta.store_id);
      if (entries.length !== 1) return null;
      const [entry] = entries;
      if (entry.name !== uuid || entry.type !== 1 || entry.tuple.database !== binding.database_id
        || entry.tuple.index !== binding.index_id) return null;

      // The conversation tree contains content. Decode only the exact housekeeping row.
      const { value } = decode(entry.value);
      if (value?.conversationUuid !== uuid || value.product !== 'hub' || Object.hasOwn(value, 'tree')
        || !isUuid(value.accountUuid) || !isUuid(value.orgUuid)) return null;
      return { organization_id: value.orgUuid.toLowerCase(), account_id: value.accountUuid.toLowerCase() };
    } catch {
      return null;
    }
  };
}

module.exports = {
  createDesktopCoworkConversationOwnerReader,
  createDesktopCoworkLiveAccountReader,
  readDesktopCoworkConversationOwner: createDesktopCoworkConversationOwnerReader(),
  readDesktopCoworkLiveAccount: createDesktopCoworkLiveAccountReader(),
};
