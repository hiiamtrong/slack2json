import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type BrowserContext } from 'playwright-core';
import { readSlackCookies, toInjectedCookies, type Profile } from './chrome.ts';
import { CliError } from './errors.ts';

export interface Session { token: string; cookieHeader: string; }

// Chrome keeps the Slack cookies encrypted and the cloned profile cannot carry them, so they are
// decrypted from the profile itself and injected into a throwaway browser that is deleted afterwards.
export async function openSession(root: string, profile: Profile, workspace: string, opt: { channel: string; headed: boolean; timeoutMs: number; log: (m: string) => void }): Promise<Session> {
  const cookies = toInjectedCookies(readSlackCookies(root, profile.dir));
  const tmp = mkdtempSync(join(tmpdir(), 'slack2json-'));
  let ctx: BrowserContext | undefined;
  try {
    opt.log(`Launching ${opt.channel}${opt.headed ? '' : ' (headless)'} with ${cookies.length} Slack cookies`);
    try {
      ctx = await chromium.launchPersistentContext(tmp, {
        channel: opt.channel, headless: !opt.headed, timeout: Math.min(opt.timeoutMs, 60_000),
        handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
        ignoreDefaultArgs: ['--enable-automation'],
      });
    } catch (e) {
      throw new CliError('BROWSER_FAILED', (e as Error).message.split('\n')[0], `Is "${opt.channel}" installed? Try --channel msedge|chromium`, 5);
    }
    await ctx.addCookies(cookies);
    const page = await ctx.newPage();
    await page.goto('https://app.slack.com/client', { waitUntil: 'domcontentloaded', timeout: opt.timeoutMs });
    const deadline = Date.now() + opt.timeoutMs;
    let token: string | null = null; let seen = '';
    while (!token && Date.now() < deadline) {
      await page.waitForTimeout(1000);
      const r = await page.evaluate((ws: string) => {
        try {
          const teams = Object.values(JSON.parse(localStorage.getItem('localConfig_v2') || '{}').teams || {}) as any[];
          return { token: teams.find((t) => t.domain === ws)?.token ?? null, seen: teams.map((t) => t.domain).join(',') };
        } catch { return { token: null, seen: '' }; }
      }, workspace);
      token = r.token; seen = r.seen;
    }
    if (!token) {
      throw new CliError('NOT_LOGGED_IN', `No Slack session for "${workspace}" in profile ${profile.dir}${seen ? ` (signed in: ${seen})` : ''}`,
        `Open https://${workspace}.slack.com in Chrome profile "${profile.name}" and sign in, then retry`, 4);
    }
    opt.log(`Session for ${workspace} (${profile.email ?? profile.name})`);
    // The token is worthless without `d`, and the browser has already accepted every cookie it needs.
    return { token, cookieHeader: cookies.map((c) => `${c.name}=${c.value}`).join('; ') };
  } finally {
    await ctx?.close().catch(() => {});
    rmSync(tmp, { recursive: true, force: true });
  }
}
