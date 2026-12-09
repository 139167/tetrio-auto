# Driving the real TETR.IO client — field notes

These are measurements taken against the live `tetr.io` web client (1280×900
window, default skin, ZEN mode) on macOS with Microsoft Edge. They are what the
`tetrio` target needs in order to see the board.

## Login flow (DOM ids)

The home page is a marketing page with a small panel; the client mounts after the
panel is answered.

| step | selector | what it is |
| --- | --- | --- |
| 1 | `#entry_username` | guest username box ("WELCOME TO TETR.IO") |
| 2 | `#return_button` | "IS THIS YOU? <name>" → **JOIN** (session already stored) |
| 3 | `#login_password` | password field, appears after submitting a username that has one |
| 4 | `#play_solo` | HOME → SOLO |
| 5 | `#game_zen` / `#game_40l` / `#game_blitz` / `#game_custom` | mode rows |
| 6 | `#start_zen` / `#start_40l` | the big START button inside the mode screen |

So a fresh session is:

```
goto https://tetr.io/
fill #entry_username = <user>, Enter        # if logged out
fill #login_password  = <pass>, Enter       # if a password is set
click #return_button                        # "IS THIS YOU" -> JOIN
click #play_solo -> #game_zen -> #start_zen
```

`#start_zen` stays in the DOM while the mode screen is up, so the reliable
"did the game actually start" signal is *the button disappearing* — click until
gone, not click once.

## Browser flags (important)

Anticipated throttling makes the client look broken: the countdown crawls, the
board stops drawing, and input seems ignored. Launch Edge/Chrome with:

```
--disable-backgrounding-occluded-windows
--disable-renderer-backgrounding
--disable-background-timer-throttling
--disable-features=CalculateNativeWinOcclusion
```

These are already in `config/tetrio.example.json` → `browser.args`.

## Playfield geometry (1280×900 window, default zoom)

The playfield is **canvas only** — there is no DOM element with a 1:2 box, so it
must be measured:

```
playfield  x=525 y=220 w=230 h=460     cell ≈ 23×23 px
```

`#pixi` is a full-window canvas (1280×900); cropping to the numbers above is what
makes the screenshots small and fast.

## Skin colours (measured)

The live client renders blocks dimmer than the "sRGB pure" palette:

| piece | measured RGB |
| --- | --- |
| I | 82, 206, 172 |
| J | 102, 82, 206 |
| L | 206, 129, 82 |
| O | 206, 197, 82 |
| S | 128, 206, 82 |
| T | 195, 82, 206 |
| Z | 206, 82, 89 |

Background is pure black `0,0,0` when the background image is off.

Set them in `board.palette` / `board.background`; with the defaults the residual
check throws every cell away as "empty".

## Ghost piece

The ghost is drawn as a **hollow outline**, not a filled translucent block.

* Cell centres are therefore empty — centre sampling finds nothing, which is
  why a naive "look for a faint copy of the piece" reader reports 0 ghost cells.
* Detection that works: count bright pixels (all channels > 140) inside each
  cell's ring, skipping the middle third of the cell. With the grid off and the
  ghost at full opacity, a ghost cell has ~100+ bright ring pixels.
* The grid must be **off**: its lines are exactly as bright as the ghost outline
  and would light up every cell.
* Setting `video_shadowopacity` to 1 and `video_gridopacity` to 0 turns the
  playfield into something a pixel reader can actually parse.

Colour-based thresholds that work for settled blocks: `solidMin 0.55`,
`maxResidual 30`.

## Things that bite

* **40 LINES has a permanent "40" watermark on top of the playfield.** Its
  ~15–30 % grey pixels land in the ghost channel and shred piece identification.
  ZEN has no watermark and reads perfectly.
* **The client pauses when the window loses focus.** Automation that runs in a
  background window will see a frozen board; screenshots then stall because the
  compositor has nothing new to composite. Keep the window focused (or run on a
  dedicated display / VM), otherwise the loop advances a few actions per minute.
* **Playwright's `page.screenshot()` waits for webfonts** and hangs ~30 s per call
  on this client. `src/capture.js` uses the raw CDP `Page.captureScreenshot`
  command instead.
* The board background/grid can render as invisible (missing texture) unless
  `video_boardopacity` is raised. The sliders live in the DOM
  (`#video_boardopacity`, `#video_gridopacity`, `#video_background`) and accept
  `input` + `change` events:

  ```js
  const el = document.querySelector('#video_boardopacity');
  el.value = '1';
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  ```

## Bot engine notes

* One board read per piece, then all of that piece's key presses in one burst.
  Re-reading between presses is the difference between ~50 and ~340 pieces/min.
* T-spins are detected with the 3-corner rule around the T's centre cell, and
  executed as move → rotate → drop so the rotation is the last movement before
  the lock.
* `engine.placements()` costs well under a millisecond on a realistic board, so
  it runs every frame without a hitch.
