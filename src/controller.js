/**
 * Input layer: translates a target (rotation, column) into keyboard actions and
 * drives the page through CDP. Every tap is a real keydown/keyup pair, which is
 * what canvas games listen for — synthesised `element.dispatchEvent` events do
 * not carry `isTrusted` and are ignored by the client's input handler.
 */
export const DEFAULT_KEYS = Object.freeze({
  left: 'ArrowLeft',
  right: 'ArrowRight',
  softDrop: 'ArrowDown',
  hardDrop: 'Space',
  rotateCW: 'ArrowUp',
  rotateCCW: 'KeyZ',
  hold: 'KeyC',
});

export const DEFAULT_TIMING = Object.freeze({
  /** ms a key is held during a tap */
  tapMs: 12,
  /** ms of silence between taps */
  gapMs: 8,
  /** DAS delay for held moves */
  dasMs: 130,
  /** ARR, i.e. ms per extra column while DAS is charged */
  arrMs: 18,
  /** how many columns a single tick may move (keeps the plan re-checkable) */
  maxMovesPerTick: 4,
});

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

/**
 * Shortest rotation path from `from` to `to`, in {dir, steps}.
 * @returns {{dir: 'cw'|'ccw', steps: number}}
 */
export function rotationDelta(from, to) {
  const cw = (((to - from) % 4) + 4) % 4;
  const ccw = (((from - to) % 4) + 4) % 4;
  if (cw <= ccw) return { dir: 'cw', steps: cw };
  return { dir: 'ccw', steps: ccw };
}

/**
 * Build the ordered action list that reaches (toRot, toCol) from (fromRot, fromCol).
 *
 * Rotating first keeps the origin stable: SRS kicks are applied by the game when
 * a rotation would clip, and the bot re-reads the board after every tick anyway.
 *
 * @param {{fromRot: number, fromCol: number, toRot: number, toCol: number, maxMoves?: number}} p
 * @returns {Array<{type: 'rotate'|'move'|'hardDrop'|'hold', dir?: string, steps?: number, dx?: number}>}
 */
export function planActions({ fromRot, fromCol, toRot, toCol, maxMoves = Infinity }) {
  const actions = [];
  const rot = rotationDelta(fromRot, toRot);
  if (rot.steps > 0) actions.push({ type: 'rotate', dir: rot.dir, steps: rot.steps });

  let dx = toCol - fromCol;
  if (maxMoves !== Infinity && Math.abs(dx) > maxMoves) {
    dx = Math.sign(dx) * maxMoves;
  }
  if (dx !== 0) actions.push({ type: 'move', dx });
  return actions;
}

export class Input {
  /**
   * @param {import('playwright-core').Page} page
   * @param {{keys?: object, timing?: object}} [config]
   */
  constructor(page, config = {}) {
    this.page = page;
    this.keys = { ...DEFAULT_KEYS, ...(config.keys || {}) };
    this.timing = { ...DEFAULT_TIMING, ...(config.timing || {}) };
    this.sent = 0;
  }

  async tap(key) {
    await this.page.keyboard.down(key);
    await sleep(this.timing.tapMs);
    await this.page.keyboard.up(key);
    await sleep(this.timing.gapMs);
    this.sent += 1;
  }

  async press(key) {
    await this.page.keyboard.press(key);
    this.sent += 1;
  }

  /** Hold the key for the DAS path, then release. */
  async hold(key, ms) {
    await this.page.keyboard.down(key);
    await sleep(ms);
    await this.page.keyboard.up(key);
    this.sent += 1;
  }

  async move(dx, { mode = 'tap' } = {}) {
    if (!dx) return;
    const key = dx > 0 ? this.keys.right : this.keys.left;

    if (mode === 'das' && Math.abs(dx) > 1) {
      const extra = Math.abs(dx) - 1;
      const ms = this.timing.dasMs + extra * this.timing.arrMs + this.timing.tapMs;
      await this.hold(key, ms);
      return;
    }

    for (let i = 0; i < Math.abs(dx); i += 1) await this.tap(key);
  }

  async rotate(dir, steps) {
    const key = dir === 'ccw' ? this.keys.rotateCCW : this.keys.rotateCW;
    for (let i = 0; i < steps; i += 1) await this.tap(key);
  }

  async hardDrop() {
    await this.press(this.keys.hardDrop);
    this.sent += 1;
  }

  async holdPiece() {
    await this.tap(this.keys.hold);
  }
}
