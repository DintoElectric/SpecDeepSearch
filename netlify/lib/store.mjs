// Tiny key/value layer used by every function.
//  - On Netlify: Netlify Blobs (strong consistency so reads always see the latest write).
//  - Locally (npm run dev / tests): plain files under LOCAL_DATA_DIR.
import { getStore } from '@netlify/blobs';
import { promises as fs } from 'node:fs';
import path from 'node:path';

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
    async keys(prefix = '') {
      const { blobs } = await s.list({ prefix });
      return blobs.map((b) => b.key);
    },
  };
}
