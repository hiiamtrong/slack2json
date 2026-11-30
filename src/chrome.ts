import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createDecipheriv, createHash, pbkdf2Sync } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CliError } from './errors.ts';

export interface Profile {
  dir: string;
  name: string;
  email: string | null;
  lastUsed: boolean;
}

interface LocalStateProfile {
  info_cache?: Record<string, { name?: string; user_name?: string }>;
  last_used?: string;
}

export function defaultChromeRoot(): string {
  switch (process.platform) {
    case 'darwin': return join(homedir(), 'Library/Application Support/Google/Chrome');
    case 'win32': return join(process.env.LOCALAPPDATA ?? '', 'Google/Chrome/User Data');
    default: return join(homedir(), '.config/google-chrome');
  }
}

function localState(root: string): LocalStateProfile {
  const file = join(root, 'Local State');
  if (!existsSync(file)) throw new CliError('PROFILE_NOT_FOUND', `No Chrome data at ${root}`, 'Pass --user-data-dir for a non-default Chrome install', 3);
  return JSON.parse(readFileSync(file, 'utf8')).profile ?? {};
}

export function listProfiles(root: string): Profile[] {
  const { info_cache = {}, last_used } = localState(root);
  return Object.entries(info_cache).map(([dir, p]) => ({
    dir, name: p.name ?? dir, email: p.user_name || null, lastUsed: dir === last_used,
  }));
}

/** wanted: directory name ("Profile 70"), bare number, display name or email. Omitted: last used. */
export function resolveProfile(root: string, wanted?: string): Profile {
  const profiles = listProfiles(root);
  const w = wanted?.toLowerCase();
  const notFound = () => new CliError('PROFILE_NOT_FOUND', `No Chrome profile matches "${wanted ?? '(last used)'}"`, `Run \`slack2json profiles\`. Known: ${profiles.map((p) => p.dir).join(', ')}`, 3);
  if (w === undefined) {
    const last = profiles.find((p) => p.lastUsed) ?? profiles[0];
    if (!last) throw notFound();
    return last;
  }
  const exact = profiles.find((p) => p.dir.toLowerCase() === w)
    ?? profiles.find((p) => /^\d+$/.test(w) && p.dir.toLowerCase() === `profile ${w}`);
  if (exact) return exact;
  // Names and emails are not unique in Chrome, and guessing would read the wrong account.
  const named = profiles.filter((p) => p.email?.toLowerCase() === w || p.name.toLowerCase() === w);
  if (named.length > 1) {
    throw new CliError('PROFILE_AMBIGUOUS', `"${wanted}" matches ${named.length} profiles: ${named.map((p) => p.dir).join(', ')}`, 'Pass the profile dir name instead, e.g. --profile "Profile 20"', 3);
  }
  if (!named[0]) throw notFound();
  return named[0];
}

// Chrome counts microseconds from 1601-01-01, so cookie timestamps need this offset, not 0.
const CHROME_EPOCH_OFFSET = 11644473600;

export interface CookieRow {
  host_key: string;
  name: string;
  value: string;
  path: string;
  expires_utc: number;   // microseconds since 1601, 0 for a session cookie
  is_secure: number;
  is_httponly: number;
}

export interface InjectedCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;       // Unix seconds, -1 for a session cookie
  secure: boolean;
  httpOnly: boolean;
}

/** Only Slack and its subdomains may leave the profile: signing the browser account out of Google is not acceptable. */
export function isSlackHost(hostKey: string): boolean {
  const h = hostKey.replace(/^\./, '');
  return h === 'slack.com' || h.endsWith('.slack.com');
}

export function cookieExpirySeconds(expiresUtc: number): number {
  return expiresUtc === 0 ? -1 : expiresUtc / 1e6 - CHROME_EPOCH_OFFSET;
}

// Chrome stores a cookie value as `v10`/`v11` + AES-128-CBC(key from the Safe Storage password, 16
// spaces as IV) over sha256(host_key) followed by the value. A row without a version prefix is cleartext.
export function decryptChromeCookie(hostKey: string, encrypted: Buffer, key: Buffer): string {
  const prefix = encrypted.subarray(0, 3).toString('latin1');
  if (prefix !== 'v10' && prefix !== 'v11') {
    // Chrome 127+ on Windows uses `v20`, an app-bound key this tool cannot unwrap.
    if (/^v\d\d$/.test(prefix)) throw new CliError('COOKIES_UNREADABLE', `The cookie for "${hostKey}" uses the unsupported ${prefix} format`, 'Run slack2json on macOS, where Chrome v10/v11 cookies can be decrypted', 4);
    return encrypted.toString('utf8');
  }
  const decipher = createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '));
  const plain = Buffer.concat([decipher.update(encrypted.subarray(3)), decipher.final()]);
  const hash = createHash('sha256').update(hostKey).digest();
  if (!plain.subarray(0, hash.length).equals(hash)) {
    throw new CliError('COOKIES_UNREADABLE', `The cookie for "${hostKey}" does not decode with this keychain key`, 'Sign in to Slack in Chrome again, or unlock the login keychain and retry', 4);
  }
  return plain.subarray(hash.length).toString('utf8');
}

