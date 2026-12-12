#!/usr/bin/env node
/**
 * Headless placement simulator.
 *
 * Loads the engine straight out of the userscript (it is one self-contained file)
 * and plays a full 7-bag game with no browser, no vision, no input latency. This
 * is the honest way to judge the *strategy*: if the bot tops out here, it is the
 * evaluator's fault, not the harness's.
 *
 *   node scripts/simulate.js [pieces] [seed]
 */
import fs from 'node:fs';
import vm from 'node:vm';

const PIECES = Number(process.argv[2] || 2000);
let seed = Number(process.argv[3] || 12345);

function random() {
  // mulberry32
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function loadEngine() {
  const code = fs.readFileSync('userscript/tetris-solo-bot.user.js', 'utf8');
  const el = () => ({
    style: {},
    classList: { toggle() {}, add() {}, remove() {} },
    addEventListener() {},
    removeEventListener() {},
    appendChild() {},
    remove() {},
    querySelector: () => el(),
    querySelectorAll: () => [],
    textContent: '',
    innerHTML: '',
    id: '',
  });
  const storage = new Map();
  const sandbox = {
    document: {
      readyState: 'complete',
      head: { appendChild() {} },
      body: el(),
      createElement: () => el(),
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
    KeyboardEvent: class {},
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
  return sandbox.__tetrisSoloBot.engine;
}

const engine = loadEngine();
const NAMES = ['I', 'J', 'L', 'O', 'S', 'T', 'Z'];

function bag() {
  const b = NAMES.slice();
  for (let i = b.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [b[i], b[j]] = [b[j], b[i]];
  }
  return b;
}

function metrics(board) {
  let height = 0;
  let holes = 0;
  for (let x = 0; x < 10; x += 1) {
    let seen = false;
    for (let y = 0; y < 20; y += 1) {
      if (board[y * 10 + x]) {
        if (!seen) height = Math.max(height, 20 - y);
        seen = true;
      } else if (seen) holes += 1;
    }
  }
  return { height, holes };
}

let board = engine.emptyBoard();
let queue = [];
let pieces = 0;
let lines = 0;
let spins = 0;
let topouts = 0;
let maxHeight = 0;
let maxHoles = 0;
let worst = null;
let hold = null;
const started = Date.now();

while (pieces < PIECES) {
  while (queue.length < 8) queue.push(...bag());
  const name = queue.shift();

  // 1-ply, with a hold option like the userscript
  let best = engine.placements(board, name)[0];
  let useHold = false;
  if (hold && hold !== name) {
    const alt = engine.placements(board, hold)[0];
    if (alt && best && alt.score > best.score + 12) {
      best = alt;
      useHold = true;
    }
  }

  if (!best) {
    topouts += 1;
    board = engine.emptyBoard();
    hold = null;
    queue = [];
    continue;
  }

  const moved = useHold ? hold : name;
  if (useHold) hold = name;
  else hold = null;

  const id = NAMES.indexOf(moved) + 1;
  const cells = engine.cellsFor(moved, best.rot);
  const result = engine.place(board, cells, best.col, best.row, id);
  board = result.board;
  lines += result.cleared;
  if (best.spin) spins += 1;
  pieces += 1;

  const m = metrics(board);
  if (m.height > maxHeight) {
    maxHeight = m.height;
    worst = { pieces, height: m.height, holes: m.holes };
  }
  maxHoles = Math.max(maxHoles, m.holes);
}

const seconds = (Date.now() - started) / 1000;
const final = metrics(board);
console.log(
  JSON.stringify(
    {
      pieces,
      lines,
      linesPerPiece: +(lines / pieces).toFixed(3),
      spins,
      topouts,
      maxHeight,
      maxHoles,
      finalHeight: final.height,
      finalHoles: final.holes,
      worst,
      ms: Math.round(seconds * 1000),
    },
    null,
    1,
  ),
);
