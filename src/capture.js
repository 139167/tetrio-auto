/**
 * Screenshot capture helpers.
 *
 * Uses the raw CDP `Page.captureScreenshot` command instead of
 * `page.screenshot()`. Playwright's helper waits for webfonts to settle before
 * every shot, which never happens on a game client that streams fonts, so it
 * stalls for the full 30s timeout. CDP captures immediately.
 *
 * The whole viewport is captured and cropped in JS: CDP's `clip` option returns
 * blank surfaces for canvas-heavy pages in headless mode.
 */
import { decodePng } from './vision.js';

const sessions = new WeakMap();

async function cdpSession(page) {
  let session = sessions.get(page);
  if (!session) {
    session = await page.context().newCDPSession(page);
    sessions.set(page, session);
  }
  return session;
}

function normalise(rect) {
  return {
    x: Math.max(0, Math.round(rect.x)),
    y: Math.max(0, Math.round(rect.y)),
    width: Math.max(1, Math.round(rect.width)),
    height: Math.max(1, Math.round(rect.height)),
  };
}

/** Copy a sub-rectangle out of a raster image. */
export function cropImage(image, rect) {
  const { x, y, width, height } = normalise(rect);
  const w = Math.min(width, image.width - x);
  const h = Math.min(height, image.height - y);
  const out = new Uint8Array(w * h * 4);
  for (let row = 0; row < h; row += 1) {
    const from = ((y + row) * image.width + x) * 4;
    out.set(image.data.subarray(from, from + w * 4), row * w * 4);
  }
  return { width: w, height: h, data: out };
}

/**
 * Grab the playfield and return it as raster data.
 *
 * @param {import('playwright-core').Page} page
 * @param {{x: number, y: number, width: number, height: number}} rect CSS pixel box
 * @returns {Promise<{image: import('./vision.js').RasterImage, rect: {x:number,y:number,width:number,height:number}}>}
 */
export async function grab(page, rect) {
  const session = await cdpSession(page);
  const { data } = await session.send('Page.captureScreenshot', { format: 'png' });
  const full = decodePng(Buffer.from(data, 'base64'));
  const image = cropImage(full, rect);
  return { image, rect: { x: 0, y: 0, width: image.width, height: image.height } };
}

/** Grab an arbitrary region (hold box, side panels, ...). */
export async function grabRegion(page, rect) {
  return grab(page, rect);
}
