/**
 * Board reader: turns a screenshot of a playfield into a 10x20 grid of piece ids.
 *
 * The reader is renderer agnostic: it only needs the bounding box of the
 * playfield inside the screenshot and the block colours. It returns the settled
 * blocks ("solid") and the translucent silhouette ("ghost") separately, because
 * the ghost is exactly how the bot learns which piece is falling and where it
 * would land.
 */
import { PNG } from 'pngjs';

/**
 * @typedef {object} RasterImage
 * @property {number} width
 * @property {number} height
 * @property {Uint8Array} data RGBA, 4 bytes per pixel
 */

/**
 * @param {Buffer} buffer PNG bytes
 * @returns {RasterImage}
 */
export function decodePng(buffer) {
  const png = PNG.sync.read(buffer);
  return { width: png.width, height: png.height, data: png.data };
}

/**
 * Classify a single RGB sample against the palette.
 *
 * @param {number[]} rgb
 * @param {Record<string, number[]>} colors
 * @param {number[]} background
 * @param {{solidMin?: number, ghostMin?: number, maxResidual?: number}} [thresholds]
 * @returns {{kind: 'empty'|'ghost'|'solid', id: number, alpha: number, residual: number}}
 */
export function classify(rgb, colors, background, thresholds = {}) {
  const solidMin = thresholds.solidMin ?? 0.7;
  const ghostMin = thresholds.ghostMin ?? 0.18;
  const maxResidual = thresholds.maxResidual ?? 44;

  let best = { kind: 'empty', id: 0, alpha: 0, residual: Infinity };

  for (const [id, color] of Object.entries(colors)) {
    let num = 0;
    let den = 0;
    for (let i = 0; i < 3; i += 1) {
      const d = color[i] - background[i];
      num += (rgb[i] - background[i]) * d;
      den += d * d;
    }
    let alpha = den > 0 ? num / den : 0;
    if (alpha < 0) alpha = 0;
    if (alpha > 1) alpha = 1;

    let sq = 0;
    for (let i = 0; i < 3; i += 1) {
      const predicted = background[i] + alpha * (color[i] - background[i]);
      sq += (rgb[i] - predicted) ** 2;
    }
    const residual = Math.sqrt(sq / 3);

    // Prefer the smallest residual, break ties towards a stronger alpha (the
    // block colour, not its faint blend with the background).
    if (
      residual < best.residual - 1e-6 ||
      (Math.abs(residual - best.residual) <= 1e-6 && alpha > best.alpha)
    ) {
      const kind = residual > maxResidual
        ? 'empty'
        : alpha >= solidMin
          ? 'solid'
          : alpha >= ghostMin
            ? 'ghost'
            : 'empty';
      best = { kind, id: kind === 'empty' ? 0 : Number(id), alpha, residual };
    }
  }

  if (best.kind !== 'empty' && best.residual > maxResidual) {
    return { kind: 'empty', id: 0, alpha: 0, residual: best.residual };
  }
  return best;
}

/** Average colour of a square patch centred on (cx, cy). */
function patchColor(image, cx, cy, radius) {
  const x0 = Math.max(0, Math.round(cx - radius));
  const y0 = Math.max(0, Math.round(cy - radius));
  const x1 = Math.min(image.width - 1, Math.round(cx + radius));
  const y1 = Math.min(image.height - 1, Math.round(cy + radius));
  const sum = [0, 0, 0];
  let n = 0;
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const i = (y * image.width + x) * 4;
      sum[0] += image.data[i];
      sum[1] += image.data[i + 1];
      sum[2] += image.data[i + 2];
      n += 1;
    }
  }
  return n ? [sum[0] / n, sum[1] / n, sum[2] / n] : [0, 0, 0];
}

/**
 * Read a playfield out of a screenshot.
 *
 * @param {object} options
 * @param {RasterImage} options.image
 * @param {{x: number, y: number, width: number, height: number}} options.rect playfield box in image pixels
 * @param {number} [options.cols]
 * @param {number} [options.rows]
 * @param {{colors: Record<string, number[]>, background: number[]}} options.palette
 * @param {{solidMin?: number, ghostMin?: number, maxResidual?: number, sampleRatio?: number}} [options.thresholds]
 * @returns {{
 *   cols: number, rows: number,
 *   solid: Uint8Array, ghost: Uint8Array,
 *   alpha: Float32Array,
 *   counts: {solid: number, ghost: number}
 * }}
 */
export function readBoard({
  image,
  rect,
  cols = 10,
  rows = 20,
  palette,
  thresholds = {},
}) {
  const cellW = rect.width / cols;
  const cellH = rect.height / rows;
  const radius = Math.max(1, Math.floor(Math.min(cellW, cellH) * (thresholds.sampleRatio ?? 0.16)));

  const solid = new Uint8Array(cols * rows);
  const ghost = new Uint8Array(cols * rows);
  const alpha = new Float32Array(cols * rows);
  let solidCount = 0;
  let ghostCount = 0;

  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      const cx = rect.x + (col + 0.5) * cellW;
      const cy = rect.y + (row + 0.5) * cellH;
      const rgb = patchColor(image, cx, cy, radius);
      const result = classify(rgb, palette.colors, palette.background, thresholds);
      const idx = row * cols + col;
      alpha[idx] = result.alpha;
      if (result.kind === 'solid') {
        solid[idx] = result.id;
        solidCount += 1;
      } else if (result.kind === 'ghost') {
        ghost[idx] = result.id;
        ghostCount += 1;
      }
    }
  }

  return { cols, rows, solid, ghost, alpha, counts: { solid: solidCount, ghost: ghostCount } };
}

/**
 * Convert a grid to a list of [x, y] cells, optionally filtered by id.
 * @param {Uint8Array} grid
 * @param {number} cols
 * @param {number} rows
 * @param {number} [onlyId]
 */
export function cellsOf(grid, cols, rows, onlyId) {
  const out = [];
  for (let y = 0; y < rows; y += 1) {
    for (let x = 0; x < cols; x += 1) {
      const v = grid[y * cols + x];
      if (v && (onlyId === undefined || v === onlyId)) out.push([x, y]);
    }
  }
  return out;
}
