#!/usr/bin/env node
/**
 * End-to-end proof, in two phases:
 *
 *  1. real play  — the bot plays the bundled mock client for a while; it must
 *                  place pieces and clear lines purely from screenshots.
 *  2. restart    — the mock is told to end every game after 6 pieces; the bot
 *                  must notice the game over screen and start the next run by
 *                  itself, repeatedly.
 *
 *   node scripts/e2e.js
 */
import assert from 'node:assert/strict';
import process from 'node:process';
import { closeBrowser, openBrowser } from '../src/browser.js';
import { runBot, summarise } from '../src/bot.js';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { getTarget } from '../src/targets/index.js';
import { MOCK_PAGE } from '../src/targets/mock.js';

const log = createLogger({ level: process.env.DEBUG ? 'debug' : 'info' });
const target = getTarget('mock');
const PLAY_SECONDS = Number(process.env.PLAY_SECONDS || 25);
const GAMES = Number(process.env.GAMES || 3);
const DIE_AFTER = Number(process.env.DIE_AFTER || 6);

function makeConfig({ query, overrides }) {
  return loadConfig({
    overrides: {
      target: { name: 'mock', url: `file://${MOCK_PAGE}?${query}` },
      browser: { headless: true, userDataDir: '.profile-e2e' },
      loop: {
        pollMs: 30,
        afterActionMs: 10,
        gameOverDetectMs: 900,
        restartDelayMs: 400,
        ...overrides,
      },
    },
  });
}

async function session(page, config, budgetMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    log.warn('session budget exhausted, aborting');
    controller.abort();
  }, budgetMs);
  try {
    return await runBot({ page, target, config, log, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

const handle = await openBrowser(
  makeConfig({ query: '', overrides: {} }),
  log,
);

let playStats;
let restartStats;
try {
  log.info(`--- phase 1: play for ${PLAY_SECONDS}s ---`);
  playStats = await session(
    handle.page,
    makeConfig({ query: 'stack=8', overrides: { maxMinutes: PLAY_SECONDS / 60 } }),
    PLAY_SECONDS * 1000 + 30_000,
  );
  log.info(`phase 1: ${summarise(playStats)}`);

  log.info(`--- phase 2: ${GAMES} games that end after ${DIE_AFTER} pieces ---`);
  restartStats = await session(
    handle.page,
    makeConfig({
      query: `stack=6&die=${DIE_AFTER}`,
      overrides: { maxGames: GAMES, maxMinutes: 10 },
    }),
    180_000,
  );
  log.info(`phase 2: ${summarise(restartStats)}`);
  log.info(`per game: ${JSON.stringify(restartStats.perGame)}`);
} finally {
  await closeBrowser(handle, log);
}

assert.ok(playStats.pieces >= 40, `phase 1: expected >=40 pieces, got ${playStats.pieces}`);
assert.ok(playStats.hardDrops === playStats.pieces, 'phase 1: every piece should be placed by a hard drop');
assert.ok(playStats.lines > 0, 'phase 1: expected at least one line clear');

assert.ok(restartStats.games >= GAMES, `phase 2: expected >=${GAMES} games, got ${restartStats.games}`);
assert.ok(
  restartStats.perGame.every((g) => g.pieces === DIE_AFTER),
  `phase 2: every game should end at ${DIE_AFTER} pieces, got ${JSON.stringify(restartStats.perGame)}`,
);

console.log(`
E2E PASSED
  phase 1  ${summarise(playStats)}
  phase 2  ${summarise(restartStats)}
`);
process.exit(0);
