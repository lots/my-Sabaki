#!/usr/bin/env node
// Real fast-engine smoke for the my-Sabaki AI-vs-AI mode.
//
// Plays a complete 9×9 match between real GTP engines through the app's own
// setup UI, checks the two-pass ending + final score + SGF metadata, saves and
// reloads the SGF, then starts a second match and stops it while the engine is
// generating (checking that no result and no stale move is recorded).
//
// Engines are auto-detected from the usual local shims (Fuego, Pachi, GNU Go)
// or can be given explicitly:
//   SABAKI_SMOKE_BLACK=C:\path\to\engine.cmd
//   SABAKI_SMOKE_WHITE=C:\path\to\engine.cmd
// Optional:
//   SABAKI_SMOKE_BLACK_TIME=0.5  SABAKI_SMOKE_WHITE_TIME=1
//   SABAKI_SMOKE_TIMEOUT_MS=300000
//
// Some engines (Pachi, Fuego) may resign a lost game instead of playing two
// passes. The smoke therefore plays the first full game with the fast pair
// (Fuego vs. Pachi) and, if that game ended by resignation, falls back to a
// GNU Go pairing (GNU Go never resigns) to obtain the required two-pass game.
// It never needs KataGo.
//
// Run with:  npm run test:aimatch:smoke

const {_electron: electron} = require('@playwright/test')
const {spawn} = require('child_process')
const fs = require('fs')
const path = require('path')
const sgf = require('@sabaki/sgf')
const {fromDimensions: newBoard} = require('@sabaki/go-board')

const ROOT = path.resolve(__dirname, '..')
const BIN = 'C:\\Users\\ILLEGEAR\\Documents\\Weiqi\\bin'

const CANDIDATES = [
  {
    name: 'Fuego 1.1',
    path: path.join(BIN, 'fuego.cmd'),
    args: '',
    commands: '',
    timeSec: 0.3,
  },
  {
    name: 'Pachi 12.50',
    path: path.join(BIN, 'pachi.cmd'),
    args: '',
    commands: '',
    timeSec: 1,
  },
  {
    name: 'GNU Go (GTP)',
    path: path.join(BIN, 'gnugo-gtp.cmd'),
    args: '',
    commands: '',
    timeSec: 1,
  },
].filter((def) => fs.existsSync(def.path))

function probeEngine(def, timeoutMs = 30000) {
  return new Promise((resolve) => {
    let isBatch = /\.(cmd|bat)$/i.test(def.path)
    let child = spawn(
      isBatch ? `"${def.path}" ${def.args || ''}` : def.path,
      isBatch ? [] : def.args ? def.args.split(/\s+/) : [],
      {
        shell: isBatch,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    )

    let out = ''
    let err = ''
    let done = false

    let finish = (result) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        child.kill()
      } catch (error) {}
      resolve(result)
    }

    let timer = setTimeout(
      () => finish({ok: false, error: 'no GTP answer in time'}),
      timeoutMs,
    )

    child.on('error', (error) => finish({ok: false, error: error.message}))
    child.on('exit', (code) =>
      finish({
        ok: false,
        error: `exited (${code}): ${err.replace(/\s+/g, ' ').slice(0, 160)}`,
      }),
    )
    child.stdout.on('data', (data) => {
      out += data.toString()
      if ((out.match(/^=/gm) || []).length >= 4) {
        let lines = out
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.startsWith('='))
        finish({
          ok: true,
          name: (lines[1] || lines[0] || '').replace(/^=\s*/, ''),
          version: (lines[2] || '').replace(/^=\s*/, ''),
        })
      }
    })
    child.stderr.on('data', (data) => {
      err += data.toString()
    })

    try {
      child.stdin.write('protocol_version\nname\nversion\nlist_commands\nquit\n')
    } catch (error) {
      finish({ok: false, error: error.message})
    }
  })
}

