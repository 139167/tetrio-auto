/**
 * Screenshot capture helpers.
 */
import { decodePng } from './vision.js';

/**
 * Grab the playfield and return it as raster data.
 *
 * The clip is expressed in CSS pixels; the returned image is in device pixels,
 * so the vision layer must work with ratios (it does: cell size = width / cols).
 *
 * @param {import('playwright-core').Page} page
 * @param {{x: number, y: number, width: number, height: number}} rect CSS pixel box
 * @returns {Promise<{image: import('./vision.js').RasterImage, rect: {x:number,y:number,width:number,height:number}}>}
 */
export async function grab(page, rect) {
  const buffer = await page.screenshot({
    clip: {
      x: Math.max(0, Math.round(rect.x)),
      y: Math.max(0, Math.round(rect.y)),
      width: Math.max(1, Math.round(rect.width)),
      height: Math.max(1, Math.round(rect.height)),
    },
    type: 'png',
  });
  const image = decodePng(buffer);
  return { image, rect: { x: 0, y: 0, width: image.width, height: image.height } };
}

/**
 * Grab an arbitrary region (used for the hold box and other side panels).
 */
export async function grabRegion(page, rect) {
  return grab(page, rect);
}
