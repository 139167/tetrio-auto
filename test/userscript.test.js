import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { describe, it } from 'node:test';

/**
 * The userscript is a single self-contained file (that is the whole point of a
 * Tampermonkey script), so it is loaded in a VM with just enough DOM stubs and
 * its engine is exercised directly.
 */
function fakeElement() {
  const el = {
    style: {},
    classList: { toggle() {}, add() {}, remove() {} },
    addEventListener() {},
    removeEventListener() {},
    appendChild() {},
    remove() {},
    querySelector: () => fakeElement(),
    querySelectorAll: () => [],
    textContent: '',
    innerHTML: '',
    id: '',
  };
  return el;
}

function loadEngine() {
  const code = fs.readFileSync('userscript/tetris-solo-bot.user.js', 'utf8');
  const storage = new Map();
  const sandbox = {
    document: {
      readyState: 'complete',
      head: { appendChild() {} },
      body: fakeElement(),
      createElement: () => fakeElement(),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
    },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    },
    performance: { now: () => Date.now() },
    setInterval: () => 0,
    setTimeout: (fn) => {
      fn();
      return 0;
    },
    clearInterval() {},
    KeyboardEvent: class {
      constructor(type, init) {
        Object.assign(this, init);
        this.type = type;
      }
    },
    Event: class {},
    requestAnimationFrame: () => 0,
    addEventListener() {},
    removeEventListener() {},
    console,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  if (!sandbox.__tetrisSoloBot) throw new Error('userscript did not expose its API');
  return sandbox.__tetrisSoloBot.engine;
}

const engine = loadEngine();

function boardFrom(rows) {
  // rows: array of 20 strings, '.' empty, '#' filled
  const board = engine.emptyBoard();
  rows.forEach((line, y) => {
    for (let x = 0; x < 10; x += 1) if (line[x] === '#') board[y * 10 + x] = 8;
  });
  return board;
}

const stacked = boardFrom([
  '..........',
  '..........',
  '..........',
  '..........',
  '..........',
  '..........',
  '..........',
  '..........',
  '..........',
  '..........',
  '..........',
  '..........',
  '..........',
  '..........',
  '..........',
  '..........',
  '..........',
  '.......###',
  '..##...###',
  '#####..###',
]);

describe('T-spin detection', () => {
  it('is a spin when three corners around the T are blocked', () => {
    // T pointing up at col 3, row 5: corners (3,5) (5,5) (3,7) (5,7)
    const board = engine.emptyBoard();
    board[5 * 10 + 3] = 8; // corner
    board[5 * 10 + 5] = 8; // corner
    board[7 * 10 + 3] = 8; // corner
    const cells = engine.cellsFor('T', 0);
    assert.equal(engine.isTSpin(board, cells, 3, 5), true);
  });

  it('is not a spin with only two blocked corners', () => {
    const board = engine.emptyBoard();
    board[5 * 10 + 3] = 8;
    board[5 * 10 + 5] = 8;
    const cells = engine.cellsFor('T', 0);
    assert.equal(engine.isTSpin(board, cells, 3, 5), false);
  });

  it('counts walls as blocked corners', () => {
    const board = engine.emptyBoard();
    // T pointing right, hugging the left wall: two corners are outside the
    // board, one more is a real block.
    const cells = engine.cellsFor('T', 1);
    board[7 * 10 + 1] = 8;
    assert.equal(engine.isTSpin(board, cells, 0, 5), true);
  });
});

describe('placement search', () => {
  it('only returns legal placements', () => {
    for (const name of ['I', 'J', 'L', 'O', 'S', 'T', 'Z']) {
      const options = engine.placements(stacked, name);
      assert.ok(options.length > 0, `no placements for ${name}`);
      for (const option of options) {
        assert.ok(option.col >= 0 && option.col < 10);
        assert.ok(option.row >= 0 && option.row < 20);
        assert.ok(Number.isFinite(option.score));
      }
    }
  });

  it('reports spin exactly when the 3-corner rule holds', () => {
    const options = engine.placements(stacked, 'T');
    for (const option of options) {
      const cells = engine.cellsFor('T', option.rot);
      const expected = engine.isTSpin(stacked, cells, option.col, option.row);
      assert.equal(option.spin, expected, `rot ${option.rot} col ${option.col}`);
    }
  });

  it('rewards a T-spin over the same board without one', () => {
    const withSpin = engine.evaluate(stacked, 1, 4, 4, true);
    const without = engine.evaluate(stacked, 1, 4, 4, false);
    assert.ok(withSpin > without);
  });

  it('finds a spin opportunity when one exists', () => {
    // A T-slot: a 3 wide notch with a roof over its stem.
    // Row 19 has a single hole at column 5; the T drops in pointing down, its
    // bar resting on the sides and its stem filling the hole: a T-spin single.
    const slot = boardFrom([
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      '....#.....',
      '..........',
      '#####.####',
    ]);
    const options = engine.placements(slot, 'T');
    assert.ok(options.length > 0);
    // The slot is a real T-spin single: the bar covers the gap and the stem
    // drops into the hole, with the sides blocked.
    const spins = options.filter((o) => o.spin);
    assert.ok(spins.length > 0, `expected a spin placement, got ${JSON.stringify(options.slice(0, 3))}`);
  });

  it('is fast enough to run every frame', () => {
    const started = performance.now();
    for (let i = 0; i < 40; i += 1) engine.placements(stacked, 'T');
    const perCall = (performance.now() - started) / 40;
    assert.ok(perCall < 12, `placements() took ${perCall.toFixed(2)}ms per call`);
  });
});
