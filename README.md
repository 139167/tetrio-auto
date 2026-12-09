# tetrio-auto

A vision-driven browser bot that plays TETR.IO-style clients continuously: it
screenshots the playfield, reconstructs the 10×20 board from pixels, plans a
placement with a Dellacherie-style search, and drives the client with real
keyboard events over the Chrome DevTools Protocol. When a game ends it starts
the next one by itself.

![The bot playing the bundled mock client](docs/demo.png)

*Above: the bot mid-game on the bundled mock client — 17 pieces, 8 lines, the
active Z piece at the top and its ghost at the bottom.*

## What it does

```
screenshot ──► vision ──────────► state ─────────► AI ─────────► CDP keys
(canvas)       solid blocks       ghost piece      all rotations   rotate
               + ghost piece      → piece/rot/col  × all columns   move
                                  settled board    → best score    hard drop
                                        ▲                              │
                                        └──────── next tick ◄──────────┘
```

* **Vision** classifies every cell with an alpha‑decomposition model
  (`observed = α·colour + (1−α)·background`). That single equation separates
  settled blocks (α≈1), the translucent ghost (α≈0.25) and empty cells (α≈0),
  without a per-skin template.
* **State** reads piece type, rotation and column straight off the ghost, then
  finds the opaque active piece as the topmost exact shape match and strips it
  out, so the AI plans on the settled stack only.
* **AI** enumerates every rotation × column, drops the piece, clears lines and
  scores the result (landing height, lines, row/column transitions, holes,
  wells). Optional hold support, with a margin so it does not flip-flop.
* **Input** sends real `keydown`/`keyup` pairs — `isTrusted` events that canvas
  clients accept. `tap` mode presses once per column; `das` mode holds and lets
  DAS/ARR do the work.
* **Loop** is stateless by design: every tick re-reads the screen, so a missed
  frame, a wall kick or an early lock can never desynchronise the bot, and game
  over → restart is just another tick.

## Userscript (Tampermonkey) — the in-browser bot

`userscript/tetrio-solo-bot.user.js` is the whole bot in one file. It runs inside
the page: no Node, no CDP, no screenshots.

![The userscript playing ZEN on the real client](docs/userscript-demo.png)

**Install**

1. Install [Tampermonkey] (or Violentmonkey) in your browser.
2. Tampermonkey → *Create a new script* → paste the contents of
   [`userscript/tetrio-solo-bot.user.js`](userscript/tetrio-solo-bot.user.js) → save.
3. Open <https://tetr.io/>, log in, enter a solo mode (**ZEN** is the most
   reliable), and start playing.
4. Click **apply visual settings** in the bot panel. It sets TETR.IO's own
   sliders to a machine-readable state: board opacity 1, grid 0, ghost 1.
   *Grid lines are as bright as the ghost outline, so they must be off.*
5. Click **calibrate playfield** (F3) and drag a box around the 10×20 playfield.
   The box is stored in `localStorage`, so you only do this once per window size.
6. Press **F2**. The panel shows the piece it is playing and the pieces/minute.

**Hotkeys** — `F2` start/stop, `F3` calibrate, `F4` reset statistics.

**How it works, in-page**

* The playfield is a WebGL canvas (`#pixi`). The page can re-obtain that exact
  context with `canvas.getContext('webgl2')` and read it with `gl.readPixels()` —
  but only inside a `requestAnimationFrame` callback, because the drawing buffer
  is cleared when the frame is composited.
* Cells are classified with `observed = a·pieceColour + (1−a)·background`:
  settled blocks are a≈1, empty cells a≈0.
* TETR.IO draws the ghost as a **hollow outline**, so its cell centres are dark
  and colour sampling cannot see it. The script counts bright pixels in each
  cell's ring instead, which yields exactly four ghost cells — and the *shape* of
  those cells identifies the piece and its column.
