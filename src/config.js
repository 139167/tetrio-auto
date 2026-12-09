/**
 * Configuration: defaults + JSON file + CLI overrides.
 */
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_CONFIG = {
  target: {
    name: 'mock',
    /** page to open; null = the target's built-in default */
    url: null,
    /** CSS selector of the playfield element (canvas), null = largest canvas */
    canvasSelector: null,
    /** explicit playfield box in CSS pixels, overrides canvas detection */
    rect: null,
    /** fractions of the canvas to trim: {top,right,bottom,left} */
    insets: null,
    /** selectors that identify a screen state, e.g. {playing: '.playing', gameover: '.over'} */
    selectors: {},
    /** optional box of the hold slot, enables the hold AI */
    holdRect: null,
    /** how to start the next game */
    restart: { keys: ['Enter'], click: [], delayMs: 0 },
    /** how to leave the main menu on start */
    start: { keys: [], click: [], delayMs: 0 },
  },
  browser: {
    /** 'launch' (own window, persistent profile) or 'attach' (existing Chrome via CDP) */
    mode: 'launch',
    channel: 'msedge',
    headless: false,
    userDataDir: '.profile',
    cdpUrl: 'http://127.0.0.1:9222',
    viewport: { width: 1280, height: 900 },
    args: [],
  },
  board: {
    cols: 10,
    rows: 20,
    /** overrides for block colours, {id: [r,g,b]} */
    palette: {},
    background: [16, 16, 24],
    thresholds: { solidMin: 0.7, ghostMin: 0.18, maxResidual: 52 },
  },
  input: {
    /** 'tap' = one press per column, 'das' = hold and let DAS/ARR do the work */
    mode: 'tap',
    keys: {},
    timing: {},
  },
  ai: {
    useHold: true,
    holdMargin: 12,
    weights: {},
  },
  loop: {
    pollMs: 45,
    afterActionMs: 20,
    actionSettleMs: 250,
    lockTimeoutMs: 600,
    maxMovesPerTick: 6,
    gameOverDetectMs: 1500,
    gameOverMinBlocks: 8,
    restartCooldownMs: 1500,
    maxRestartAttempts: 5,
    restartDelayMs: 900,
    idleTimeoutMs: 0,
    maxGames: 0,
    maxMinutes: 0,
  },
  log: { level: 'info' },
};

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function deepMerge(base, extra) {
  if (!isPlainObject(extra)) return base;
  const out = Array.isArray(base) ? base.slice() : { ...base };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) continue;
    if (isPlainObject(value) && isPlainObject(base[key])) out[key] = deepMerge(base[key], value);
    else out[key] = value;
  }
  return out;
}

/**
 * @param {{file?: string, overrides?: object, cwd?: string}} [opts]
 */
export function loadConfig(opts = {}) {
  const cwd = opts.cwd || process.cwd();
  let config = structuredClone(DEFAULT_CONFIG);

  const explicit = opts.file ? path.resolve(cwd, opts.file) : null;
  const fallback = path.resolve(cwd, 'config/local.json');
  const file = explicit || (fs.existsSync(fallback) ? fallback : null);

  if (explicit && !fs.existsSync(explicit)) {
    throw new Error(`config file not found: ${explicit}`);
  }
  if (file) {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    config = deepMerge(config, raw);
    config.__file = file;
  }
  config = deepMerge(config, opts.overrides || {});
  return config;
}
