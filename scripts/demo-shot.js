#!/usr/bin/env node
/**
 * Capture a screenshot of the bot playing the mock client, for the README.
 *   node scripts/demo-shot.js
 */
import fs from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { closeBrowser, openBrowser } from '../src/browser.js';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { getTarget } from '../src/targets/index.js';
import { MOCK_PAGE } from '../src/targets/mock.js';
import { runBot } from '../src/bot.js';

const log = createLogger({ level: 'info' });
const config = loadConfig({
  overrides: {
    target: { name: 'mock', url: `file://${MOCK_PAGE}?stack=6` },
    browser: { headless: true, userDataDir: '.profile-demo', viewport: { width: 640, height: 700 } },
    loop: { maxMinutes: 0.12, pollMs: 30, afterActionMs: 10 },
  },
});

const handle = await openBrowser(config, log);
try {
  await runBot({ page: handle.page, target: getTarget('mock'), config, log });
  await delay(200);
  await fs.mkdir('docs', { recursive: true });
  await handle.page.screenshot({ path: 'docs/demo.png' });
  log.info('wrote docs/demo.png');
} finally {
  await closeBrowser(handle, log);
}
