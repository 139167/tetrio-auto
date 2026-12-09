/**
 * Browser plumbing: either take over an existing Chrome/Edge over CDP (so a
 * hand-made login session is reused) or launch a persistent profile.
 */
import { chromium } from 'playwright-core';

/**
 * @param {object} config
 * @param {{info: Function, warn: Function, debug: Function}} log
 * @returns {Promise<{page: import('playwright-core').Page, browser: any, owned: boolean}>}
 */
export async function openBrowser(config, log) {
  const b = config.browser;

  if (b.mode === 'attach') {
    log.info(`attaching to CDP endpoint ${b.cdpUrl}`);
    const browser = await chromium.connectOverCDP(b.cdpUrl, { timeout: 20_000 });
    const context = browser.contexts()[0] || (await browser.newContext());
    const page = context.pages().find((p) => !p.url().startsWith('devtools://')) || (await context.newPage());
    return { page, browser, owned: false };
  }

  log.info(`launching ${b.channel || 'chromium'} (${b.headless ? 'headless' : 'headed'})`);
  const context = await chromium.launchPersistentContext(b.userDataDir, {
    channel: b.channel || undefined,
    headless: !!b.headless,
    viewport: b.viewport,
    args: ['--disable-blink-features=AutomationControlled', ...(b.args || [])],
    ignoreDefaultArgs: ['--enable-automation'],
  });
  const page = context.pages()[0] || (await context.newPage());
  return { page, browser: context, owned: true };
}

/** Close only what we opened; an attached browser belongs to the user. */
export async function closeBrowser(handle, log) {
  if (!handle) return;
  if (!handle.owned) {
    log?.debug('leaving the attached browser open');
    return;
  }
  try {
    await handle.browser.close();
  } catch (err) {
    log?.warn(`failed to close browser: ${err.message}`);
  }
}
