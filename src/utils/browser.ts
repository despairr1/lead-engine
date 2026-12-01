import type { Browser, BrowserContext, BrowserContextOptions } from 'playwright';
import { chromium as plainChromium, devices } from 'playwright';
import { chromium } from 'playwright-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import { config } from '../config';
import { errMsg, logger } from './logger';
import { WIN11_CHROME_UA } from './ua';

chromium.use(StealthPlugin());

export { chromium };

export { WIN11_CHROME_UA };

export const NAV_TIMEOUT_MS = 15_000;

// tsx (esbuild keepNames) wraps functions passed to page.evaluate in __name(); the page needs a no-op shim.
export const NAME_SHIM = 'globalThis.__name = globalThis.__name || ((fn) => fn);';

export async function launchBrowser(headless: boolean = config.HEADLESS): Promise<Browser> {
  try {
    const browser = await chromium.launch({ headless });
    logger.debug({ headless }, 'chromium launched');
    return browser;
  } catch (err) {
    throw new Error(`Chromium failed to launch (run "npx playwright install chromium" once): ${errMsg(err)}`);
  }
}

/** Fresh isolated context that looks like desktop Chrome on Windows 11. */
export async function newDesktopContext(browser: Browser, extra: BrowserContextOptions = {}): Promise<BrowserContext> {
  const context = await browser.newContext({
    userAgent: WIN11_CHROME_UA,
    viewport: { width: 1366, height: 900 },
    locale: 'en-US',
    timezoneId: 'America/Chicago',
    ...extra,
  });
  await context.addInitScript(NAME_SHIM);
  context.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);
  context.setDefaultTimeout(NAV_TIMEOUT_MS);
  return context;
}

let plainBrowser: Promise<Browser> | null = null;

async function plainContext(options: BrowserContextOptions): Promise<BrowserContext> {
  plainBrowser ??= plainChromium.launch({ headless: true });
  const context = await (await plainBrowser).newContext({ locale: 'en-US', timezoneId: 'America/Chicago', ...options });
  await context.addInitScript(NAME_SHIM);
  context.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);
  context.setDefaultTimeout(NAV_TIMEOUT_MS);
  return context;
}

/**
 * A context that a website sees as a real phone (Chrome on a Pixel). It comes from a plain browser, not the disguised
 * one: the disguise reports a Windows desktop whatever the context says, so builders that pick the layout by device
 * (Wix, GoDaddy and others) hand it their desktop page, which then looks broken at phone width when it is not.
 */
export const newPhoneContext = () => plainContext(devices['Pixel 7']);

/** An ordinary visitor on a computer, from the same plain browser: what a public Facebook page is read with. */
export const newPlainContext = () => plainContext({ viewport: { width: 1366, height: 900 } });

export async function closePlainBrowser(): Promise<void> {
  const b = plainBrowser;
  plainBrowser = null;
  if (b) await closeQuietly(await b.catch(() => null), 'plain browser');
}

export async function closeQuietly(target: { close(): Promise<void> } | null | undefined, label: string): Promise<void> {
  if (!target) return;
  try {
    await target.close();
  } catch (err) {
    logger.warn({ err: errMsg(err) }, `failed to close ${label}`);
  }
}