// The key Chrome derives v10/v11 cookie encryption from: PBKDF2 over the macOS keychain password.
export function safeStorageKey(): Buffer {
  if (process.platform !== 'darwin') {
    throw new CliError('COOKIES_UNREADABLE', `Chrome cookie encryption is not supported on ${process.platform}`, 'Only macOS Chrome stores cookies as v10/v11 AES; Windows uses the v20 app-bound format (unsupported)', 4);
  }
  let password: string;
  try {
    password = execFileSync('security', ['find-generic-password', '-w', '-s', 'Chrome Safe Storage', '-a', 'Chrome'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).replace(/\n$/, '');
  } catch {
    throw new CliError('COOKIES_UNREADABLE', 'No "Chrome Safe Storage" entry in the login keychain', 'Unlock the login keychain, or sign in to Slack in Chrome again', 4);
  }
  if (!password) throw new CliError('COOKIES_UNREADABLE', 'The "Chrome Safe Storage" keychain entry is empty', 'Sign in to Slack in Chrome again', 4);
  return pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1');
}

// Chrome may be running, so the database is copied (with any hot WAL/journal) before it is read:
// a lock or a rollback journal must never fail the run.
function copyCookieDb(root: string, dir: string, dest: string): string | null {
  for (const f of ['Network/Cookies', 'Cookies']) {
    const src = join(root, dir, f);
    if (!existsSync(src)) continue;
    const dst = join(dest, 'Cookies');
    copyFileSync(src, dst);
    for (const suffix of ['-wal', '-journal']) if (existsSync(src + suffix)) copyFileSync(src + suffix, dst + suffix);
    return dst;
  }
  return null;
}

interface CookieFileRow extends Omit<CookieRow, 'value' | 'expires_utc'> {
  value: string;
  encrypted_value: Uint8Array;
  expires_utc: string;
}

export function readSlackCookies(root: string, dir: string): CookieRow[] {
  const tmp = mkdtempSync(join(tmpdir(), 'slack2json-cookies-'));
  try {
    const file = copyCookieDb(root, dir, tmp);
    if (!file) throw new CliError('COOKIES_UNREADABLE', `No cookie database in Chrome profile ${dir}`, 'Open Chrome, sign in to Slack, then retry', 4);
    const db = new DatabaseSync(file, { readOnly: true });
    let rows: CookieFileRow[];
    try {
      // expires_utc is microseconds since 1601, past Number.MAX_SAFE_INTEGER: as an INTEGER,
      // node:sqlite refuses the row, so it is read as text and narrowed to a number below.
      // SAFETY: the query selects exactly the CookieFileRow columns; node:sqlite can only promise a
      // Record of SQL values, which does not structurally overlap this shape, hence the double cast.
      rows = db.prepare(`SELECT host_key, name, value, encrypted_value, path, is_secure, is_httponly,
          CAST(expires_utc AS TEXT) AS expires_utc
        FROM cookies WHERE host_key = 'slack.com' OR host_key LIKE '%.slack.com'`).all() as unknown as CookieFileRow[];
    } finally {
      db.close();
    }
    // Decrypted lazily: a profile whose Slack cookies are stored in cleartext needs no keychain.
    let key: Buffer | undefined;
    return rows.map((r) => ({
      host_key: r.host_key, name: r.name, path: r.path,
      expires_utc: Number(r.expires_utc), is_secure: r.is_secure, is_httponly: r.is_httponly,
      value: r.value || decryptChromeCookie(r.host_key, Buffer.from(r.encrypted_value), (key ??= safeStorageKey())),
    }));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function toInjectedCookies(rows: CookieRow[], now = Date.now()): InjectedCookie[] {
  const out: InjectedCookie[] = [];
  for (const r of rows) {
    if (!isSlackHost(r.host_key)) continue;
    const expires = cookieExpirySeconds(r.expires_utc);
    if (expires !== -1 && expires <= now / 1000) continue;
    out.push({
      name: r.name, value: r.value, domain: r.host_key, path: r.path || '/',
      expires, secure: r.is_secure !== 0, httpOnly: r.is_httponly !== 0,
    });
  }
  return out;
}
