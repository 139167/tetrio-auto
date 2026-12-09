/**
 * Tiny level-aware logger. Never throws, always flushes synchronously enough for
 * a CLI that is being watched by a human.
 */
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

export function createLogger({ level = 'info', prefix = 'tetrio-auto' } = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;

  const emit = (name, stream, args) => {
    if (LEVELS[name] < threshold) return;
    const stamp = new Date().toISOString().slice(11, 23);
    const head = `${stamp} ${name.toUpperCase().padEnd(5)}`;
    stream(`${head} ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`);
  };

  return {
    level,
    debug: (...a) => emit('debug', console.log, a),
    info: (...a) => emit('info', console.log, a),
    warn: (...a) => emit('warn', console.warn, a),
    error: (...a) => emit('error', console.error, a),
    prefix,
  };
}