* Input is synthesised `KeyboardEvent`s. TETR.IO reads the legacy
  `event.keyCode`, which is `0` on synthetic events, so the script defines
  `keyCode`/`which` on the event before dispatching. (Plain synthetic events are
  silently ignored — that is why the naive approach appears to "do nothing".)
* **Hold.** The slot is not read from pixels (the preview is dim and sits on the
  background art, and the read was unreliable); it is *tracked*, because the bot
  owns every swap. The slot is seeded once per run, then the planner freely
  chooses between the current piece and the held one.
* **One read, one burst per piece.** The planner returns a target rotation and
  column; the executor replays the planner's own path (moves + kicks), then does
  the confirmation read and drops. Reading after every key press — the obvious
  implementation — costs a frame per action and is what made the first version
  feel laggy.
* **Placements are searched, not guessed.** The planner runs a breadth-first
  search over `(rotation, x, y)` using TETR.IO's kicks — plain SRS for JLSTZ and
  the symmetric SRS+ table for the I piece — and every reachable state also
  contributes its hard-drop landing. Enumerating "drop it in each column" can
  only ever produce flat drops; a T-spin double lives under an overhang and is
  reachable *only* by rotating into the slot, so it cannot appear in that
  enumeration at all.
* **Spins.** A placement counts as a spin when the last movement was a rotation
  **and** the three-corner rule holds at the final position (walls and floor
  count) — the same rule TETR.IO uses. Spin placements are executed
  *move → rotate → drop* so the rotation really is the last movement.

