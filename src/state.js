/**
 * Frame analysis: from a raw read of the playfield to (a) the piece that is
 * currently falling and (b) the board of settled blocks the AI should plan on.
 *
 * A frame contains two independent signals:
 *  - the ghost piece (translucent, drawn where the piece would land)
 *  - the active piece and settled blocks (opaque)
 *
 * The ghost gives us piece type, rotation and column for free — it is a vertical
 * projection of the active piece. Knowing that, the active piece is found in the
 * opaque grid as the topmost exact shape match at that column, and then removed
 * so the AI evaluates only the settled stack.
 */
import { cellsFor, identify, pieceId } from './pieces.js';
import { cellsOf } from './vision.js';

/**
 * @param {Uint8Array} solid
 * @param {number} cols
 * @param {number} rows
 * @param {{name: string, rot: number, col: number}} piece
 * @returns {{y: number, cells: Array<[number, number]>}|null}
 */
export function findActivePiece(solid, cols, rows, piece) {
  const shape = cellsFor(piece.name, piece.rot);
  const id = pieceId(piece.name);
  for (let y = 0; y < rows; y += 1) {
    let ok = true;
    for (const [cx, cy] of shape) {
      const px = piece.col + cx;
      const py = y + cy;
      if (px < 0 || px >= cols || py >= rows || solid[py * cols + px] !== id) {
        ok = false;
        break;
      }
    }
    if (ok) {
      return { y, cells: shape.map(([cx, cy]) => [piece.col + cx, y + cy]) };
    }
  }
  return null;
}

/**
 * @param {Uint8Array} solid
 * @param {number} cols
 * @param {number} rows
 * @param {Array<[number, number]>|null} activeCells
 */
export function settledBoard(solid, cols, rows, activeCells) {
  if (!activeCells || activeCells.length === 0) return Uint8Array.from(solid);
  const out = Uint8Array.from(solid);
  for (const [x, y] of activeCells) {
    const idx = y * cols + x;
    if (idx >= 0 && idx < out.length) out[idx] = 0;
  }
  return out;
}

/**
 * Analyse one frame.
 *
 * @param {object} p
 * @param {Uint8Array} p.solid
 * @param {Uint8Array} p.ghost
 * @param {number} p.cols
 * @param {number} p.rows
 * @returns {{
 *   piece: {name: string, rot: number, col: number}|null,
 *   active: {y: number, cells: Array<[number, number]>}|null,
 *   settled: Uint8Array,
 *   counts: {solid: number, ghost: number}
 * }}
 */
export function analyse({ solid, ghost, cols, rows }) {
  const ghostCells = cellsOf(ghost, cols, rows);
  const piece = identify(ghostCells);
  const active = piece ? findActivePiece(solid, cols, rows, piece) : null;
  const settled = settledBoard(solid, cols, rows, active ? active.cells : null);

  return {
    piece,
    active,
    settled,
    counts: {
      solid: solid.reduce((n, v) => (v ? n + 1 : n), 0),
      ghost: ghostCells.length,
    },
  };
}
