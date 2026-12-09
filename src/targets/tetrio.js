/**
 * TETR.IO web client adapter.
 *
 * Kept deliberately config-driven: the client is a closed-source canvas app, so
 * the playfield box, the screen-state selectors and the "next game" gesture are
 * all provided by the user (see `node src/index.js probe`). The bot never
 * hard-codes a build-specific DOM path.
 *
 * Scope: solo / offline modes (40 LINES, BLITZ, ZEN, custom rooms on a server you
 * control). Online matchmaking is intentionally not automated — see the
 * "Scope" section of the README.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

function clampRect(rect) {
  return {
    x: Math.max(0, Math.round(rect.x)),
    y: Math.max(0, Math.round(rect.y)),
    width: Math.max(1, Math.round(rect.width)),
    height: Math.max(1, Math.round(rect.height)),
  };
}

async function findPlayfield(page, config) {
  const t = config.target;

  if (t.rect) return clampRect(t.rect);

  let box = null;
  if (t.canvasSelector) {
    box = await page.locator(t.canvasSelector).first().boundingBox();
  } else {
    box = await page.evaluate(() => {
      const candidates = [];
      for (const el of document.querySelectorAll('canvas')) {
        const r = el.getBoundingClientRect();
        if (r.width < 40 || r.height < 80) continue;
        candidates.push({ x: r.x, y: r.y, width: r.width, height: r.height, area: r.width * r.height });
      }
      candidates.sort((a, b) => b.area - a.area);
      return candidates[0] || null;
    });
  }

  if (!box) {
    throw new Error(
      'no playfield canvas found. Open the game to the playfield, then run ' +
        '`node src/index.js probe --target tetrio` and set target.canvasSelector ' +
        'or target.rect in config/local.json.',
    );
  }

  const insets = { top: 0, right: 0, bottom: 0, left: 0, ...(t.insets || {}) };
  return clampRect({
    x: box.x + box.width * insets.left,
    y: box.y + box.height * insets.top,
    width: box.width * (1 - insets.left - insets.right),
    height: box.height * (1 - insets.top - insets.bottom),
  });
}

async function clickFirst(page, selectors) {
  for (const selector of selectors || []) {
    const locator = page.locator(selector).first();
    if ((await locator.count()) > 0) {
      await locator.click({ timeout: 3_000 }).catch(() => {});
      return true;
    }
  }
  return false;
}

export const tetrioTarget = {
  name: 'tetrio',

  async attach(page, config) {
    const url = config.target.url || 'https://tetr.io/';
    const pageUrl = page.url();
    const sameHost = (() => {
      try {
        return new URL(pageUrl).host === new URL(url).host;
      } catch {
        return false;
      }
    })();

    if (!sameHost) {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    }
    await page.bringToFront().catch(() => {});
    // Give the client a moment to lay out; the playfield box is read after this.
    await page.waitForTimeout(config.target.attachDelayMs ?? 1_200);

    const rect = await findPlayfield(page, config);
    return { rect };
  },

  async start(page, config) {
    const s = config.target.start || {};
    if (s.keys?.length) for (const key of s.keys) await page.keyboard.press(key);
    await clickFirst(page, s.click);
    if (s.delayMs) await page.waitForTimeout(s.delayMs);
  },

  async state(page, ctx, config) {
    const s = config.target.selectors || {};
    const has = async (selector) => {
      if (!selector) return false;
      return (await page.locator(selector).count()) > 0;
    };
    if (await has(s.gameover)) return 'gameover';
    if (await has(s.playing)) return 'playing';
    if (await has(s.menu)) return 'menu';
    return 'unknown';
  },

  /**
   * Start the next solo run. Everything is config driven because the gesture
   * depends on the mode: ENTER for a restart prompt, a click on "play again",
   * or re-selecting the mode from the menu.
   */
  async restart(page, config) {
    const r = config.target.restart || {};
    await clickFirst(page, r.click);
    for (const key of r.keys || []) await page.keyboard.press(key);
    if (r.delayMs) await page.waitForTimeout(r.delayMs);
  },

  /**
   * Optional: read the hold slot from pixels. Configure target.holdRect to enable.
   */
  async holdPiece(page, ctx, config) {
    const rect = config.target.holdRect;
    if (!rect) return null;

    // Lazy import keeps the browser-free paths (tests, selfcheck) dependency free.
    const { grab } = await import('../capture.js');
    const { readBoard } = await import('../vision.js');
    const { buildPalette } = await import('../palette.js');
    const { identify } = await import('../pieces.js');
    const { cellsOf } = await import('../vision.js');

    const box = {
      x: ctx.rect.x + rect.x,
      y: ctx.rect.y + rect.y,
      width: rect.width,
      height: rect.height,
    };
    const frame = await grab(page, box);
    const image = readBoard({
      image: frame.image,
      rect: frame.rect,
      cols: 4,
      rows: 4,
      palette: buildPalette(config.board.palette, config.board.background),
      thresholds: config.board.thresholds,
    });
    const piece = identify(cellsOf(image.solid, 4, 4));
    return piece ? piece.name : null;
  },
};

export const TETRIO_HELP = path.join(here, '..', '..', 'config', 'tetrio.example.json');
