#!/usr/bin/env node
/**
 * Small graphical demo, run by node:
 *
 *   node demo/server.js            # opens http://127.0.0.1:7801
 *   PORT=8080 node demo/server.js
 *
 * No dependencies: a tiny static server, the engine module, and one page. The
 * engine is demo/engine.js, which scripts/build-demo.mjs lifts out of the
 * userscript — the demo runs the same planner that ships in Tampermonkey.
 */
import http from 'node:http';
import fs from 'node:fs';
import { exec } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const engine = fs.readFileSync(path.join(here, 'engine.js'), 'utf8');
const page = fs.readFileSync(path.join(here, 'page.html'), 'utf8');

const PORT = Number(process.env.PORT || 7801);

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/engine.js') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
    res.end(engine);
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(page);
});

server.listen(PORT, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${PORT}`;
  console.log(`demo running at ${url}  (ctrl-c to stop)`);
  if (process.env.DEMO_NO_OPEN) return;
  const open = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start ""' : 'xdg-open';
  exec(`${open} ${url}`, () => {});
});
