#!/usr/bin/env node
/**
 * CLI.
 *
 *   node src/index.js play            # play the mock client (bundled)
 *   node src/index.js play --target tetris
 *   node src/index.js probe --target tetris
 *   node src/index.js selfcheck       # no browser needed
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { closeBrowser, openBrowser } from './browser.js';
import { runBot, summarise } from './bot.js';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { runSelfcheck } from './selfcheck.js';
import { getTarget } from './targets/index.js';

function parseArgs(argv) {
  const [command = 'play', ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq > -1) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else {
      const next = rest[i + 1];
      if (next && !next.startsWith('--')) {
        flags[arg.slice(2)] = next;
        i += 1;
      } else {
        flags[arg.slice(2)] = true;
      }
    }
  }
  return { command, flags };
}

function parseRect(value) {
  if (!value || value === true) return null;
  const parts = String(value).split(',').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) {
    throw new Error(`--rect expects "x,y,width,height", got "${value}"`);
  }
  return { x: parts[0], y: parts[1], width: parts[2], height: parts[3] };
}

function overridesFromFlags(flags) {
  const overrides = {};
  if (flags.target) overrides.target = { name: String(flags.target) };
  if (flags.url) overrides.target = { ...(overrides.target || {}), url: String(flags.url) };
  if (flags.canvas) overrides.target = { ...(overrides.target || {}), canvasSelector: String(flags.canvas) };
  if (flags.rect) overrides.target = { ...(overrides.target || {}), rect: parseRect(flags.rect) };
  if (flags['hold-rect']) overrides.target = { ...(overrides.target || {}), holdRect: parseRect(flags['hold-rect']) };
  if (flags.headless) overrides.browser = { headless: true };
  if (flags.mode) overrides.browser = { ...(overrides.browser || {}), mode: String(flags.mode) };
  if (flags.channel) overrides.browser = { ...(overrides.browser || {}), channel: String(flags.channel) };
  if (flags.profile) overrides.browser = { ...(overrides.browser || {}), userDataDir: String(flags.profile) };
  if (flags.cdp) overrides.browser = { ...(overrides.browser || {}), cdpUrl: String(flags.cdp) };
  if (flags.games) overrides.loop = { ...(overrides.loop || {}), maxGames: Number(flags.games) };
  if (flags.minutes) overrides.loop = { ...(overrides.loop || {}), maxMinutes: Number(flags.minutes) };
  if (flags.pidle) overrides.loop = { ...(overrides.loop || {}), idleTimeoutMs: Number(flags.pidle) };
  if (flags.debug) overrides.log = { level: 'debug' };
  return overrides;
}

async function probe(config, flags, log) {
  const handle = await openBrowser(config, log);
  const { page } = handle;
  try {
    if (flags.url) {
      await page.goto(String(flags.url), { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {});
    }
    const waitSeconds = Number(flags.wait ?? 4);
    log.info(`waiting ${waitSeconds}s — navigate the client to the playfield now`);
    await page.waitForTimeout(waitSeconds * 1000);

    const info = await page.evaluate(() => {
      const rectOf = (el) => {
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
      };
      const canvases = [...document.querySelectorAll('canvas')].map((el, i) => ({
        index: i,
        id: el.id || null,
        className: typeof el.className === 'string' ? el.className || null : null,
        rect: rectOf(el),
      }));
      const ids = [...document.querySelectorAll('[id]')].map((el) => el.id).slice(0, 120);
      return {
        url: location.href,
        title: document.title,
        dpr: window.devicePixelRatio,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        canvases,
        ids,
        text: (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 800),
      };
    });
    console.log(JSON.stringify(info, null, 2));

    const biggest = [...info.canvases].sort(
      (a, b) => b.rect.width * b.rect.height - a.rect.width * a.rect.height,
    )[0];
    if (biggest) {
      const { x, y, width, height } = biggest.rect;
      log.info(`largest canvas: --rect "${x},${y},${width},${height}"`);
      log.info('if the playfield is a sub-box, trim it with --rect or target.insets');
    }

    fs.mkdirSync('out', { recursive: true });
    const file = path.resolve('out', `probe-${Date.now()}.png`);
    await page.screenshot({ path: file });
    log.info(`screenshot written to ${file}`);
    return { info, screenshot: file };
  } finally {
    await closeBrowser(handle, log);
  }
}

async function play(config, flags, log) {
  const target = getTarget(config.target.name);
  const handle = await openBrowser(config, log);
  const controller = new AbortController();
  const onSigint = () => {
    log.info('interrupt received, finishing the current tick');
    controller.abort();
  };
  process.once('SIGINT', onSigint);

  try {
    log.info(`target: ${target.name}`);
    const stats = await runBot({
      page: handle.page,
      target,
      config,
      log,
      signal: controller.signal,
    });
    const line = summarise(stats);
    log.info(line);
    if (flags.json) console.log(JSON.stringify(stats, null, 2));
    return stats;
  } finally {
    process.removeListener('SIGINT', onSigint);
    await closeBrowser(handle, log);
  }
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  const config = loadConfig({
    file: flags.config ? String(flags.config) : undefined,
    overrides: overridesFromFlags(flags),
  });
  const log = createLogger({ level: config.log.level });

  switch (command) {
    case 'play':
      await play(config, flags, log);
      break;
    case 'probe':
      await probe(config, flags, log);
      break;
    case 'selfcheck': {
      const report = await runSelfcheck();
      console.log(JSON.stringify(report, null, 2));
      if (!report.ok) process.exitCode = 1;
      break;
    }
    case 'help':
    case '--help':
    case '-h':
      printHelp();
      break;
    default:
      printHelp();
      throw new Error(`unknown command "${command}"`);
  }
}

function printHelp() {
  console.log(`tetris-auto

Usage:
  node src/index.js <command> [flags]

Commands:
  play        play (default). Runs until interrupted, or until --games/--minutes is reached.
  probe       open the client and dump canvases/ids/text so a target can be calibrated.
  selfcheck   verify vision + AI without a browser.

Flags:
  --target <mock|tetris>   which client adapter to use (default: mock)
  --url <url>              page to open
  --canvas <selector>      CSS selector of the playfield canvas
  --rect x,y,w,h           explicit playfield box in CSS pixels
  --hold-rect x,y,w,h      hold slot box (relative to the playfield), enables hold AI
  --games <n>              stop after n finished games
  --minutes <n>            stop after n minutes
  --headless               run the browser headless
  --mode <launch|attach>   own a browser, or attach to one over CDP
  --cdp <url>              CDP endpoint for --mode attach (default http://127.0.0.1:9222)
  --profile <dir>          persistent profile directory (default .profile)
  --config <file>          JSON config file (default config/local.json if present)
  --json                   print the final stats as JSON
  --debug                  verbose logging
`);
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exitCode = 1;
});
