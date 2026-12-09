/**
 * Placement search: a small, deterministic "how would a decent human play" AI.
 *
 * For every rotation and every column it drops the piece, clears the lines and
 * scores the resulting board with a Dellacherie-style evaluation (landing
 * height, line clears, row/column transitions, holes, wells). The best scoring
 * placement wins; ties are broken by the smallest horizontal travel so the
 * reported move plan stays short.
 */
import { COLS, ROWS, cellsFor, representativeRot, width } from './pieces.js';

export const DEFAULT_WEIGHTS = Object.freeze({
  landingHeight: -4.500158825082766,
  linesCleared: 7.0,
  rowTransitions: -3.2178882868487753,
  colTransitions: -9.348695305445199,
  holes: -7.899265427351652,
  wellSums: -3.3855972247263626,
});

export function emptyBoard(cols = COLS, rows = ROWS) {
  return new Uint8Array(cols * rows);
}

export function cloneBoard(board) {
  return Uint8Array.from(board);
}

/**
 * @param {Uint8Array} board
 * @param {Array<[number, number]>} cells normalised piece cells
 * @param {number} x leftmost column
 * @param {number} y top row
 */
export function collides(board, cols, rows, cells, x, y) {
  for (const [cx, cy] of cells) {
    const px = x + cx;
    const py = y + cy;
    if (px < 0 || px >= cols) return true;
    if (py >= rows) return true;
    if (py >= 0 && board[py * cols + px]) return true;
  }
  return false;
}

/** Highest row the piece can occupy when dropped in column `x`, or -1. */
export function dropY(board, cols, rows, cells, x) {
  if (collides(board, cols, rows, cells, x, 0)) {
    // Spawn is blocked; allow it only if it can at least sit on the stack.
    for (let y = 0; y < rows; y += 1) {
      if (collides(board, cols, rows, cells, x, y)) return y - 1;
    }
    return -1;
  }
  let y = 0;
  while (!collides(board, cols, rows, cells, x, y + 1)) y += 1;
  return y;
}

/** Place the piece and clear lines. Returns the new board and the rows cleared. */
export function place(board, cols, rows, cells, x, y, id) {
  const next = cloneBoard(board);
  for (const [cx, cy] of cells) {
    const py = y + cy;
    const px = x + cx;
    if (py >= 0 && py < rows) next[py * cols + px] = id;
  }
  let cleared = 0;
  for (let row = rows - 1; row >= 0; row -= 1) {
    let full = true;
    for (let col = 0; col < cols; col += 1) {
      if (!next[row * cols + col]) {
        full = false;
        break;
      }
    }
    if (full) {
      cleared += 1;
      for (let r = row; r > 0; r -= 1) {
        next.copyWithin(r * cols, (r - 1) * cols, r * cols);
      }
      next.fill(0, 0, cols);
      row += 1;
    }
  }
  return { board: next, cleared };
}

