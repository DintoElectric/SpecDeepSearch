// Tiny key/value layer used by every function.
//  - On Netlify: Netlify Blobs (strong consistency so reads always see the latest write).
//  - Locally (npm run dev / tests): plain files under LOCAL_DATA_DIR.
import { getStore } from '@netlify/blobs';
import { promises as fs } from 'node:fs';
import path from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const localLocks = new Map(); // `${dir}/${key}` -> tail promise (serializes update() calls in one process)

function localStore(name) {
  const dir = () => path.join(process.env.LOCAL_DATA_DIR, name);
  const file = (key) => path.join(dir(), encodeURIComponent(key));

  async function write(key, data) {
    await fs.mkdir(dir(), { recursive: true });
    const target = file(key);
    const tmp = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    await fs.writeFile(tmp, data);
    await fs.rename(tmp, target);
  }

  async function read(key) {
    try {
      return await fs.readFile(file(key));
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  }

  return {
    async getJSON(key) {
      const buf = await read(key);
      return buf ? JSON.parse(buf.toString('utf8')) : null;
    },
    async setJSON(key, value) {
      await write(key, JSON.stringify(value));
    },
    async getBuffer(key) {
      return read(key);
    },
    async setBuffer(key, buf) {
      await write(key, Buffer.from(buf));
    },
    async delete(key) {
      await fs.rm(file(key), { force: true });
    },
    // Read-modify-write without lost updates: fn(current|null) returns the next value.
    async update(key, fn) {
      const id = file(key);
      const prev = localLocks.get(id) || Promise.resolve();
      let release;
      const gate = new Promise((r) => (release = r));
      const tail = prev.then(() => gate);
      localLocks.set(id, tail);
      await prev;
      try {
        const buf = await read(key);
        const next = await fn(buf ? JSON.parse(buf.toString('utf8')) : null);
        await write(key, JSON.stringify(next));
        return next;
      } finally {
        release();
        if (localLocks.get(id) === tail) localLocks.delete(id);
      }
    },
    async keys(prefix = '') {
      let names;
      try {
        names = await fs.readdir(dir());
      } catch (e) {
        if (e.code === 'ENOENT') return [];
        throw e;
      }
      return names
        .filter((n) => !n.endsWith('.tmp'))
        .map((n) => decodeURIComponent(n))
        .filter((k) => k.startsWith(prefix));
    },
  };
}

export function openStore(name) {
  if (process.env.LOCAL_DATA_DIR) return localStore(name);

  const s = getStore({ name, consistency: 'strong' });
  return {
    async getJSON(key) {
      return (await s.get(key, { type: 'json' })) ?? null;
    },
    async setJSON(key, value) {
      await s.setJSON(key, value);
    },
    async getBuffer(key) {
      const ab = await s.get(key, { type: 'arrayBuffer' });
      return ab ? Buffer.from(ab) : null;
    },
    async setBuffer(key, buf) {
      const b = Buffer.from(buf);
      await s.set(key, b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
    },
    async delete(key) {
      await s.delete(key);
    },
    // Read-modify-write using conditional writes (etag match), so two people saving at the
    // same moment cannot overwrite each other. Retries a few times on conflict.
    async update(key, fn) {
      for (let attempt = 0; attempt < 8; attempt++) {
        const cur = await s.getWithMetadata(key, { type: 'json' });
        const next = await fn(cur ? cur.data : null);
        const condition = !cur ? { onlyIfNew: true } : cur.etag ? { onlyIfMatch: cur.etag } : null;
        const res = await s.setJSON(key, next, condition || undefined);
        if (!condition || res?.modified !== false) return next;
        await sleep(40 + Math.random() * 120 * (attempt + 1));
      }
      throw new Error('Could not save because of repeated simultaneous edits. Please try again.');
    },
    async keys(prefix = '') {
      const { blobs } = await s.list({ prefix });
      return blobs.map((b) => b.key);
    },
  };
}