Mechanics reference: [Rotation System in TETR.IO](https://harddrop.com/wiki/Rotation_System_in_TETR.IO)
(SRS+ and the 180 kick table) and [TETR.IO on TetrisWiki](https://tetris.wiki/TETR.IO)
(playfield 10×40, 5 next pieces, All-Mini+ as the default spin rule).

* **The board is gravity-checked.** A settled block always hangs off the floor
  through other blocks, so any cell that is not reachable from the bottom row is
  a misread and is discarded. This removed the worst failure mode: the playfield
  border bleeding into the top row and reading as a full row, which made the bot
  believe it had topped out after one piece.
* **Height guard.** Above 12 rows the planner refuses placements that make the
  stack taller unless they clear a line — a tall board needs flattening, not two
  more rows.
* **The drop is gated on confirmation.** After moving/rotating, the bot reads the
  ghost back; the hard drop is only issued once the ghost shows the planned
  rotation *and* column. If it cannot line the piece up it is left to fall
  naturally rather than slammed into a column nobody asked for.
* **Every drop is predicted and then checked.** The bot knows exactly which cells
  the piece will occupy, so the next frame's board is fully determined. After the
  lock it compares the real board with that prediction and counts a "board error"
  when they differ — the panel shows the running count.

Measured on the live client (ZEN): **~180 pieces/min, 0.42 lines/piece, stack
stays low**. The headless simulation (`node scripts/simulate.js 2000`) reports
0.40 lines/piece, **0 top-outs over 2000 pieces**, max height 9, max 4 holes,
111 spins, at ~1.1 ms per plan.

Not implemented yet: 180° rotations (TETR.IO ships a custom 180 kick table),
All-Mini+ immobile detection for non-T spins, and 2-ply lookahead over the next
queue.

**Limits**

* Solo only. ZEN runs forever; for 40 LINES / BLITZ you still have to restart
  the next run yourself (the results screen is not automated).
* If a future client build fills the ghost instead of outlining it, set
  `ghostMode: 'alpha'` in the bot's settings (F3 panel / localStorage).
* Any overlay that is drawn *above* the playfield (the "40" watermark in 40
  LINES, for example) pollutes the ghost channel. ZEN has none.

## Quick start (no account, no browser setup)

```bash
pnpm install
node src/index.js selfcheck          # vision + AI, no browser
node src/index.js play --games 3     # plays the bundled mock client
```

`play` with no arguments opens the mock client (a small tetris game in
`mock/`) in a real browser and plays it. `--games 3` stops after three games;
without it the bot plays until you hit Ctrl‑C.

```bash
npm test        # 34 unit tests
npm run e2e     # two-phase end-to-end: 20s of real play + 3 auto-restarted games
```

## Demos (both run by node, on the same engine)

### GUI

```bash
node demo/server.js            # opens http://127.0.0.1:7801
PORT=8080 node demo/server.js
```

![GUI demo](docs/demo-gui.png)

A tiny dependency-free local server plus one page: canvas board, five scenarios,
play / pause / single step / reset, a speed slider, and live stats (pieces,
lines, lines per piece, spins, hold, stack height, holes, top-outs). The outlined
cells are the placement the bot is about to commit to.

### Terminal

```bash
node demo/terminal.js                     # run all scenarios
node demo/terminal.js --scenario tspin    # just the T-spin slot
node demo/terminal.js --speed 4 --max 80  # slower, longer
```

The same five scenarios drawn straight into the console:

| scenario | what it shows |
| --- | --- |
| `empty` | plain stacking behaviour |
| `tspin` | a T-spin under an overhang — the placement only exists because the planner searches reachable states; the first piece is forced to T so you can watch it |
| `garbage` | digging out of a garbage dump |
| `high` | recovery from a tall jagged stack |
| `wells` | vertical I pieces into three wells |

Both demos import `demo/engine.js`, which `node scripts/build-demo.mjs`
generates by lifting the `#region engine` block out of the userscript — so the
demos run exactly the planner that ships in the Tampermonkey script, not a copy.

## Driving a real client

The bot does not need any cooperation from the client: it only needs a canvas on
screen and keyboard focus. That is why the same code drives the bundled mock and
a real web client.

1. **Log in yourself.** Launch a browser you control and log in normally, then
   either let the bot use a persistent profile or attach to that browser:

   ```bash
   # A) the bot owns a persistent profile (log in once, the session sticks)
   node src/index.js play --target tetrio

   # B) attach to an existing Edge/Chrome started with remote debugging
   /Applications/Microsoft\ Edge.app/Contents/MacOS/Microsoft\ Edge \
     --remote-debugging-port=9222 --user-data-dir=/tmp/tetrio-profile
   node src/index.js play --target tetrio --mode attach
   ```

2. **Calibrate the playfield.** Open a solo run, then:

   ```bash
   node src/index.js probe --target tetrio
   ```

   It prints every canvas on the page with its box and writes a screenshot to
   `out/probe-*.png`. Put the right box into `config/local.json` as
   `target.rect` (or `target.canvasSelector` + `target.insets`).

3. **Teach it how to start the next run.** Depending on the mode, restarting is
   `Enter`, a click on a button, or re-selecting the mode. Configure it:

   ```json
   "target": {
     "restart": { "keys": ["Enter"], "click": [], "delayMs": 300 }
   }
   ```

   `click` entries are Playwright selectors, so `text=play again` or
   `#some-button` both work.

A ready-to-edit file lives at [`config/tetrio.example.json`](config/tetrio.example.json);
copy it to `config/local.json` (gitignored).

## Scope and fair play

This project automates **solo / offline practice**: 40 LINES, BLITZ, ZEN, or a
custom room on a server you run. It deliberately does **not** implement online
matchmaking (Quick Play / ranked), auto-queueing for opponents, or anything else
that would pit the bot against people who did not agree to play a bot.

Reasons, plainly: ranked games against a bot are cheating for the humans on the
other side, it is against the game's rules, and the account doing it gets banned.
If you want bot-vs-human multiplayer, run a private server and play with friends
who know what they are playing against.

Even in solo mode, automation may violate the client's terms of service. Use an
account you can afford to lose, and do not be surprised by a ban.

## Configuration

`config/local.json` (or `--config file.json`) is deep-merged over the defaults in
[`src/config.js`](src/config.js). The flags cover the common cases:

| flag | meaning |
| --- | --- |
| `--target mock\|tetrio` | which adapter to use |
| `--url <url>` | page to open |
| `--canvas <selector>` | playfield canvas selector |
| `--rect x,y,w,h` | explicit playfield box in CSS px |
| `--hold-rect x,y,w,h` | hold slot box (relative to playfield), enables hold AI |
| `--games <n>` / `--minutes <n>` | stop conditions (default: run forever) |
| `--headless` | no visible window |
| `--mode launch\|attach` | own a profile, or attach over CDP |
| `--cdp <url>` | CDP endpoint (default `http://127.0.0.1:9222`) |
| `--debug` | per-tick decisions |

Useful knobs: `board.thresholds` (solid/ghost alpha cut-offs), `board.palette`
(block colours per piece id), `input.timing` (DAS/ARR/tap lengths),
`ai.weights` (the six evaluation terms), `loop.pollMs` (tick length).

## How it is put together

| file | role |
| --- | --- |
| `src/vision.js` | PNG → 10×20 grid; alpha decomposition classifier |
| `src/state.js` | ghost → piece identity; settles the board |
| `src/ai.js` | placement enumeration + evaluation |
| `src/controller.js` | key plans, DAS/ARR, CDP keyboard input |
| `src/bot.js` | the tick loop, stats, game-over/restart handling |
| `src/targets/mock.js` | adapter for the bundled client |
| `src/targets/tetrio.js` | config-driven adapter for the real client |
| `mock/` | a small tetris game used to verify the whole pipeline |
| `scripts/e2e.js` | headless end-to-end proof |

## Verified behaviour

Last run on Node 25 / Edge headless:

* `npm test` — 34 tests: rotation symmetry, placement legality, line-clearing
  preference, ghost identification at 25 % alpha, restart counting, keyboard
  planning.
* `npm run e2e` — phase 1: **65 pieces / 28 lines in 20 s (~194 pieces/min)**
  from screenshots alone; phase 2: **3 consecutive games auto-restarted** after
  game over.

## Limitations / known rough edges

* The ghost piece must be enabled and translucent — it is how the bot knows what
  is falling. Opaque ghost = no piece detection.
* Non-default skins with gradients or very low-contrast colours may need
  `board.palette` and threshold tuning; `selfcheck` and `probe` are the tools.
* Hold is only tracked when `target.holdRect` is configured (or the client
  exposes it, as the mock does); otherwise the AI simply never holds.
* Very high gravity (20G) can beat the tap-based mover; switch `input.mode` to
  `das` and lower `input.timing.arrMs`.
* The real-client adapter is config-driven because the client is a closed-source
  canvas app: canvas box, screen selectors and the restart gesture are measured
  by you, not guessed by the bot.
* macOS/Windows/Linux with Node ≥18 and a Chromium-family browser; Playwright is
  used through `playwright-core`, so no browser download is required.

## 中文说明

这是一个"看屏幕 → 想位置 → 按键盘"的 TETR.IO 网页自动化机器人：

* 截图识别 10×20 棋盘（实心方块、半透明 ghost、空格用 alpha 分解区分）
* 用 ghost 判断当前方块类型/旋转/列位，再用启发式搜索选出最佳落点
* 通过 CDP 发送真实键盘事件（旋转、移动、硬降），每帧重新读屏，不会错位
* 一局结束后自动开始下一局，可无限连跑

快速开始：`pnpm install && node src/index.js play --games 3`（内置模拟客户端，
不需要账号）。接真实客户端见上文 "Driving a real client"，先 `probe` 量出
棋盘矩形，再在 `config/local.json` 里填 `target.rect` 和 `restart`。

**范围说明**：本项目只做单机/练习模式（40 LINES、BLITZ、ZEN、自建房间）的
自动化，**不实现排位/Quick Play 匹配**，也不会自动排队打真人 —— 那对对手
不公平、违反游戏规则，账号也会被封。想联机就用自己搭的服务器，和知情的朋友玩。
即使在单机模式，自动化也可能违反服务条款，请用一个封得起的账号。
