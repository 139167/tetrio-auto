/**
 * The play loop: read -> decide -> act, forever.
 *
 * Each tick takes exactly one screenshot, analyses it, and performs at most one
 * "action group" (hold / rotate / move / hard drop). Because the next tick
 * re-reads the board, a dropped frame, a wall kick or a piece that locked early
 * can never desynchronise the bot: it simply replans from what is on screen.
 */
import { chooseAction } from './ai.js';
import { grab } from './capture.js';
import { Input, rotationDelta, sleep } from './controller.js';
import { buildPalette } from './palette.js';
import { analyse } from './state.js';
import { readBoard } from './vision.js';

function signature(grid) {
  let h = 2166136261;
  for (let i = 0; i < grid.length; i += 1) {
    h ^= grid[i];
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * @param {object} p
 * @param {import('playwright-core').Page} p.page
 * @param {object} p.target target adapter ({attach, start, state, restart, holdPiece?})
 * @param {object} p.config
 * @param {{info: Function, debug: Function, warn: Function, error: Function}} p.log
 * @param {AbortSignal} [p.signal]
 */
export async function runBot({ page, target, config, log, signal }) {
  const cols = config.board.cols;
  const rows = config.board.rows;
  const loop = config.loop;
  const palette = buildPalette(config.board.palette, config.board.background);
  const thresholds = config.board.thresholds || {};
  const input = new Input(page, config.input);
  const aiOptions = {
    useHold: config.ai.useHold !== false,
    holdMargin: config.ai.holdMargin,
    cols,
    rows,
  };
  if (config.ai.weights && Object.keys(config.ai.weights).length) {
    aiOptions.weights = { ...config.ai.weights };
  }
  const moveMode = config.input.mode || 'tap';

  const ctx = await target.attach(page, config);
  const rect = ctx.rect;
  log.info(`playfield ${Math.round(rect.width)}x${Math.round(rect.height)}px`);

  const readFrame = async () => {
    const frame = await grab(page, rect);
    return readBoard({
      image: frame.image,
      rect: frame.rect,
      cols,
      rows,
      palette,
      thresholds,
    });
  };

  const stats = {
    games: 0,
    pieces: 0,
    lines: 0,
    holds: 0,
    hardDrops: 0,
    errors: 0,
    startedAt: Date.now(),
    perGame: [],
  };

  let gamePieces = 0;
  let gameLines = 0;
  let gameStart = Date.now();
  let seenPieceThisGame = false;
  let noPieceSince = Date.now();
  let lastRestartAt = 0;
  let failedRestarts = 0;

  await target.start(page, config);
  noPieceSince = Date.now();

  const stopRequested = () => signal?.aborted === true;
  const maxGames = loop.maxGames || 0;
  const maxMinutes = loop.maxMinutes || 0;

  while (!stopRequested()) {
    if (maxGames && stats.games >= maxGames) {
      log.info(`reached maxGames (${maxGames})`);
      break;
    }
    if (maxMinutes && Date.now() - stats.startedAt >= maxMinutes * 60_000) {
      log.info(`reached maxMinutes (${maxMinutes})`);
      break;
    }

    let state = 'unknown';
    try {
      state = await target.state(page, ctx, config);
    } catch (err) {
      log.debug(`state probe failed: ${err.message}`);
    }

    let board;
    try {
      board = await readFrame();
    } catch (err) {
      stats.errors += 1;
      log.warn(`frame read failed (${stats.errors}): ${err.message}`);
      if (stats.errors > 20) throw new Error(`too many frame read failures: ${err.message}`);
      await sleep(loop.pollMs * 4);
      continue;
    }

    const analysis = analyse({ solid: board.solid, ghost: board.ghost, cols, rows });
    const piece = analysis.piece;
    const now = Date.now();

    if (piece) {
      seenPieceThisGame = true;
      failedRestarts = 0;
      noPieceSince = now;

      let holdName = null;
      if (typeof target.holdPiece === 'function') {
        try {
          holdName = await target.holdPiece(page, ctx, config);
        } catch {
          holdName = null;
        }
      }

      const action = chooseAction(analysis.settled, piece.name, holdName, aiOptions);
      if (!action) {
        log.debug(`no placement for ${piece.name} (board topped out?)`);
        await sleep(loop.pollMs);
        continue;
      }

      log.debug(
        `piece ${piece.name} rot${piece.rot} col${piece.col} -> rot${action.rot} col${action.col} (hold ${holdName || '-'})`,
      );

      if (action.useHold) {
        log.debug(`hold ${piece.name}, play ${action.name}`);
        const before = { name: piece.name, rot: piece.rot, col: piece.col };
        await input.holdPiece();
        stats.holds += 1;
        await waitForPiece(readFrame, before, loop.actionSettleMs, cols, rows);
        continue;
      }

      if (piece.rot !== action.rot) {
        const delta = rotationDelta(piece.rot, action.rot);
        log.debug(`rotate ${delta.dir} x${delta.steps}`);
        await input.rotate(delta.dir, delta.steps);
        await waitForPiece(readFrame, { name: piece.name, rot: piece.rot, col: piece.col }, loop.actionSettleMs, cols, rows);
        continue;
      }

      if (piece.col !== action.col) {
        let dx = action.col - piece.col;
        if (Math.abs(dx) > loop.maxMovesPerTick) dx = Math.sign(dx) * loop.maxMovesPerTick;
        log.debug(`move ${dx}`);
        await input.move(dx, { mode: moveMode });
        await waitForPiece(readFrame, { name: piece.name, rot: piece.rot, col: piece.col }, loop.actionSettleMs, cols, rows);
        continue;
      }

      const beforeSig = signature(board.solid);
      const beforeBlocks = analysis.counts.solid;
      await input.hardDrop();
      stats.hardDrops += 1;
      stats.pieces += 1;
      gamePieces += 1;

      const after = await waitForBoardChange(readFrame, beforeSig, loop.lockTimeoutMs);
      if (after) {
        const cleared = Math.max(0, Math.round((beforeBlocks + 4 - after.counts.solid) / 10));
        if (cleared > 0) {
          stats.lines += cleared;
          gameLines += cleared;
          log.debug(`cleared ${cleared}`);
        }
      }
      await sleep(loop.afterActionMs);
      continue;
    }

    // No piece on screen: either between two pieces, or the game is over.
    if (!noPieceSince) noPieceSince = now;
    const waitingFor = now - noPieceSince;
    // Only trust the pixel heuristic inside a game we have actually played:
    // menus are full of coloured boxes and would look like a topped-out stack.
    const looksOver =
      state === 'gameover' ||
      (seenPieceThisGame && waitingFor > loop.gameOverDetectMs && analysis.counts.solid > loop.gameOverMinBlocks);

    if (looksOver && now - lastRestartAt > loop.restartCooldownMs) {
      const ended = seenPieceThisGame;
      if (ended) {
        stats.games += 1;
        stats.perGame.push({
          game: stats.games,
          pieces: gamePieces,
          lines: gameLines,
          durationMs: now - gameStart,
        });
        log.info(
          `game ${stats.games} over: ${gamePieces} pieces, ${gameLines} lines, ` +
            `${((now - gameStart) / 1000).toFixed(1)}s`,
        );
      } else {
        failedRestarts += 1;
        if (failedRestarts > loop.maxRestartAttempts) {
          throw new Error(
            'could not get back into a game after several restart attempts. ' +
              'Check the restart settings for this target (see `node src/index.js probe`).',
          );
        }
      }

      lastRestartAt = now;
      gamePieces = 0;
      gameLines = 0;
      gameStart = now;
      seenPieceThisGame = false;
      noPieceSince = now;
      log.debug('restarting');
      try {
        await target.restart(page, config);
      } catch (err) {
        log.warn(`restart failed: ${err.message}`);
      }
      await sleep(loop.restartDelayMs);
      continue;
    }

    if (loop.idleTimeoutMs > 0 && waitingFor > loop.idleTimeoutMs) {
      log.info(`idle for ${(waitingFor / 1000).toFixed(1)}s, stopping`);
      break;
    }

    await sleep(loop.pollMs);
  }

  return { ...stats, stoppedAt: Date.now() };
}

/**
 * Wait until an action shows up on screen.
 *
 * Screenshots lag the renderer by a frame or two; without this, a bot that
 * rotates as fast as it can screenshot can spin a piece forever because every
 * frame it sees is the one from before its own input.
 */
async function waitForPiece(readFrame, before, timeoutMs, cols, rows, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(intervalMs);
    try {
      const board = await readFrame();
      const next = analyse({ solid: board.solid, ghost: board.ghost, cols, rows }).piece;
      if (!next) return null;
      if (next.name !== before.name || next.rot !== before.rot || next.col !== before.col) return next;
    } catch {
      // keep waiting
    }
  }
  return null;
}

async function waitForBoardChange(readFrame, beforeSig, timeoutMs, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(intervalMs);
    try {
      const board = await readFrame();
      if (signature(board.solid) !== beforeSig) return board;
    } catch {
      // keep waiting
    }
  }
  return null;
}

/** Human readable one-line summary of a finished run. */
export function summarise(stats) {
  const seconds = Math.max(0.001, (stats.stoppedAt - stats.startedAt) / 1000);
  return [
    `games=${stats.games}`,
    `pieces=${stats.pieces}`,
    `lines=${stats.lines}`,
    `ppm=${((stats.pieces / seconds) * 60).toFixed(1)}`,
    `time=${seconds.toFixed(1)}s`,
  ].join(' ');
}
