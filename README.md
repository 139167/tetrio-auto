# tetris-auto

A vision-driven bot that plays web **Tetris** clients, solo and endlessly. It
reads the playfield straight out of the page's WebGL canvas, plans a placement
with a reachability search over the real rotation system, and plays it with
synthetic key events — including T-spins and hold.

![The bot playing the bundled mock client](docs/demo.png)

Two ways to run it:

| | what it is | when |
| --- | --- | --- |
| **Tampermonkey userscript** | the whole bot in one `.user.js`, running inside the page | normal use |
| **Node / CDP driver** | the same vision + planner driven from outside the browser | scripting, calibration, headless |

Both share the engine and the board reader; the userscript is the one that gets
used.

## What it does

```
read canvas ──► classify cells ──► find the piece ──► plan ──► send keys
(readPixels)     solid / empty      ghost outline      BFS      rotate
                 gravity check      → piece, rot, col  + SRS    move
                                                             hard drop
```

* **Reading.** The playfield is a WebGL canvas. The page can re-obtain its context
  (`canvas.getContext('webgl2')`) and read it with `gl.readPixels()` — but only
  inside a `requestAnimationFrame` callback, because the drawing buffer is cleared
  when the frame is composited.
* **Classifying.** Every cell is solved against the palette with
  `observed = α·colour + (1−α)·background`: settled blocks are α≈1, empty is α≈0,
  no per-skin template needed.
* **Gravity check.** A settled block always hangs off the floor through other
  blocks, so any cell that is not reachable from the bottom row is a misread and
  is thrown away. This killed the worst failure mode: the border bleeding into the
  top row and reading as a full row.
* **Finding the piece.** The landing silhouette is drawn as a *hollow outline*, so
  centre sampling cannot see it; the bot counts bright pixels in a 1–4 px ring
  inside each cell, which yields exactly four cells, and their **shape** identifies
  the piece, rotation and column.
* **Planning.** A breadth-first search over `(rotation, x, y)` using SRS kicks
  (plain SRS for JLSTZ, the symmetric SRS+ table for I). Every reachable state also
  contributes its hard-drop landing. Enumerating "drop it in each column" can only
  produce flat drops — a T-spin double lives under an overhang and is only
  reachable by rotating into it.
* **Scoring.** Landing height, eroded piece cells, row/column transitions, holes,
  wells, plus bumpiness. Spins are detected with the three-corner rule and
  rewarded.
* **Danger mode.** Above 10 rows a line clear is preferred; above 14 it is
  mandatory unless nothing clears. Parking a tall stack and merely "not growing"
  does not bring it down.
* **Hold.** The slot is *tracked*, not read: the bot owns every swap, so the
  contents are known exactly. It is seeded once per run, then the planner freely
  chooses between the current piece and the held one.
* **Playing.** Key presses are held 12 ms — a shorter tap can be coalesced away by
  per-frame input processing, and a lost key is a piece in the wrong column. Plain
  placements rotate then move; spins replay the planner's exact kick path so the
  rotation is the last movement. The drop is only issued after a confirmation read
  shows the planned rotation and column.

## Userscript (Tampermonkey)

`userscript/tetris-solo-bot.user.js` is the whole bot in one file: no Node, no
CDP, no screenshots.

![The userscript playing on the real client](docs/userscript-demo.png)

**Install**

1. Install [Tampermonkey](https://www.tampermonkey.net/) (or Violentmonkey).
2. *Create a new script* → paste the contents of
   [`userscript/tetris-solo-bot.user.js`](userscript/tetris-solo-bot.user.js) →
   save.
3. Open the game's site, log in, enter a solo mode (**an endless mode is the most
   reliable**), and start playing.
4. Click **apply visual settings** in the bot panel. It sets the client's own
   sliders to a machine-readable state: board opacity 1, grid 0, ghost 1.
   *Grid lines are as bright as the ghost outline, so they must be off.*
5. Click **calibrate playfield** (F3) and drag a box around the 10×20 playfield.
   It is stored in `localStorage`, so this is once per window size.
6. Press **F2**.

**Hotkeys** — `F2` start/stop, `F3` calibrate, `F4` reset statistics.

**Panel** — status, pieces, lines, T-spins, stack/holes, hold, `orphan cells`
(discarded misreads), `read / tick`, `piece → drop` latency, `board errors`.

**Settings that matter**

| setting | default | meaning |
| --- | --- | --- |
| `ghostMode` | `'outline'` | `'alpha'` if a client fills the ghost instead of outlining it |
| `useHold` | `true` | tracked hold slot |
| `dangerRows` | 10 / 14 | when a clear is preferred / mandatory |
| `tickMs` | 16 | one frame |
| `tapMs` | 12 | must stay above one frame |

