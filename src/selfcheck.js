/**
 * Browser-free verification: renders a synthetic playfield, reads it back with
 * the real vision pipeline and plans a move with the real AI.
 *
 * This is the fast feedback loop: if `selfcheck` passes, the pixels-to-plan half
 * of the bot is healthy and only the browser layer can still be wrong.
 */
import { PNG } from 'pngjs';
import { chooseAction, emptyBoard, placements } from './ai.js';
import { buildPalette } from './palette.js';
import { COLS, ROWS, cellsFor, identify, pieceId } from './pieces.js';
import { analyse } from './state.js';
import { decodePng, readBoard } from './vision.js';

export const CELL = 30;
export const BACKGROUND = [16, 16, 24];

function fillCell(png, x, y, [r, g, b], alpha = 1) {
  const ox = x * CELL;
  const oy = y * CELL;
  for (let py = 0; py < CELL; py += 1) {
    for (let px = 0; px < CELL; px += 1) {
      const i = ((oy + py) * png.width + (ox + px)) * 4;
      const bevel = px < 3 || py < 3 ? 0.16 : px >= CELL - 3 || py >= CELL - 3 ? -0.22 : 0;
      const channels = [r, g, b];
      for (let c = 0; c < 3; c += 1) {
        const lit = channels[c] * (1 + bevel);
        png.data[i + c] = Math.round(Math.min(255, Math.max(0, lit * alpha + BACKGROUND[c] * (1 - alpha))));
      }
      png.data[i + 3] = 255;
    }
  }
}

/**
 * Render a playfield PNG.
 * @param {{solid?: Array<[number, number, number]>, ghost?: Array<[number, number, number]>}} frame
 * @returns {Buffer} PNG bytes
 */
export function renderFrame({ solid = [], ghost = [] }) {
  const png = new PNG({ width: COLS * CELL, height: ROWS * CELL });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = BACKGROUND[0];
    png.data[i + 1] = BACKGROUND[1];
    png.data[i + 2] = BACKGROUND[2];
    png.data[i + 3] = 255;
  }
  const palette = buildPalette();
  for (const [x, y, id] of solid) {
    if (y >= 0 && y < ROWS) fillCell(png, x, y, palette.colors[id] || [128, 128, 128], 1);
  }
  for (const [x, y, id] of ghost) {
    if (y >= 0 && y < ROWS) fillCell(png, x, y, palette.colors[id] || [128, 128, 128], 0.25);
  }
  return PNG.sync.write(png);
}

export function readFrameImage(png) {
  const image = decodePng(png);
  return readBoard({
    image,
    rect: { x: 0, y: 0, width: image.width, height: image.height },
    cols: COLS,
    rows: ROWS,
    palette: buildPalette(),
  });
}

function expectedGrid(cells) {
  const grid = new Uint8Array(COLS * ROWS);
  for (const [x, y, id] of cells) grid[y * COLS + x] = id;
  return grid;
}

export function diffGrids(actual, expected) {
  const problems = [];
  for (let y = 0; y < ROWS; y += 1) {
    for (let x = 0; x < COLS; x += 1) {
      const idx = y * COLS + x;
      if (actual[idx] !== expected[idx]) {
        problems.push({ x, y, expected: expected[idx], got: actual[idx] });
      }
    }
  }
  return problems;
}

/** A jagged stack with a covered hole — awkward enough to be a real test. */
export function sampleStack() {
  const cells = [];
  const heights = [4, 6, 3, 7, 5, 2, 6, 4, 8, 3];
  for (let x = 0; x < COLS; x += 1) {
    for (let y = ROWS - heights[x]; y < ROWS; y += 1) {
      cells.push([x, y, pieceId('G')]);
    }
  }
  return cells.filter(([x, y]) => !(x === 5 && y === ROWS - 2));
}

export async function runSelfcheck() {
  const report = { ok: true, vision: {}, analysis: {}, ai: {} };

  // --- 1. vision: settled blocks + ghost -------------------------------------
  const solidCells = [
    [0, 19, pieceId('I')],
    [1, 19, pieceId('I')],
    [2, 19, pieceId('J')],
    [2, 18, pieceId('L')],
    [4, 19, pieceId('O')],
    [5, 19, pieceId('O')],
    [9, 19, pieceId('G')],
  ];

  const piece = { name: 'T', rot: 1, col: 6 };
  const shape = cellsFor(piece.name, piece.rot);
  const maxCy = Math.max(...shape.map(([, cy]) => cy));
  const ghostRow = ROWS - 1 - maxCy;
  const ghostCells = shape.map(([cx, cy]) => [piece.col + cx, ghostRow + cy, pieceId(piece.name)]);

  const board = readFrameImage(renderFrame({ solid: solidCells, ghost: ghostCells }));
  const solidProblems = diffGrids(board.solid, expectedGrid(solidCells));
  const ghostProblems = diffGrids(board.ghost, expectedGrid(ghostCells));

  report.vision = {
    solidMismatches: solidProblems.length,
    ghostMismatches: ghostProblems.length,
    examples: [...solidProblems, ...ghostProblems].slice(0, 6),
  };
  if (solidProblems.length || ghostProblems.length) report.ok = false;

  // --- 2. analysis: identify the piece and strip it from the settled board ---
  const identified = identify(ghostCells.map(([x, y]) => [x, y]));
  const activeRow = 14;
  const activeCells = shape.map(([cx, cy]) => [piece.col + cx, activeRow + cy]);
  const solidWithActive = Uint8Array.from(board.solid);
  for (const [x, y] of activeCells) solidWithActive[y * COLS + x] = pieceId(piece.name);

  const analysis = analyse({ solid: solidWithActive, ghost: board.ghost, cols: COLS, rows: ROWS });
  report.analysis = {
    piece: identified,
    expected: piece,
    activeRow,
    settledCells: analysis.settled.reduce((n, v) => (v ? n + 1 : n), 0),
    expectedSettledCells: solidCells.length,
  };
  if (!identified || identified.name !== 'T' || identified.rot !== 1 || identified.col !== 6) report.ok = false;
  if (report.analysis.settledCells !== solidCells.length) report.ok = false;

  // --- 3. AI: it must pick a legal, reachable placement ----------------------
  const stack = emptyBoard();
  for (const [x, y, id] of sampleStack()) stack[y * COLS + x] = id;

  const options = placements(stack, 'S');
  const choice = chooseAction(stack, 'S', null);
  report.ai = {
    placements: options.length,
    best: choice && { rot: choice.rot, col: choice.col, score: Number(choice.score.toFixed(2)) },
    runnerUp:
      options[1] && { rot: options[1].rot, col: options[1].col, score: Number(options[1].score.toFixed(2)) },
  };
  if (!choice) report.ok = false;

  return report;
}
