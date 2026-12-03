// Custom username/password sign-in. Passwords are hashed with scrypt; sessions are
// HMAC-signed cookies. There is no public sign-up: admins create accounts.
import { createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { HttpError, parseCookies } from './http.mjs';

const scrypt = promisify(scryptCb);

export const COOKIE_NAME = 'sds_session';
export const SESSION_DAYS = 7;

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, 64);
  return `s1$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export async function verifyPassword(password, stored) {
  const [tag, saltHex, hashHex] = String(stored || '').split('$');
  if (tag !== 's1' || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = await scrypt(password, Buffer.from(saltHex, 'hex'), expected.length);
  return timingSafeEqual(actual, expected);
}

// A throwaway hash so unknown usernames cost the same time as wrong passwords.
let dummyHash;
export async function burnPasswordCheck(password) {
  dummyHash ||= await hashPassword('not-a-real-password');
  await verifyPassword(password, dummyHash);
}

function secret() {
  const s = process.env.SESSION_SECRET;
  if (!s || s.length < 16) {
    throw new HttpError(500, 'SESSION_SECRET is not set (or too short). Add it in Netlify environment variables.');
  }
  return s;
}

const b64 = (buf) => Buffer.from(buf).toString('base64url');

export function signSession(payload) {
  const body = b64(JSON.stringify(payload));
  const sig = b64(createHmac('sha256', secret()).update(body).digest());
  return `${body}.${sig}`;
}

export function verifySession(token) {
  if (!token || !token.includes('.')) return null;
  const [body, sig] = token.split('.');
  const expected = createHmac('sha256', secret()).update(body).digest();
  let given;
  try {
    given = Buffer.from(sig, 'base64url');
  } catch {
    return null;
  }
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

export function makeSessionToken(user) {
  return signSession({ u: user.id, v: user.tokenVersion || 0, exp: Date.now() + SESSION_DAYS * 86400_000 });
}

export function readSessionToken(req) {
  return parseCookies(req.headers.get('cookie') || '')[COOKIE_NAME];
}

export function normalizeUsername(name) {
  return String(name || '').trim().toLowerCase();
}

export function validateUsername(name) {
  if (!/^[a-z0-9._-]{3,32}$/.test(name)) {
    throw new HttpError(400, 'Usernames are 3-32 characters: letters, numbers, dot, dash, underscore.');
  }
}

export function validatePassword(pw) {
  if (typeof pw !== 'string' || pw.length < 8) throw new HttpError(400, 'Passwords must be at least 8 characters.');
  if (pw.length > 200) throw new HttpError(400, 'Password is too long.');
}

export function publicUser(u) {
  return {
    id: u.id,
    username: u.username,
    displayName: u.displayName || u.username,
    role: u.role,
    disabled: !!u.disabled,
    mustChange: !!u.mustChange,
    createdAt: u.createdAt,
  };
}
