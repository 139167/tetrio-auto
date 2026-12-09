/**
 * Target adapter contract.
 *
 * A target teaches the bot how to drive one specific client:
 *
 *   attach(page, config)  -> { rect }          playfield box in CSS pixels
 *   start(page, config)   -> void              get from the menu into a game
 *   state(page, ctx, cfg) -> 'playing' | 'gameover' | 'menu' | 'unknown'
 *   restart(page, cfg)    -> void              start the next game
 *   holdPiece(page)       -> string | null     optional, enables the hold AI
 */
import { mockTarget } from './mock.js';
import { tetrioTarget } from './tetrio.js';

export { mockTarget, tetrioTarget };

export function getTarget(name) {
  switch ((name || 'mock').toLowerCase()) {
    case 'mock':
      return mockTarget;
    case 'tetrio':
    case 'tetr.io':
      return tetrioTarget;
    default:
      throw new Error(`unknown target "${name}" (expected "mock" or "tetrio")`);
  }
}
