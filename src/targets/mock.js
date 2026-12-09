/**
 * A local fake client that renders exactly like the bot expects: a 10x20
 * playfield on a canvas, opaque blocks, a 25%-alpha ghost piece, a hold slot.
 *
 * It exists so the whole pipeline (screenshot -> vision -> AI -> CDP keys ->
 * game -> next game) can be verified without touching any online service.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const MOCK_PAGE = path.resolve(here, '../../mock/index.html');

export const mockTarget = {
  name: 'mock',

  async attach(page, config) {
    const url = config.target.url || `file://${MOCK_PAGE}`;
    await page.goto(url, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__mock && window.__mock.ready === true, null, {
      timeout: 10_000,
    });
    const box = await page.locator('#board').boundingBox();
    if (!box) throw new Error('mock: #board canvas not found');
    return { rect: box };
  },

  async start(page) {
    const state = await page.evaluate(() => window.__mock.state);
    if (state !== 'playing') {
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => window.__mock.state === 'playing', null, { timeout: 5_000 });
    }
  },

  async state(page) {
    const state = await page.evaluate(() => window.__mock.state);
    if (state === 'over') return 'gameover';
    if (state === 'playing') return 'playing';
    return 'menu';
  },

  async restart(page) {
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__mock.state !== 'over', null, { timeout: 5_000 });
  },

  async holdPiece(page) {
    return page.evaluate(() => window.__mock.hold || null);
  },
};
