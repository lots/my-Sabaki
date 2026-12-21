const {expect} = require('@playwright/test')
const fs = require('fs')
const path = require('path')
const sgf = require('@sabaki/sgf')

const {test} = require('./fixtures/electron-app')
const {
  loadSgfAndWait,
  attachAndWaitForEngines,
  detachAndWait,
} = require('./helpers')

// Deterministic, real-child-process GTP engines (no GPU, no downloads). The
// real fast-engine smoke (Fuego / Pachi / GNU Go) lives in
// scripts/aimatch-smoke.cjs so routine `npm run test:e2e` stays fast.
const SCRIPT_ENGINE = path.resolve(
  __dirname,
  '..',
  'test',
  'engines',
  'scriptEngine.js',
)

function scriptEngine(name, script, {delayMs = 0, score = 'B+2.5'} = {}) {
  let args = [
    `"${SCRIPT_ENGINE}"`,
    '--script',
    `"${script}"`,
    '--delay-ms',
    String(delayMs),
    '--score',
    `"${score}"`,
    '--name',
    `"${name}"`,
  ].join(' ')

  return {name, path: process.execPath, args, commands: ''}
}

async function configureEngines(page, definitions) {
  await page.evaluate((list) => {
    window.sabaki.setting.set('engines.list', list)
  }, definitions)

  await page.waitForFunction(
    (count) => (window.__sabaki.state.engines || []).length === count,
    definitions.length,
  )
}

async function openMatchDrawer(page) {
  await page.evaluate(() => window.__sabaki.openDrawer('aimatch'))
  await page.waitForSelector('#aimatch-drawer.show', {timeout: 5000})
}

async function fillSetup(
  page,
  {boardSize = 9, komi = '6.5', timeout = '30', blackTime = '1', whiteTime = '1'} = {},
) {
  await page
    .locator('#aimatch-drawer select[aria-label="Black engine"]')
    .selectOption('0')
  await page
    .locator('#aimatch-drawer select[aria-label="White engine"]')
    .selectOption('1')
  await page
    .locator('#aimatch-drawer .ai-match-segmented button')
    .filter({hasText: new RegExp(`^${boardSize}×${boardSize}$`)})
    .click()
  await page.locator('#aimatch-drawer input.ai-match-komi').fill(String(komi))
  await page.locator('#aimatch-drawer input.ai-match-timeout').fill(String(timeout))
  await page
    .locator('#aimatch-drawer input[aria-label="Black time per move"]')
    .fill(String(blackTime))
  await page
    .locator('#aimatch-drawer input[aria-label="White time per move"]')
    .fill(String(whiteTime))
}

async function waitForMatchEnd(page, timeout = 30000) {
  await page.waitForFunction(
    () => {
      let match = window.__sabaki.state.aiMatch
      return match != null && match.status === 'ended' && match.finished === true
    },
    null,
    {timeout},
  )
}

async function matchState(page) {
  return await page.evaluate(() => {
    let state = window.__sabaki.state
    let tree = state.gameTrees[state.gameIndex]
    let depth = 0
    let node = state.treePosition
    while (node !== tree.root.id) {
      node = tree.get(node).parentId
      depth++
    }
    let root = {}
    for (let key of ['RE', 'RU', 'KM', 'SZ', 'PB', 'PW', 'GC', 'EV', 'GN', 'DT', 'AP'])
      root[key] = tree.root.data[key] ? tree.root.data[key][0] : null
    let leaf = tree.get(state.treePosition)
    return {
      aiMatch: state.aiMatch,
      mode: state.mode,
      depth,
      root,
      leafComment: leaf && leaf.data.C ? leaf.data.C[0] : null,
    }
  })
}