## Demos (node)

```bash
node demo/server.js                       # GUI: opens http://127.0.0.1:7801
node demo/terminal.js                     # terminal: all five scenarios
node demo/terminal.js --scenario tspin    # just the T-spin slot
```

![GUI demo](docs/demo-gui.png)

Five scenarios: empty board, T-spin slot, garbage + well, tall jagged stack,
three wells. Both demos import `demo/engine.js`, generated by
`node scripts/build-demo.mjs` from the `#region engine` block of the userscript —
the demos run the shipped planner, not a copy of it.

## Node driver (optional)

Useful for calibration and for running without a browser in the loop.

```bash
pnpm install
node src/index.js selfcheck                    # vision + AI, no browser
node src/index.js play --games 3               # plays the bundled mock client
node src/index.js play --target tetris         # drives a real browser profile
node src/index.js probe --target tetris        # dumps canvases + a screenshot
```

`config/local.json` (gitignored) is deep-merged over [`src/config.js`](src/config.js);
[`config/example.json`](config/example.json) is a ready-to-edit starting point
with the measured playfield box and palette.

## Scope and fair play

This project automates **solo / offline practice**: endless mode, line races, or
a room on a server you run. It deliberately does **not** implement online
matchmaking, auto-queueing for opponents, or anything that would pit the bot
against people who did not agree to play a bot.

Ranked games against a bot are cheating for the humans on the other side, it is
against the rules, and the account doing it gets banned. If you want
bot-vs-human multiplayer, run a private server and play with friends who know
what they are facing.

Even in solo mode, automation may violate the site's terms of service. Use an
account you can afford to lose.

## Layout

| file | role |
| --- | --- |
| `userscript/tetris-solo-bot.user.js` | the shipped bot: reader, planner, input, UI |
| `demo/engine.js` | engine extracted from the userscript (generated) |
| `demo/terminal.js`, `demo/server.js` + `demo/page.html` | demos |
| `src/vision.js`, `src/state.js` | screenshot reader (Node path) |
| `src/ai.js` | the Node-side planner |
| `src/bot.js`, `src/controller.js` | tick loop and CDP input |
| `src/targets/` | adapters (`mock`, `tetris`) |
| `mock/` | a small playable client used by the end-to-end test |
| `scripts/simulate.js` | headless simulation of the engine |
| `scripts/e2e.js` | browser end-to-end test |

## Verified

* `npm test` — 45 tests (engine loaded in a VM, spin detection, placement
  legality, planner speed, vision on synthetic frames).
* `node scripts/simulate.js 2000` — 2000 pieces: **0 top-outs**, 0.40 lines/piece,
  max height 9, max 4 holes, ~1.1 ms per plan.
* Live userscript run (45 s): 169 pieces, 66 lines, **height 1–7 the whole way,
  zero holes**, 6 spins, 25 holds; `read 8–20 ms`, `tick 12–16 ms`,
  `piece → drop 100–150 ms`.

## Limits

* Solo only; results screens are not automated, so endless mode is the natural
  fit.
* The ghost must be visible — it is how the piece is identified.
* Non-default skins need palette/threshold tuning (`probe`, `selfcheck`).
* The planner is 1-ply (no next-queue lookahead yet), so line efficiency sits
  around 0.4–0.5 per piece; the danger mode is what keeps that sustainable.
* 180° rotations are not implemented.

## 中文说明

这是一个"看屏幕 → 想落点 → 按键盘"的网页俄罗斯方块自动机，也能跑单机无限模式。

两种用法：**篡改猴脚本**（`userscript/tetris-solo-bot.user.js`，装好即用）或
**Node 驱动**（`node src/index.js play --target tetris`）。

* 从 WebGL 画布 `readPixels` 读棋盘，按 `观测 = α·方块色 + (1−α)·背景` 分格
* 落点用 **BFS + SRS 踢墙**搜索，所以 T-spin 这类"转进去才有的位置"也能找到
* 危险模式：堆到 10 行优先消行，14 行以上必须消行
* hold 槽位靠**跟踪**而不是读屏，一局可用 20+ 次
* 面板上的 `read / tick`、`piece → drop` 直接显示延迟

演示：`node demo/server.js`（图形界面）或 `node demo/terminal.js`（终端）。

**范围**：只做单机/练习，不做排位匹配、不自动排对手。拿 bot 打真人属于作弊，
违反规则也会封号；想联机就自己搭服务器、和知情的朋友玩。
