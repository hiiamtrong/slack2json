import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { cookieExpirySeconds, decryptChromeCookie, isSlackHost, readSlackCookies, toInjectedCookies, type CookieRow } from '../src/chrome.ts';
import { CliError } from '../src/errors.ts';

// Chrome's expires_utc counts microseconds since 1601, so these fixtures exceed 2^53 on purpose.
const expiresSince1601 = (unixSeconds: number): number => (unixSeconds + 11644473600) * 1e6;

// The encryption Chrome applies: `v10`/`v11` + AES-128-CBC(16 spaces as IV) over sha256(host_key).
function encrypt(hostKey: string, value: string, key: Buffer, prefix = 'v10'): Buffer {
  const cipher = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '));
  const plain = Buffer.concat([createHash('sha256').update(hostKey).digest(), Buffer.from(value)]);
  return Buffer.concat([Buffer.from(prefix), cipher.update(plain), cipher.final()]);
}

function caught(fn: () => unknown): CliError {
  try {
    fn();
  } catch (e) {
    if (e instanceof CliError) return e;
    throw e;
  }
  throw new Error('expected a CliError');
}

test('decryptChromeCookie: v10 and v11 round-trip to the stored value', () => {
  const key = randomBytes(16);
  for (const prefix of ['v10', 'v11']) {
    assert.equal(decryptChromeCookie('.slack.com', encrypt('.slack.com', 'xoxd-secret', key, prefix), key), 'xoxd-secret');
  }
});

test('decryptChromeCookie: a value without a version prefix is already cleartext', () => {
  assert.equal(decryptChromeCookie('.slack.com', Buffer.from('plain-value'), randomBytes(16)), 'plain-value');
  assert.equal(decryptChromeCookie('.slack.com', Buffer.alloc(0), randomBytes(16)), '');
});

test('decryptChromeCookie: encrypted with another host throws instead of yielding a junk value', () => {
  const key = randomBytes(16);
  const e = caught(() => decryptChromeCookie('.slack.com', encrypt('.example.com', 'xoxd-secret', key), key));
  assert.equal(e.code, 'COOKIES_UNREADABLE');
  assert.equal(e.exit, 4);
  assert.doesNotMatch(e.message, /xoxd/);
});

test('decryptChromeCookie: an unsupported version such as the Windows v20 fails loudly', () => {
  const key = randomBytes(16);
  const value = Buffer.concat([Buffer.from('v20'), randomBytes(16)]);
  const e = caught(() => decryptChromeCookie('.slack.com', value, key));
  assert.equal(e.code, 'COOKIES_UNREADABLE');
  assert.match(e.message, /v20/);
});

test('cookieExpirySeconds: Chrome microseconds since 1601 become Unix seconds, 0 is a session cookie', () => {
  assert.equal(cookieExpirySeconds(expiresSince1601(Date.UTC(2027, 0, 1) / 1000)), Date.UTC(2027, 0, 1) / 1000);
  assert.equal(cookieExpirySeconds(0), -1);
});

const row = (over: Partial<CookieRow>): CookieRow => ({
  host_key: '.slack.com', name: 'd', value: 'xoxd-1', path: '/', expires_utc: expiresSince1601(Date.UTC(2027, 0, 1) / 1000), is_secure: 1, is_httponly: 1, ...over,
});

test('isSlackHost: slack.com and its subdomains only', () => {
  for (const h of ['slack.com', '.slack.com', 'app.slack.com', '.sotatek-premium.slack.com']) assert.equal(isSlackHost(h), true, h);
  for (const h of ['.google.com', 'evilslack.com', '.slackhq.com', 'accounts.google.com']) assert.equal(isSlackHost(h), false, h);
});

test('toInjectedCookies: carries the row fields and drops expired rows', () => {
  const now = Date.UTC(2026, 10, 25);
  const cookies = toInjectedCookies([
    row({}),
    row({ name: 'd-s', value: 'session', expires_utc: 0 }),
    row({ name: 'old', expires_utc: expiresSince1601(Date.UTC(2013, 0, 1) / 1000) }),
  ], now);
  assert.deepEqual(cookies, [
    { name: 'd', value: 'xoxd-1', domain: '.slack.com', path: '/', expires: Date.UTC(2027, 0, 1) / 1000, secure: true, httpOnly: true },
    { name: 'd-s', value: 'session', domain: '.slack.com', path: '/', expires: -1, secure: true, httpOnly: true },
  ]);
});

test('toInjectedCookies: a non-slack host never reaches the injected list', () => {
  const cookies = toInjectedCookies([row({}), row({ host_key: '.google.com', name: 'SID', value: 'google-secret' })]);
  assert.deepEqual(cookies.map((c) => c.name), ['d']);
});

test('readSlackCookies: reads the profile copy, keeps cleartext values and skips Google rows', () => {
  const root = mkdtempSync(join(tmpdir(), 'slack2json-profile-'));
  const expiry = expiresSince1601(Date.UTC(2028, 0, 1) / 1000);
  try {
    mkdirSync(join(root, 'Profile 70'), { recursive: true });
    const db = new DatabaseSync(join(root, 'Profile 70/Cookies'));
    db.exec(`CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, is_secure INTEGER, is_httponly INTEGER, expires_utc INTEGER)`);
    // BigInt keeps the microsecond value exact: it does not fit a double.
    const insert = db.prepare(`INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const r of [
      ['.slack.com', 'd', 'xoxd-1', '', '/', 1, 1, BigInt(expiry)],
      ['.slack.com', 'd-s', '', '', '/', 1, 1, 0n],
      ['app.slack.com', 'lc', '123', '', '/', 1, 0, BigInt(expiry)],
      ['.google.com', 'SID', 'google-secret', '', '/', 1, 1, BigInt(expiry)],
    ]) insert.run(...r);
    db.close();

    const rows = readSlackCookies(root, 'Profile 70');
    assert.deepEqual(rows.map((r) => `${r.host_key} ${r.name} ${r.value}`), ['.slack.com d xoxd-1', '.slack.com d-s ', 'app.slack.com lc 123']);
    assert.equal(rows[0]!.expires_utc, expiry);
    assert.equal(rows[1]!.expires_utc, 0);
    assert.deepEqual(toInjectedCookies(rows, Date.UTC(2026, 10, 25)).map((c) => c.name), ['d', 'd-s', 'lc']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