test.describe('AI vs. AI match mode', () => {
  test('setup drawer is reachable from the Engines sidebar and explains the empty engine list', async ({
    page,
  }) => {
    await page.evaluate(() =>
      window.__sabaki.setState({showLeftSidebar: true, openDrawer: null}),
    )

    let button = page.locator('.engine-peer-list a[title="AI vs. AI Match…"]')
    await expect(button).toBeVisible()
    await button.click()

    let drawer = page.locator('#aimatch-drawer.show')
    await expect(drawer).toBeVisible()
    await expect(drawer).toContainText('AI vs. AI Match')
    await expect(drawer).toContainText('No engines are configured yet')
    await expect(drawer.locator('button[type="submit"]')).toBeDisabled()

    await drawer.getByRole('button', {name: 'Manage engines…'}).first().click()
    await page.waitForFunction(
      () =>
        window.__sabaki.state.openDrawer === 'preferences' &&
        window.__sabaki.state.preferencesTab === 'engines',
    )
  })

  test('plays a 9×9 match to two passes via the setup UI, then saves, reopens and re-parses the SGF', async ({
    page,
  }) => {
    await configureEngines(page, [
      scriptEngine('Script Black', 'E5,C3,pass', {score: 'B+2.5'}),
      scriptEngine('Script White', 'G7,E3,pass', {score: 'B+2.5'}),
    ])

    await openMatchDrawer(page)
    // 0.3 s is not a multiple of 0.5: the drawer must accept arbitrary
    // decimals instead of letting HTML step validation block the submit.
    await fillSetup(page, {
      boardSize: 9,
      komi: '6.5',
      timeout: '30',
      blackTime: '0.3',
      whiteTime: '1',
    })

    await page.locator('#aimatch-drawer button[type="submit"]').click()

    await page.waitForFunction(
      () => {
        let match = window.__sabaki.state.aiMatch
        return match != null && match.sessionId > 0 && match.status !== 'idle'
      },
      null,
      {timeout: 10000},
    )

    await waitForMatchEnd(page)

    let state = await matchState(page)

    expect(state.aiMatch.endReason).toBe('passes')
    expect(state.aiMatch.result).toBe('B+2.5')
    expect(state.aiMatch.moves.map((m) => m.coord)).toEqual([
      'E5',
      'G7',
      'C3',
      'E3',
      'pass',
      'pass',
    ])
    expect(state.aiMatch.moves.map((m) => m.color)).toEqual([
      'B',
      'W',
      'B',
      'W',
      'B',
      'W',
    ])
    expect(state.depth).toBe(6)
    expect(state.mode).toBe('play')

    expect(state.root.RE).toBe('B+2.5')
    expect(state.root.RU).toBe('Chinese')
    expect(state.root.KM).toBe('6.5')
    expect(state.root.SZ).toBe('9')
    expect(state.root.PB).toBe('Script Black')
    expect(state.root.PW).toBe('Script White')
    expect(state.root.EV).toBe('my-Sabaki AI vs. AI')
    expect(state.root.GC).toContain('AI-vs-AI match generated by my-Sabaki')
    expect(state.root.GC).toContain(
      'Black: Script Black (time/move: 0.3s; visit limit: engine default)',
    )
    expect(state.aiMatch.options.black.timeSec).toBe(0.3)
    expect(state.root.GC).toContain(
      'White: Script White (time/move: 1s; visit limit: engine default)',
    )
    expect(state.root.GC).toContain('Board: 9×9; komi: 6.5; rules: Chinese')
    expect(state.root.GC).toContain(
      'Outcome: Two consecutive passes after move 6. Result: B+2.5.',
    )
    expect(state.root.GC).toContain(
      'final_score reported by Script Black: B+2.5',
    )
    expect(state.leafComment).toContain('Two consecutive passes after move 6')
    expect(state.leafComment).toContain(
      'final_score reported by Script Black: B+2.5',
    )

    // The result card is shown in the drawer.
    await expect(page.locator('#aimatch-drawer')).toContainText(
      'Finished — B+2.5 (two passes)',
    )

    // Save to a real file through Sabaki's own save path.
    let savesRoot = path.resolve(__dirname, '..', 'test-results', 'aimatch-saves')
    fs.mkdirSync(savesRoot, {recursive: true})
    let savePath = path.join(savesRoot, `my-sabaki-aimatch-${Date.now()}.sgf`)
    let saved = await page.evaluate(async (p) => {
      return await window.__sabaki.saveFile(p)
    }, savePath)
    expect(saved).toBe(true)

    let content = fs.readFileSync(savePath, 'utf8')

    // Every property written is standard FF[4] (no private SBK*/custom keys),
    // so other viewers such as MultiGo Neo can ignore or display them safely.
    let parsed = sgf.parse(content)[0]
    let seen = new Set()
    let walk = (node) => {
      for (let key of Object.keys(node.data)) seen.add(key)
      for (let child of node.children) walk(child)
    }
    walk(parsed)

    expect(parsed.data.RE).toEqual(['B+2.5'])
    expect(parsed.data.RU).toEqual(['Chinese'])
    expect(parsed.data.KM).toEqual(['6.5'])
    expect(parsed.data.SZ).toEqual(['9'])
    expect(parsed.data.PB).toEqual(['Script Black'])
    expect(parsed.data.PW).toEqual(['Script White'])
    expect([...seen].filter((key) => key.startsWith('SBK'))).toEqual([])
    expect(
      [...seen].every((key) =>
        [
          'GM',
          'FF',
          'CA',
          'AP',
          'SZ',
          'KM',
          'RU',
          'PB',
          'PW',
          'DT',
          'GN',
          'EV',
          'GC',
          'RE',
          'B',
          'W',
          'C',
        ].includes(key),
      ),
    ).toBe(true)

    // Reopen it in my-Sabaki and check the record made it through intact.
    await loadSgfAndWait(page, savePath)
    await page.evaluate(() => window.__sabaki.goToEnd())

    let reopened = await page.evaluate(() => {
      let state = window.__sabaki.state
      let tree = state.gameTrees[state.gameIndex]
      let depth = 0
      let node = state.treePosition
      while (node !== tree.root.id) {
        node = tree.get(node).parentId
        depth++
      }
      let leaf = tree.get(state.treePosition)
      return {
        depth,
        info: window.__sabaki.getGameInfo(),
        leafComment: leaf.data.C ? leaf.data.C[0] : null,
      }
    })

    expect(reopened.depth).toBe(6)
    expect(reopened.info.result).toBe('B+2.5')
    expect(reopened.info.blackName).toBe('Script Black')
    expect(reopened.info.whiteName).toBe('Script White')
    expect(reopened.info.komi).toBe(6.5)
    expect(reopened.info.size).toEqual([9, 9])
    expect(reopened.leafComment).toContain(
      'final_score reported by Script Black: B+2.5',
    )

    fs.unlinkSync(savePath)
  })

  test('Pause holds the match while the engine is thinking, Resume lets it finish by resignation', async ({
    page,
  }) => {
    await configureEngines(page, [
      scriptEngine('Slow Black', 'E5,C3,resign', {delayMs: 650, score: 'W+Resign'}),
      scriptEngine('Slow White', 'G7,E3,pass', {delayMs: 650, score: 'W+Resign'}),
    ])

    await openMatchDrawer(page)
    await fillSetup(page, {boardSize: 9, komi: '6.5', timeout: '30'})
    await page.locator('#aimatch-drawer button[type="submit"]').click()

    // Wait for the first move to land; White is now thinking.
    await page.waitForFunction(
      () => window.__sabaki.state.aiMatch.moves.length >= 1,
      null,
      {timeout: 15000},
    )

    await page.locator('#aimatch-drawer').getByRole('button', {name: 'Pause'}).click()
    await page.waitForFunction(
      () => window.__sabaki.state.aiMatch.status === 'paused',
    )

    let before = await page.evaluate(() => ({
      moves: window.__sabaki.state.aiMatch.moves.length,
      depth: (() => {
        let s = window.__sabaki.state
        let tree = s.gameTrees[s.gameIndex]
        let depth = 0
        let node = s.treePosition
        while (node !== tree.root.id) {
          node = tree.get(node).parentId
          depth++
        }
        return depth
      })(),
    }))

    await page.waitForTimeout(900)

    let during = await page.evaluate(() => ({
      status: window.__sabaki.state.aiMatch.status,
      moves: window.__sabaki.state.aiMatch.moves.length,
      mode: window.__sabaki.state.mode,
    }))

    expect(during.status).toBe('paused')
    expect(during.moves).toBe(before.moves)
    expect(during.mode).toBe('aimatch')

    // The board is locked while the match is live.
    await page.evaluate(() => window.__sabaki.makeMove(['A', 'A']))
    await page.evaluate(() => window.__sabaki.goToBeginning())
    let guarded = await page.evaluate(() => ({
      moves: window.__sabaki.state.aiMatch.moves.length,
      mode: window.__sabaki.state.mode,
    }))
    expect(guarded.moves).toBe(before.moves)
    expect(guarded.mode).toBe('aimatch')

    await page.locator('#aimatch-drawer').getByRole('button', {name: 'Resume'}).click()
    await waitForMatchEnd(page)

    let state = await matchState(page)

    expect(state.aiMatch.endReason).toBe('resign')
    expect(state.aiMatch.result).toBe('W+Resign')
    // White's first answer (G7) arrived after Pause had already cancelled the
    // request: it was discarded and never committed. The scripted engine, like
    // a real engine that has searched, has consumed it; on Resume White
    // searches again and answers E3.
    expect(state.aiMatch.moves.map((m) => m.coord)).toEqual([
      'E5',
      'E3',
      'C3',
      'pass',
    ])
    expect(state.aiMatch.moves.map((m) => m.color)).toEqual([
      'B',
      'W',
      'B',
      'W',
    ])
    expect(state.aiMatch.moves.map((m) => m.coord)).not.toContain('G7')
    expect(state.depth).toBe(4)
    expect(state.mode).toBe('play')
    expect(state.root.RE).toBe('W+Resign')
    expect(state.leafComment).toContain('Black resigned after move 4')
    expect(state.leafComment).toContain('Result: W+Resign.')
    await expect(page.locator('#aimatch-drawer')).toContainText(
      'Finished — W+Resign (resignation)',
    )
  })

  test('Stop during generation discards the pending move, records no result and leaves the game editable', async ({
    page,
  }) => {
    await configureEngines(page, [
      scriptEngine('Stuck Black', 'E5,pass', {delayMs: 5000, score: 'B+2.5'}),
      scriptEngine('Pass White', 'G7,pass', {score: 'B+2.5'}),
    ])

    await openMatchDrawer(page)
    await fillSetup(page, {boardSize: 9, komi: '6.5', timeout: '30'})
    await page.locator('#aimatch-drawer button[type="submit"]').click()

    await page.waitForFunction(
      () => {
        let match = window.__sabaki.state.aiMatch
        return (
          match != null &&
          match.status === 'running' &&
          match.turn != null &&
          match.turn.engineKey === 'black'
        )
      },
      null,
      {timeout: 15000},
    )

    await page.locator('#aimatch-drawer').getByRole('button', {name: 'Stop'}).click()

    // The UI reflects "stopping" immediately, before the engine is released.
    await page.waitForFunction(() =>
      ['stopping', 'ended'].includes(window.__sabaki.state.aiMatch.status),
    )
    await waitForMatchEnd(page)

    let state = await matchState(page)

    expect(state.aiMatch.endReason).toBe('stopped')
    expect(state.aiMatch.result).toBeNull()
    expect(state.aiMatch.moves.length).toBe(0)
    expect(state.depth).toBe(0)
    expect(state.mode).toBe('play')
    expect(state.root.RE).toBeNull()
    expect(state.root.RU).toBe('Chinese')
    expect(state.root.KM).toBe('6.5')
    expect(state.root.SZ).toBe('9')
    expect(state.root.PB).toBe('Stuck Black')
    expect(state.root.PW).toBe('Pass White')
    expect(state.root.GC).toContain(
      'Match stopped by the user after move 0. No result was recorded.',
    )

    // Nothing arrives late from the abandoned genmove.
    await page.waitForTimeout(300)
    let after = await matchState(page)
    expect(after.depth).toBe(0)
    expect(after.aiMatch.moves.length).toBe(0)

    // Editing works again now that the match is over.
    await page.evaluate(() => window.__sabaki.setMode('edit'))
    await page.waitForFunction(() => window.__sabaki.state.mode === 'edit')
  })

  test('legacy startEngineGame() runs on the same controller and writes the same metadata', async ({
    page,
  }) => {
    let ids = await attachAndWaitForEngines(page, [
      scriptEngine('Legacy Black', 'E5,pass', {score: 'B+1.5'}),
      scriptEngine('Legacy White', 'G7,pass', {score: 'B+1.5'}),
    ])

    await page.evaluate((ids) => {
      window.__sabaki.setState({
        blackEngineSyncerId: ids[0],
        whiteEngineSyncerId: ids[1],
      })
    }, ids)

    let result = await page.evaluate(async () => {
      let final = await window.__sabaki.startEngineGame(
        window.__sabaki.state.treePosition,
      )
      return final == null
        ? null
        : {
            result: final.result,
            endReason: final.endReason,
            moves: final.moves.map((m) => m.coord),
          }
    })

    expect(result).not.toBeNull()
    expect(result.endReason).toBe('passes')
    expect(result.result).toBe('B+1.5')
    expect(result.moves).toEqual(['E5', 'G7', 'pass', 'pass'])

    let root = await page.evaluate(() => {
      let state = window.__sabaki.state
      let tree = state.gameTrees[state.gameIndex]
      return {
        RE: tree.root.data.RE ? tree.root.data.RE[0] : null,
        PB: tree.root.data.PB ? tree.root.data.PB[0] : null,
        PW: tree.root.data.PW ? tree.root.data.PW[0] : null,
        GC: tree.root.data.GC ? tree.root.data.GC[0] : null,
      }
    })

    expect(root.RE).toBe('B+1.5')
    expect(root.PB).toBe('Legacy Black')
    expect(root.PW).toBe('Legacy White')
    expect(root.GC).toContain('AI-vs-AI match generated by my-Sabaki')

    await detachAndWait(page, ids)
  })
})