export function evaluate(board, cols, rows, weights = DEFAULT_WEIGHTS, cleared = 0, landingRow = 0) {
  let holes = 0;
  let rowTransitions = 0;
  let colTransitions = 0;
  let wellSums = 0;
  let aggregateHeight = 0;

  const cell = (x, y) => (y < 0 || y >= rows || x < 0 || x >= cols ? 0 : board[y * cols + x] ? 1 : 0);

  for (let y = 0; y < rows; y += 1) {
    // Row transitions: filled<->empty changes, both borders count as filled.
    let prev = 1;
    for (let x = 0; x < cols; x += 1) {
      const cur = cell(x, y);
      if (cur !== prev) rowTransitions += 1;
      prev = cur;
    }
    if (prev !== 1) rowTransitions += 1;
  }

  for (let x = 0; x < cols; x += 1) {
    // Column transitions: top border counts as empty, bottom as filled.
    let prev = 0;
    let seenBlock = false;
    for (let y = 0; y < rows; y += 1) {
      const cur = cell(x, y);
      if (cur !== prev) colTransitions += 1;
      if (cur) seenBlock = true;
      else if (seenBlock) holes += 1;
      prev = cur;
    }
    if (prev !== 1) colTransitions += 1;

    let colHeight = 0;
    for (let y = 0; y < rows; y += 1) {
      if (cell(x, y)) {
        colHeight = rows - y;
        break;
      }
    }
    aggregateHeight += colHeight;
  }

  // Wells: consecutive empty cells that are covered on both sides.
  for (let x = 0; x < cols; x += 1) {
    let depth = 0;
    for (let y = 0; y < rows; y += 1) {
      const empty = !cell(x, y);
      const leftFilled = x === 0 ? true : !!cell(x - 1, y);
      const rightFilled = x === cols - 1 ? true : !!cell(x + 1, y);
      if (empty && leftFilled && rightFilled) {
        depth += 1;
        wellSums += depth;
      } else {
        depth = 0;
      }
    }
  }

  const score =
    weights.landingHeight * landingRow +
    weights.linesCleared * cleared +
    weights.rowTransitions * rowTransitions +
    weights.colTransitions * colTransitions +
    weights.holes * holes +
    weights.wellSums * wellSums;

  return { score, holes, rowTransitions, colTransitions, wellSums, aggregateHeight, cleared };
}

/**
 * Score every legal placement of `pieceName` on `board`.
 *
 * @returns {Array<{rot: number, col: number, row: number, cleared: number, score: number, board: Uint8Array}>}
 */
export function placements(board, pieceName, cols = COLS, rows = ROWS, weights = DEFAULT_WEIGHTS, id = 1) {
  const out = [];
  const seen = new Set();
  for (let rot = 0; rot < 4; rot += 1) {
    const cells = cellsFor(pieceName, rot);
    const w = width(cells);
    if (w > cols) continue;
    for (let col = 0; col <= cols - w; col += 1) {
      const y = dropY(board, cols, rows, cells, col);
      if (y < 0) continue;
      const result = place(board, cols, rows, cells, col, y, id);
      const shapeKey = cells.map(([cx, cy]) => `${cx},${cy}`).join(';');
      const sig = `${shapeKey}|${col}|${y}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      const evald = evaluate(result.board, cols, rows, weights, result.cleared, rows - y);
      out.push({
        rot: representativeRot(pieceName, rot),
        col,
        row: y,
        cleared: result.cleared,
        score: evald.score,
        board: result.board,
        metrics: evald,
      });
    }
  }
  out.sort((a, b) => b.score - a.score || a.col - b.col || a.rot - b.rot);
  return out;
}

/**
 * Choose what to do with the current piece: a target rotation/column, or hold.
 *
 * @param {Uint8Array} board
 * @param {string} currentName
 * @param {string|null} holdName piece currently in the hold slot (null = empty)
 * @param {{weights?: object, useHold?: boolean, holdMargin?: number, cols?: number, rows?: number}} [opts]
 * @returns {{useHold: boolean, name: string, rot: number, col: number, score: number, cleared: number} | null}
 */
export function chooseAction(board, currentName, holdName, opts = {}) {
  const cols = opts.cols ?? COLS;
  const rows = opts.rows ?? ROWS;
  const weights = opts.weights ?? DEFAULT_WEIGHTS;
  const useHold = opts.useHold !== false;
  const holdMargin = opts.holdMargin ?? 12;

  const current = placements(board, currentName, cols, rows, weights)[0];
  if (!current) return null;

  if (useHold && holdName && holdName !== currentName) {
    const held = placements(board, holdName, cols, rows, weights)[0];
    if (held && held.score > current.score + holdMargin) {
      return {
        useHold: true,
        name: holdName,
        rot: held.rot,
        col: held.col,
        score: held.score,
        cleared: held.cleared,
      };
    }
  }

  return {
    useHold: false,
    name: currentName,
    rot: current.rot,
    col: current.col,
    score: current.score,
    cleared: current.cleared,
  };
}