async function detectEngines() {
  let blackOverride = process.env.SABAKI_SMOKE_BLACK
  let whiteOverride = process.env.SABAKI_SMOKE_WHITE

  if (blackOverride != null || whiteOverride != null) {
    let make = (p, fallbackName) => ({
      name: path.basename(p).replace(/\.(cmd|bat|exe)$/i, '') || fallbackName,
      path: p,
      args: '',
      commands: '',
      timeSec: 1,
    })
    let black = make(blackOverride || whiteOverride, 'Black engine')
    let white = make(whiteOverride || blackOverride, 'White engine')
    return {usable: [black, white], overridden: true}
  }

  let usable = []

  for (let def of CANDIDATES) {
    let probe = await probeEngine(def)
    console.log(
      `[probe] ${def.name}: ${probe.ok ? `ok (${probe.name || 'engine'})` : `unavailable — ${probe.error}`}`,
    )
    if (probe.ok) usable.push(def)
  }

  return {usable, overridden: false}
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function toDef(def) {
  return {
    name: def.name,
    path: def.path,
    args: def.args || '',
    commands: def.commands || '',
  }
}

async function main() {
  let startedAt = Date.now()
  let {usable, overridden} = await detectEngines()

  if (usable.length === 0) {
    console.error(
      'No usable GTP engine found. Set SABAKI_SMOKE_BLACK / SABAKI_SMOKE_WHITE to engine executables.',
    )
    process.exit(2)
  }

  // Candidate engine pairings for the two-pass game, in order of preference.
  let pairs = []

  if (overridden) {
    pairs.push({black: usable[0], white: usable[1]})
  } else {
    if (usable.length >= 2) pairs.push({black: usable[0], white: usable[1]})
    let gnugo = usable.find((def) => /GNU Go/i.test(def.name))
    if (gnugo != null) pairs.push({black: gnugo, white: gnugo})
    if (pairs.length === 0) pairs.push({black: usable[0], white: usable[0]})
  }

  let scenarioTimeout = Number(process.env.SABAKI_SMOKE_TIMEOUT_MS || 300000)

  let profilesRoot = path.join(ROOT, 'test-results', 'aimatch-smoke-profiles')
  fs.mkdirSync(profilesRoot, {recursive: true})
  let tmpDir = fs.mkdtempSync(path.join(profilesRoot, 'profile-'))
  fs.mkdirSync(path.join(tmpDir, 'themes'), {recursive: true})
  fs.writeFileSync(
    path.join(tmpDir, 'settings.json'),
    JSON.stringify({
      'app.loadgame_delay': 0,
      'sound.enable': false,
      'gtp.move_delay': 0,
      'infooverlay.duration': 0,
      'view.animated_stone_placement': false,
      'view.fuzzy_stone_placement': false,
      'file.show_reload_warning': false,
    }),
  )

  let env = {...process.env, SABAKI_E2E: '1'}
  delete env.ELECTRON_RUN_AS_NODE
  if (env.DEBUG == null) delete env.DEBUG

  let app = await electron.launch({
    executablePath: require('electron'),
    args: [ROOT, `--user-data-dir=${tmpDir}`, '--no-sandbox'],
    env,
  })

  let appLog = ''
  try {
    app.process().stderr.on('data', (data) => {
      appLog += data.toString()
      if (appLog.length > 20000) appLog = appLog.slice(-20000)
    })
  } catch (error) {}

  let ok = false
  let page = null

  try {
    await app.evaluate(({dialog}) => {
      dialog.showMessageBox = async () => ({response: 1})
      dialog.showOpenDialog = async () => ({canceled: true, filePaths: []})
      dialog.showSaveDialog = async () => ({canceled: true})
    })

    page = await app.firstWindow()
    await page.waitForSelector('#goban', {timeout: 30000})
    await page.waitForFunction(() => window.__sabaki != null, null, {
      timeout: 15000,
    })

    // ---- Scenario A: complete 9×9 match through the setup UI -------------
    let passGame = null

    for (let attempt = 0; attempt < pairs.length && passGame == null; attempt++) {
      let pair = pairs[attempt]
      let shared = pair.black === pair.white
      let defs = shared
        ? [toDef(pair.black)]
        : [toDef(pair.black), toDef(pair.white)]
      let blackIndex = defs.findIndex(
        (def) => def.name === pair.black.name && def.path === pair.black.path,
      )
      let whiteIndex = defs.findIndex(
        (def) => def.name === pair.white.name && def.path === pair.white.path,
      )
      let blackTime = Number(
        attempt === 0 && process.env.SABAKI_SMOKE_BLACK_TIME
          ? process.env.SABAKI_SMOKE_BLACK_TIME
          : pair.black.timeSec || 1,
      )
      let whiteTime = Number(
        attempt === 0 && process.env.SABAKI_SMOKE_WHITE_TIME
          ? process.env.SABAKI_SMOKE_WHITE_TIME
          : pair.white.timeSec || 1,
      )

      console.log(
        `[smoke] attempt ${attempt + 1}: Black ${pair.black.name} (${blackTime}s/move) vs White ${pair.white.name} (${whiteTime}s/move), 9×9, komi 6.5, Chinese`,
      )

      await page.evaluate((list) => {
        window.sabaki.setting.set('engines.list', list)
      }, defs)
      await page.waitForFunction(
        (count) => (window.__sabaki.state.engines || []).length === count,
        defs.length,
      )
      await page.waitForFunction(
        (firstPath) => {
          let engines = window.__sabaki.state.engines || []
          return engines.length > 0 && engines[0].path === firstPath
        },
        defs[0].path,
      )

      await page.evaluate(() => {
        window.__sabaki.resetAiMatch()
        window.__sabaki.openDrawer('aimatch')
      })
      await page.waitForSelector('#aimatch-drawer.show', {timeout: 5000})
      await page.waitForSelector('#aimatch-drawer button[type="submit"]', {
        timeout: 5000,
      })

      await page
        .locator('#aimatch-drawer select[aria-label="Black engine"]')
        .selectOption(String(blackIndex))
      await page
        .locator('#aimatch-drawer select[aria-label="White engine"]')
        .selectOption(String(whiteIndex))
      await page
        .locator('#aimatch-drawer .ai-match-segmented button')
        .filter({hasText: /^9×9$/})
        .click()
      await page.locator('#aimatch-drawer input.ai-match-komi').fill('6.5')
      await page.locator('#aimatch-drawer input.ai-match-timeout').fill('60')
      await page
        .locator('#aimatch-drawer input[aria-label="Black time per move"]')
        .fill(String(blackTime))
      await page
        .locator('#aimatch-drawer input[aria-label="White time per move"]')
        .fill(String(whiteTime))

      let actionStarted = Date.now()
      await page.locator('#aimatch-drawer button[type="submit"]').click()

      let lastLogged = -1
      let poll = setInterval(async () => {
        try {
          let info = await page.evaluate(() => {
            let m = window.__sabaki.state.aiMatch
            return m == null
              ? null
              : {status: m.status, moves: m.moves.length}
          })
          if (info != null && info.moves >= lastLogged + 10) {
            lastLogged = info.moves
            console.log(
              `[smoke] … ${info.moves} moves (${((Date.now() - actionStarted) / 1000).toFixed(0)}s)`,
            )
          }
        } catch (error) {}
      }, 1000)

      try {
        await page.waitForFunction(
          () => {
            let m = window.__sabaki.state.aiMatch
            return m != null && m.status === 'ended' && m.finished === true
          },
          null,
          {timeout: scenarioTimeout},
        )
      } finally {
        clearInterval(poll)
      }

      let state = await page.evaluate(() => {
        let s = window.__sabaki.state
        let tree = s.gameTrees[s.gameIndex]
        let depth = 0
        let node = s.treePosition
        while (node !== tree.root.id) {
          node = tree.get(node).parentId
          depth++
        }
        let root = {}
        for (let key of ['RE', 'RU', 'KM', 'SZ', 'PB', 'PW', 'GC', 'EV', 'AP'])
          root[key] = tree.root.data[key] ? tree.root.data[key][0] : null
        return {
          match: s.aiMatch,
          mode: s.mode,
          depth,
          root,
          leafComment: tree.get(s.treePosition).data.C
            ? tree.get(s.treePosition).data.C[0]
            : null,
        }
      })

      let match = state.match
      console.log(
        `[smoke] match ended: reason=${match.endReason} result=${match.result} moves=${match.moves.length} (${((Date.now() - actionStarted) / 1000).toFixed(1)}s)`,
      )

      if (match.endReason === 'passes') {
        passGame = {pair, blackTime, whiteTime, defs, state}
      } else {
        console.log(
          `[smoke] attempt ${attempt + 1} ended by ${match.endReason} (${match.result}); trying another engine pairing for a two-pass game…`,
        )
      }
    }

    if (passGame == null)
      throw new Error(
        'none of the available engine pairings produced a two-pass game',
      )

    let {pair, blackTime, whiteTime, defs, state} = passGame
    let blackDef = pair.black
    let whiteDef = pair.white
    let match = state.match

    console.log(`[smoke] detail: ${match.detail || '(none)'}`)
    for (let warning of match.warnings || [])
      console.log(`[smoke] warning: ${warning.message}`)
    console.log(
      `[smoke] options: black time=${match.options.black.timeSec}s white time=${match.options.white.timeSec}s`,
    )

    if (!/^(B|W)\+\d+(\.\d+)?$|^0$/.test(match.result || ''))
      throw new Error(`unexpected SGF result: ${match.result}`)
    if (match.moves.length < 10)
      throw new Error(`game is suspiciously short: ${match.moves.length} moves`)
    if (state.depth !== match.moves.length)
      throw new Error(
        `tree depth ${state.depth} != match move count ${match.moves.length}`,
      )
    if (state.mode !== 'play')
      throw new Error(`mode after the match is ${state.mode}, expected play`)
    if (state.root.RE !== match.result)
      throw new Error('RE on the root does not match the match result')
    if (state.root.RU !== 'Chinese' || state.root.KM !== '6.5')
      throw new Error('RU/KM metadata missing or wrong')
    if (state.root.SZ !== '9')
      throw new Error(`SZ metadata is ${state.root.SZ}, expected 9`)
    if (state.root.PB !== blackDef.name || state.root.PW !== whiteDef.name)
      throw new Error('PB/PW metadata does not name the engines')
    if (!/AI-vs-AI match generated by my-Sabaki/.test(state.root.GC || ''))
      throw new Error('GC match metadata missing')

    let previousColor = null
    // Replay the moves on a Go board: a point may be played again after a
    // capture, so uniqueness across the game is NOT an invariant; emptiness at
    // the time of the move is.
    let board = newBoard(9)
    let columns = 'ABCDEFGHJ'
    for (let i = 0; i < match.moves.length; i++) {
      let move = match.moves[i]
      let expectedColor = i % 2 === 0 ? 'B' : 'W'
      if (move.color !== expectedColor)
        throw new Error(`move ${i + 1} is ${move.color}, expected ${expectedColor}`)
      if (previousColor !== null && move.color === previousColor)
        throw new Error('two moves by the same colour in a row')
      previousColor = move.color
      if (move.type === 'move') {
        if (!/^[A-HJ][1-9]$/.test(move.coord))
          throw new Error(`coordinate outside 9×9: ${move.coord}`)
        let vertex = [
          columns.indexOf(move.coord[0]),
          9 - Number(move.coord.slice(1)),
        ]
        if (board.get(vertex) !== 0)
          throw new Error(`move ${i + 1} plays on occupied point ${move.coord}`)
        let sign = move.color === 'B' ? 1 : -1
        if (board.analyzeMove(sign, vertex).suicide)
          throw new Error(`move ${i + 1} (${move.coord}) is suicide`)
        board = board.makeMove(sign, vertex)
        if (!board.isValid())
          throw new Error(`position after move ${i + 1} is invalid`)
      }
    }

    // ---- Save the SGF and reopen it in my-Sabaki -------------------------
    let savesRoot = path.join(ROOT, 'test-results', 'aimatch-smoke')
    fs.mkdirSync(savesRoot, {recursive: true})
    let stamp = new Date()
      .toISOString()
      .replace(/[:.]/g, '-')
      .replace('T', '_')
      .slice(0, 19)
    let savePath = path.join(savesRoot, `aimatch-smoke-${stamp}.sgf`)
    let saved = await page.evaluate(async (p) => {
      return await window.__sabaki.saveFile(p)
    }, savePath)
    if (!saved) throw new Error('saveFile returned false')

    let text = fs.readFileSync(savePath, 'utf8')
    let parsed = sgf.parse(text)[0]
    if (!parsed || parsed.data.RE[0] !== match.result)
      throw new Error('saved SGF does not carry the result')
    if (/SBK[A-Z]/.test(text))
      throw new Error('saved SGF contains private SBK* properties')
    console.log(
      `[smoke] saved ${path.relative(ROOT, savePath)} (${text.length} bytes, FF[${parsed.data.FF[0]}], RE[${parsed.data.RE[0]}])`,
    )

    await page.evaluate((p) => window.__sabaki.loadFile(p), savePath)
    await page.waitForFunction(
      (expected) => {
        let s = window.__sabaki.state
        let tree = s.gameTrees[s.gameIndex]
        return (
          tree != null &&
          tree.root.data.RE != null &&
          window.__sabaki.getGameInfo().result === expected
        )
      },
      match.result,
      {timeout: 15000},
    )
    let reopened = await page.evaluate(() => {
      window.__sabaki.goToEnd()
      let s = window.__sabaki.state
      let tree = s.gameTrees[s.gameIndex]
      let depth = 0
      let node = s.treePosition
      while (node !== tree.root.id) {
        node = tree.get(node).parentId
        depth++
      }
      let info = window.__sabaki.getGameInfo()
      return {
        depth,
        result: info.result,
        blackName: info.blackName,
        whiteName: info.whiteName,
        komi: info.komi,
        size: info.size,
      }
    })
    if (
      reopened.depth !== match.moves.length ||
      reopened.result !== match.result ||
      reopened.blackName !== blackDef.name ||
      reopened.whiteName !== whiteDef.name ||
      reopened.komi !== 6.5 ||
      reopened.size[0] !== 9 ||
      reopened.size[1] !== 9
    )
      throw new Error(
        `reopened SGF differs from what was saved: ${JSON.stringify(reopened)}`,
      )
    console.log(
      `[smoke] reopened in my-Sabaki: ${reopened.depth} moves, result ${reopened.result}, ${reopened.size[0]}×${reopened.size[1]}, komi ${reopened.komi}`,
    )

    // ---- Scenario B: stop while an engine is generating ------------------
    await page.evaluate(() => window.__sabaki.resetAiMatch())
    await page.waitForFunction(
      () => window.__sabaki.state.aiMatch.status === 'idle',
    )

    let stopStarted = Date.now()
    await page.evaluate(
      ({blackName, whiteName, blackTime, whiteTime}) => {
        let engines = window.sabaki.setting.get('engines.list')
        let black = engines.find((e) => e.name === blackName)
        let white = engines.find((e) => e.name === whiteName)
        window.__sabaki.startAiMatchFromSetup({
          boardSize: 9,
          komi: 6.5,
          rules: 'Chinese',
          blackEnginePath: black.path,
          blackEngineName: black.name,
          whiteEnginePath: white.path,
          whiteEngineName: white.name,
          blackTimeSec: blackTime,
          whiteTimeSec: whiteTime,
          blackMaxVisits: null,
          whiteMaxVisits: null,
          moveTimeoutSec: 60,
        })
      },
      {
        blackName: blackDef.name,
        whiteName: whiteDef.name,
        blackTime,
        whiteTime,
      },
    )
    await page.waitForFunction(
      () => {
        let m = window.__sabaki.state.aiMatch
        return m != null && m.status === 'running' && m.turn != null
      },
      null,
      {timeout: 30000},
    )

    // Stop while the engine is still thinking about the first move.
    await page.evaluate(() => {
      window.__smokeStopPromise = window.__sabaki.stopAiMatch()
    })
    await page.waitForFunction(
      () => {
        let m = window.__sabaki.state.aiMatch
        return m != null && m.status === 'ended' && m.finished === true
      },
      null,
      {timeout: 30000},
    )
    await page.evaluate(() => window.__smokeStopPromise)

    let stopped = await page.evaluate(() => {
      let s = window.__sabaki.state
      let tree = s.gameTrees[s.gameIndex]
      let depth = 0
      let node = s.treePosition
      while (node !== tree.root.id) {
        node = tree.get(node).parentId
        depth++
      }
      return {
        endReason: s.aiMatch.endReason,
        result: s.aiMatch.result,
        moves: s.aiMatch.moves.length,
        depth,
        mode: s.mode,
        RE: tree.root.data.RE ? tree.root.data.RE[0] : null,
        PB: tree.root.data.PB ? tree.root.data.PB[0] : null,
      }
    })

    await sleep(1200)
    let stoppedLater = await page.evaluate(() => {
      let s = window.__sabaki.state
      return {moves: s.aiMatch.moves.length}
    })

    if (stopped.endReason !== 'stopped')
      throw new Error(`expected stopped, got ${stopped.endReason}`)
    if (stopped.result !== null || stopped.RE != null)
      throw new Error('a stopped match must not record a result')
    if (stopped.moves !== stopped.depth)
      throw new Error('stopped match: moves in state and tree differ')
    if (stoppedLater.moves !== stopped.moves)
      throw new Error('a late engine answer was committed after Stop')
    if (stopped.mode !== 'play')
      throw new Error(`mode after stop is ${stopped.mode}, expected play`)
    if (stopped.PB !== blackDef.name)
      throw new Error('stopped match did not write its metadata')
    console.log(
      `[smoke] stop while generating: ${stopped.moves} move(s) kept, no RE recorded, metadata intact (${((Date.now() - stopStarted) / 1000).toFixed(1)}s)`,
    )

    ok = true
    console.log(
      `[smoke] PASS — ${blackDef.name} vs ${whiteDef.name}: ${match.result} after ${match.moves.length} moves in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`,
    )
    console.log(`[smoke] SGF: ${savePath}`)
  } catch (error) {
    console.error('[smoke] FAIL:', error && error.stack ? error.stack : error)
    if (page != null) {
      try {
        await page.screenshot({
          path: path.join(
            ROOT,
            'test-results',
            `aimatch-smoke-fail-${Date.now()}.png`,
          ),
        })
      } catch (screenshotError) {}
    }
    if (appLog !== '') console.error('[electron stderr tail]\n' + appLog.slice(-4000))
  } finally {
    try {
      await app.evaluate(({app}) => app.exit(0))
    } catch (error) {}
    try {
      await app.close()
    } catch (error) {}
    try {
      fs.rmSync(tmpDir, {recursive: true, force: true})
    } catch (error) {}
  }

  process.exit(ok ? 0 : 1)
}

main().catch((error) => {
  console.error('[smoke] fatal:', error)
  process.exit(1)
})
