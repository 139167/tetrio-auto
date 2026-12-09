/**
 * Colour palette used to classify board cells from screenshots.
 *
 * TETR.IO (and most web clients, including the bundled mock client) draw blocks
 * as solid fills of a per-piece colour on a dark playfield. Cells are classified
 * by solving  observed = alpha * colour + (1 - alpha) * background  for every
 * palette entry and keeping the entry with the smallest residual. The recovered
 * alpha is what lets us tell a settled block (alpha ~= 1) from a ghost piece
 * (alpha ~= 0.25) and from an empty cell (alpha ~= 0).
 */

/** Piece id -> RGB. Kept close to the default TETR.IO skin. */
export const DEFAULT_COLORS = Object.freeze({
  1: [0, 240, 240], // I  cyan
  2: [0, 0, 240], // J  blue
  3: [240, 160, 0], // L  orange
  4: [240, 240, 0], // O  yellow
  5: [0, 240, 0], // S  green
  6: [160, 0, 240], // T  purple
  7: [240, 0, 0], // Z  red
  8: [128, 128, 128], // garbage / grey blocks
});

export const DEFAULT_BACKGROUND = Object.freeze([16, 16, 24]);

/**
 * Merge user overrides from config into the default palette.
 * @param {Record<string, number[]>} [overrides]
 * @param {number[]} [background]
 */
export function buildPalette(overrides, background) {
  const colors = {};
  for (const [id, rgb] of Object.entries(DEFAULT_COLORS)) colors[id] = rgb;
  for (const [id, rgb] of Object.entries(overrides || {})) {
    if (Array.isArray(rgb) && rgb.length === 3) colors[id] = rgb.map(Number);
  }
  return {
    colors,
    background: Array.isArray(background) && background.length === 3
      ? background.map(Number)
      : DEFAULT_BACKGROUND.slice(),
  };
}
