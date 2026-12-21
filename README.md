# ![Sabaki: An elegant Go/Baduk/Weiqi board and SGF editor for a more civilized age.](./banner.png)

**English** · [简体中文](README.zh-CN.md)

> ## ⚠️ Personal fork — study project, not Sabaki
>
> This repository is a **fork of [SabakiHQ/Sabaki](https://github.com/SabakiHQ/Sabaki)**
> kept for **self-study**. It is a workbench for experimenting with the codebase,
> **not a maintained release**.
>
> - **Changes here are not stable.** Commits may be rewritten, features may break
>   or be removed without notice, and nothing has been reviewed by anyone.
> - **For any serious use — playing, reviewing, or annotating games — use the
>   original Sabaki:** <https://github.com/SabakiHQ/Sabaki>.
> - **Licensing follows the original:** MIT, see [LICENSE.md](LICENSE.md).
>   Copyright remains with Yichuan Shen and the Sabaki contributors; this fork
>   claims nothing new over it.
>
> ### What this fork adds
>
> The annotation tools, an AI-vs-AI mode and a few convenience fixes:
>
> - **Coloured lines and arrows** — a six-colour palette while the Line or Arrow
>   tool is active, stored as an optional third SGF field (`AR[dd:pq:red]`).
> - **Dim tool (SGF `DD`)** — drag a rectangle to grey out an area. Uses the
>   standard inherited `DD` property, with colours in a private `SBKDD`
>   companion so other viewers still dim the right region.
> - **Per-mark erasing** — right-click removes the segment you point at, or the
>   topmost dimmed rectangle.
> - **Dialogs remember their folder** — Open and Save start where you last were
>   instead of back at the OS default.
> - **Scoring follows the record's rules** — a game with `RU[Chinese]` opens
>   scoring in *area* mode, `RU[Japanese]` in *territory* mode. Override it in
>   `Play → Scoring Method` (`Ctrl+Alt+A` / `Ctrl+Alt+T`) or the Score drawer;
>   records without a usable `RU` keep your last choice.
> - **AI vs. AI match mode** — a dedicated setup/control panel for GTP engine
>   games on the normal board (engines, board size, komi, rules, per-side
>   time/visits, pause/resume/stop, scored endings and standard SGF metadata).
> - **Portable USB build** — a `web-portable/` folder that keeps its settings
>   and caches beside the executable (`portable.marker`), built with
>   `npm run dist:web-portable`.
>
> Everything else is upstream Sabaki, unmodified in intent.

**Fork builds:** [Windows installer and portable zip](https://github.com/lots/my-Sabaki/releases) · [Changelog](CHANGELOG.md)

[![Download the latest release](https://img.shields.io/github/downloads/SabakiHQ/Sabaki/latest/total?label=download)](https://github.com/SabakiHQ/Sabaki/releases)
[![CI](https://github.com/SabakiHQ/Sabaki/workflows/CI/badge.svg?branch=master&event=push)](https://github.com/SabakiHQ/Sabaki/actions)
[![Donate](https://img.shields.io/badge/donate-paypal-blue.svg)](https://www.paypal.me/yishn/5)

## Colour and dimming

![Coloured lines and arrows, and dimmed areas, in my-Sabaki](./img/markup-demo.png)

The picture is rendered from [`sgf/ff4_ex_new.sgf`](sgf/ff4_ex_new.sgf) — the SGF FF[4]
conformance example saved back through my-Sabaki — so it shows exactly what the app
writes to disk:

- **Coloured lines and arrows.** The blue and red marks are ordinary `LN`/`AR` values
  with an optional colour field appended: `AR[ok:gq:red]`, `LN[ec:ak:blue]`. Remove the
  suffix and the file is plain FF[4] again, so other viewers still draw the marks.
- **Dimmed areas.** The rectangles come from the standard, inherited `DD` property
  (`DD[kq:os][dq:hs][ad:cj][qd:sj]`). Their tints are not smuggled into `DD`; they live in
  the private `SBKDD` companion (`SBKDD[blue:ad:cj][red:qd:sj]`), so a viewer that only
  understands `DD` still greys out the right region — just in its own colour. The two
  rectangles along the bottom carry no `SBKDD` entry and use the theme's default wash.
- **Coexistence.** The uncoloured arrows and lines are the ones that were already in the
  example file; coloured and uncoloured marks mix freely in one node.

## AI vs. AI matches

my-Sabaki has a dedicated AI-vs-AI mode that reuses the normal board and the
existing GTP engine layer. MultiGo is not involved and is not required.

Open **Engines → AI vs. AI Match…** (`F5`), or the lightning button in the
Engines sidebar (`Ctrl+Shift+B` shows the sidebar). In the panel:

- choose the **Black** and **White** engines from the engines configured under
  *Preferences → Engines* (pick the same engine twice to have one process play
  both sides);
- choose **9×9 / 13×13 / 19×19**, **komi**, and **rules** (Chinese, Japanese,
  AGA or New Zealand);
- optionally set a **time per move** per side (`time_settings 0 N 1`, or
  `time_per_move`; empty = engine default) and a KataGo **visit limit**
  (`kata-set-param maxVisits N`). Engines without these commands keep their
  defaults and the panel shows a note saying so;
- set the per-move **watchdog** (covers prepare → sync → genmove), then
  **Start match**. A fresh game is created with standard SGF metadata `SZ`,
  `KM`, `RU`, `PB`, `PW`, `GC`, `EV`, `GN`, `DT`.

While a match runs the board is locked (board clicks, editing, navigation,
undo/redo and loading files are refused). **Pause** interrupts the engine and
discards any late answer, **Resume** re-syncs and asks the side to move again,
**Stop** ends the match without a result, and **New match** returns to the
setup form. The bottom bar mirrors the live state with Pause/Resume, Stop and
Setup buttons.

Endings: two consecutive passes are scored through the engines' `final_score`
(preferring an engine that accepted the selected rules). If no engine returns a
usable score, my-Sabaki falls back to its Monte-Carlo dead-stone guess plus
area/territory scoring, marked as an estimate in the node comment. `resign`
writes `RE[W+Resign]` (or `B+Resign`). A timeout, crash or illegal move is
retried once after re-syncing — restarting the engine process if it does not
release a running search — and otherwise forfeits with `+Time` / `+Forfeit`.
The result, rules, komi and a readable match summary are written with only
standard FF[4] properties (`RE`, `RU`, `KM`, `PB`, `PW`, `GC`, plus a `C`
comment on the last node), so the saved SGF opens in my-Sabaki and in other
SGF viewers.

The old `startEngineGame()` API (and the Engines-sidebar button in older
builds) now runs on the same controller, continuing from the current position
with the engines already assigned to Black and White.

## Features

- Fuzzy stone placement
- Read and save SGF games and collections, open wBaduk NGF and Tygem GIB files
- Display formatted SGF comments using a
  [subset of Markdown](https://github.com/SabakiHQ/Sabaki/blob/master/docs/guides/markdown.md)
  and annotate board positions & moves
- Personalize board appearance with
  [textures & themes](https://github.com/SabakiHQ/Sabaki/blob/master/docs/guides/theme-directory.md)
- SGF editing tools, including lines & arrows board markup
- Copy & paste variations
- Powerful undo/redo
- Fast game tree
- Score estimator & scoring tool
- Find move by move position and comment text
- [GTP engines](https://github.com/SabakiHQ/Sabaki/blob/master/docs/guides/engines.md)
  support with
  [board analysis for supported engines](https://github.com/SabakiHQ/Sabaki/blob/master/docs/guides/engine-analysis-integration.md)
- Guess mode
- Autoplay games

![Screenshot](screenshot.png)

## Documentation

For more information visit the
[documentation](https://github.com/SabakiHQ/Sabaki/blob/master/docs/README.md).
You're welcome to
[contribute](https://github.com/SabakiHQ/Sabaki/blob/master/CONTRIBUTING.md) to
this project.

## Building & Tests

See
[Building & Tests](https://github.com/SabakiHQ/Sabaki/blob/master/docs/guides/building-tests.md)
for the upstream guide. For this fork:

```sh
npm run bundle               # production bundle used by `npm start`
npm start                    # launch my-Sabaki from source
npm test                     # mocha unit tests (includes test/aiMatchTests.js)
npm run test:aimatch         # Playwright e2e with deterministic script engines
npm run test:aimatch:smoke   # real 9×9 smoke with Fuego/Pachi (GNU Go too)

# refresh the portable USB folder (web-portable/) from the current sources
npm run bundle
npx electron-builder --win --x64 --dir --publish never -c.npmRebuild=false
npm run dist:web-portable
```

The real smoke plays a complete 9×9 game through the setup UI, verifies the
pass-pass result, score and SGF round-trip, then starts another match and stops
it while the engine is generating. It never needs KataGo and is opt-in (not
part of `npm test` or the default e2e run). The saved smoke SGF is written to
`test-results/aimatch-smoke/` for a manual check in other viewers such as
MultiGo. Engines that resign a lost game (Pachi and sometimes Fuego do) are
fine: if the first full game ends by resignation the smoke retries with a
GNU Go pairing, which always ends in two passes, so the pass-pass path is
still exercised.

## License

This project is licensed under the
[MIT license](https://github.com/SabakiHQ/Sabaki/blob/master/LICENSE.md).

This fork keeps that licence unchanged: it is distributed under the same MIT
terms, and the original copyright notice in [LICENSE.md](LICENSE.md) applies in
full. Using this repository does not grant any right to the Sabaki name beyond
what the original project allows.

## Donators

A big thank you to these lovely people:

- Eric Wainwright
- Michael Noll
- John Hager
- Azim Palmer
- Nicolas Puyaubreau
- Hans Christian Poerschke
- David Göbel
- Dominik Olszewski
- Brian Weaver
- Philippe Fanaro
- James Tudor
- Frank Orben
- Dekun Song
- Dimitri Rusin
- Andrew Thieman
- Adrian Petrescu
- Karlheinz Agsteiner
- Petr Růžička
- Sergio Villegas
- Jake Pivnik

## Related

- [Shudan](https://github.com/SabakiHQ/Shudan) - A highly customizable,
  low-level Preact Goban component.
- [boardmatcher](https://github.com/SabakiHQ/boardmatcher) - Finds patterns &
  shapes in Go board arrangements and names moves.
- [deadstones](https://github.com/SabakiHQ/deadstones) - Simple Monte Carlo
  functions to determine dead stones.
- [go-board](https://github.com/SabakiHQ/go-board) - A Go board data type.
- [gtp](https://github.com/SabakiHQ/gtp) - A Node.js module for handling GTP
  engines.
- [immutable-gametree](https://github.com/SabakiHQ/immutable-gametree) - An
  immutable game tree data type.
- [influence](https://github.com/SabakiHQ/influence) - Simple heuristics for
  estimating influence maps on Go positions.
- [sgf](https://github.com/SabakiHQ/sgf) - A library for parsing and creating
  SGF files.
